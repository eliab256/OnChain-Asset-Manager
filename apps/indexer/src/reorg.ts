// Reorg (db.md, "Reorg"; indexer.md §6): walk back to the last block that the DB and the node agree on, then roll
// back everything after it in one database transaction. Called by processRange when processBlock finds a parentHash
// or a stored hash that does not match (ParentHashMismatchError, StoredBlockMismatchError).
// Every RPC read happens in the walk, before the transaction opens (indexer.md §4, "RPC e transazione").
import type { PrismaClient } from "@oam/db";
import { multiSigWalletAbi } from "@oam/abi";
import { erc20Abi, type Address, type PublicClient } from "viem";
import { fetchBlockHeader } from "./chain/blocks.js";
import { readFeedDecimals } from "./chain/feeds.js";
import { readContractAt } from "./chain/reads.js";
import { isTransientRpcError } from "./chain/errors.js";
import { errorFields, logger } from "./logger.js";
import { allowanceId, allowancesUpdatedAfter } from "./repositories/allowances.js";
import { getLowestStoredBlock, getStoredBlock, type StoredBlock } from "./repositories/blocks.js";
import { recordIndexerError } from "./repositories/errors.js";
import { signaturesToCheckAfter, type SignatureToCheck } from "./repositories/multisig.js";
import { feedConfigsAt, type FeedConfig } from "./repositories/priceFeeds.js";
import { rollbackAfter, type RollbackSummary } from "./repositories/rollback.js";

/** Timeout of the rollback transaction: it deletes and recomputes many rows, more than a block ever writes. */
export const ROLLBACK_TX_TIMEOUT_MS = 120_000;
/** How long to wait for a pooled connection before the rollback transaction gives up. */
export const ROLLBACK_TX_MAX_WAIT_MS = 10_000;

/**
 * Blocks below the head taken as final when the node does not answer the "finalized" tag: two epochs of Ethereum,
 * what a healthy mainnet finalizes. Used only with the finality limit on (indexer.md §6, "Limite di finalità").
 */
export const FALLBACK_FINALITY_DEPTH = 64n;

export type ReorgDeps = {
  prisma: PrismaClient;
  client: PublicClient;
  chainId: number;
  /**
   * Roll back only down to the chain's finalized block; a common block below it stops the indexer (ReorgTooDeepError).
   * Off when omitted: the dev chains rewind on purpose (config.reorgFinalityLimit).
   */
  reorgFinalityLimit?: boolean;
};

/**
 * Thrown when the walk back reaches the first stored block without a match: the node serves another chain under the
 * same chain id (typically an anvil restarted from scratch). There is no point to resume from, so nothing is deleted
 * and the indexer stops; the rows of the chain have to be deleted by hand (db.md, "Reorg", point 1).
 */
export class NoCommonAncestorError extends Error {
  constructor(
    readonly chainId: number,
    readonly detectedAt: bigint,
    readonly lowestStoredBlock: bigint | null,
  ) {
    super(
      `Reorg found at block ${detectedAt} of chain ${chainId}, but no stored block down to ` +
        `${lowestStoredBlock === null ? "the first one" : `block ${lowestStoredBlock}`} matches the node: it serves another chain. ` +
        `Nothing was deleted. Delete the rows of chain ${chainId} before restarting the indexer`,
    );
    this.name = "NoCommonAncestorError";
  }
}

/**
 * Thrown when the common block would be below the chain's finalized block (indexer.md §6, "Limite di finalità").
 * Finalized blocks do not change without a consensus failure, so the likely cause is the provider: a node on a wrong
 * branch, out of sync, or another network behind the same URL. Rolling back would delete correct rows to follow it,
 * so nothing is deleted and the indexer stops for a person to look (change provider, or reindex from scratch).
 */
export class ReorgTooDeepError extends Error {
  constructor(
    readonly chainId: number,
    readonly detectedAt: bigint,
    /** The lowest block a rollback may reach: the finalized one, or head − FALLBACK_FINALITY_DEPTH. */
    readonly finalizedBlock: bigint,
    readonly finalitySource: "finalized tag" | "fallback depth",
  ) {
    super(
      `Reorg found at block ${detectedAt} of chain ${chainId} goes below block ${finalizedBlock}, final for the node ` +
        `(${finalitySource}): a finalized block does not change, the provider is the likely cause. Nothing was deleted. ` +
        `Check the provider, or delete the rows of chain ${chainId} and reindex`,
    );
    this.name = "ReorgTooDeepError";
  }
}

/** The lowest block a rollback may reach, and where the value came from. */
type FinalityFloor = { block: bigint; source: ReorgTooDeepError["finalitySource"] };

/**
 * Reads the finalized block of the node. A node that does not know the tag (an error that a retry would not fix) gets
 * head − FALLBACK_FINALITY_DEPTH and a warn line; a transient RPC error is thrown, so the runner retries the round.
 */
async function finalityFloor(deps: ReorgDeps): Promise<FinalityFloor> {
  try {
    const finalized = await deps.client.getBlock({ blockTag: "finalized", includeTransactions: false });
    if (finalized.number !== null) return { block: finalized.number, source: "finalized tag" };
  } catch (error) {
    if (isTransientRpcError(error)) throw error;
    logger.warn("the node does not answer the finalized block tag: using a fixed depth below the head", {
      chainId: deps.chainId,
      depth: FALLBACK_FINALITY_DEPTH,
      ...errorFields(error),
    });
  }
  const head = await deps.client.getBlockNumber({ cacheTime: 0 });
  return { block: head > FALLBACK_FINALITY_DEPTH ? head - FALLBACK_FINALITY_DEPTH : 0n, source: "fallback depth" };
}

/**
 * Finds the last block that the DB and the node agree on, walking back from `detectedAt − 1` (db.md, "Reorg", point 1).
 * The lowest stored block is checked first: when even that one differs, the chain is another one and the walk would
 * read every stored block for nothing.
 * @param detectedAt The block whose parentHash, or whose own stored hash, did not match.
 * With the finality limit on, the finalized block is read first and the walk never goes below it: the common block
 * may be the finalized block itself, never one under it.
 * @returns The common block as stored.
 * @throws NoCommonAncestorError when no stored block matches, ReorgTooDeepError when the match would be below the
 *   finalized block.
 */
export async function findCommonAncestor(deps: ReorgDeps, detectedAt: bigint): Promise<StoredBlock> {
  const { prisma, client, chainId } = deps;
  const lowest = await getLowestStoredBlock(prisma, chainId);
  if (lowest === null || detectedAt - 1n < lowest.number) throw new NoCommonAncestorError(chainId, detectedAt, lowest?.number ?? null);
  if ((await fetchBlockHeader(client, lowest.number)).hash !== lowest.hash) throw new NoCommonAncestorError(chainId, detectedAt, lowest.number);
  const floor = deps.reorgFinalityLimit === true ? await finalityFloor(deps) : undefined;

  for (let number = detectedAt - 1n; number > lowest.number; number--) {
    if (floor !== undefined && number < floor.block) throw new ReorgTooDeepError(chainId, detectedAt, floor.block, floor.source);
    const stored = await getStoredBlock(prisma, chainId, number);
    // No gap can exist (Block and Checkpoint are written together, indexer.md §4): a missing row is a bug, not a reorg.
    if (stored === null) throw new Error(`Block ${number} of chain ${chainId} is missing from Block while walking back a reorg`);
    if ((await fetchBlockHeader(client, number)).hash === stored.hash) return stored;
  }
  if (floor !== undefined && lowest.number < floor.block) throw new ReorgTooDeepError(chainId, detectedAt, floor.block, floor.source);
  return lowest;
}

/**
 * The allowances a rollback to `common` rewrites (allowancesUpdatedAfter), read at `common` over RPC: before the
 * rollback's transaction, which makes no RPC call. A transfer of the cancelled blocks may have lowered them, and only
 * the chain knows the value before it.
 */
async function readAllowancesAtCommon(deps: ReorgDeps, common: bigint): Promise<Map<string, bigint>> {
  const keys = await allowancesUpdatedAfter(deps.prisma, deps.chainId, common);
  const values = new Map<string, bigint>();
  for (const key of keys) {
    const value = await readContractAt(deps.client, {
      address: key.indexAddress as Address,
      abi: erc20Abi,
      functionName: "allowance",
      args: [key.owner as Address, key.spender as Address],
      blockNumber: common,
    });
    values.set(allowanceId(key), value);
  }
  return values;
}

/**
 * The feed each PriceFeed changed after `common` had at it, with its decimals read at `common` over RPC: before the
 * rollback's transaction, as readAllowancesAtCommon. decimals() is not kept anywhere, so only the chain can give it back.
 */
async function readFeedsAtCommon(deps: ReorgDeps, common: bigint): Promise<FeedConfig[]> {
  const configs = await feedConfigsAt(deps.prisma, deps.chainId, common);
  const restored: FeedConfig[] = [];
  for (const config of configs) restored.push({ ...config, decimals: await readFeedDecimals(deps.client, config.feed, common) });
  return restored;
}

/**
 * The MultiSig signatures a rollback re-checks (signaturesToCheckAfter, read while RawEvent still has the cancelled
 * events), with getConfirmNonce(txId, signer) at `common` over RPC: before the transaction, as readAllowancesAtCommon.
 */
async function readSignatureNoncesAtCommon(deps: ReorgDeps, common: bigint): Promise<{ toCheck: SignatureToCheck[]; nonces: Map<bigint, bigint> }> {
  const toCheck = await signaturesToCheckAfter(deps.prisma, deps.chainId, common);
  const nonces = new Map<bigint, bigint>();
  for (const s of toCheck) {
    const nonce = await readContractAt(deps.client, {
      address: s.wallet as Address,
      abi: multiSigWalletAbi,
      functionName: "getConfirmNonce",
      args: [s.txId, s.signer as Address],
      blockNumber: common,
    });
    nonces.set(s.id, nonce);
  }
  return { toCheck, nonces };
}

export type ReorgResult = {
  /** The block whose check failed. */
  detectedAt: bigint;
  /** The last common block, the new checkpoint: processing resumes from the block after it. */
  common: StoredBlock;
  /** Blocks cancelled: the stored ones after the common block. */
  depth: number;
  summary: RollbackSummary;
};

/**
 * Handles a reorg found at `detectedAt`: walk back to the common block, then roll back in one transaction (db.md,
 * "Reorg", points 2-5). If the transaction fails the DB is left as it was, and the reorg is found again by the next
 * run. The caller reloads the contract kinds and resumes from common + 1.
 * @throws NoCommonAncestorError or ReorgTooDeepError (after writing an IndexerError row), or whatever the RPC or the DB throws.
 */
export async function rollbackReorg(deps: ReorgDeps, detectedAt: bigint): Promise<ReorgResult> {
  const { prisma, chainId } = deps;
  let common: StoredBlock;
  try {
    common = await findCommonAncestor(deps, detectedAt);
  } catch (error) {
    if (error instanceof NoCommonAncestorError) {
      await recordIndexerError(prisma, { chainId, blockNumber: detectedAt, context: "noCommonAncestor", message: error.message });
      logger.error("reorg without a common block: the node serves another chain, stopping", { chainId, detectedAt });
    }
    if (error instanceof ReorgTooDeepError) {
      await recordIndexerError(prisma, { chainId, blockNumber: detectedAt, context: "reorgTooDeep", message: error.message });
      logger.error("reorg below the finalized block: nothing rolled back, stopping", {
        chainId,
        detectedAt,
        finalizedBlock: error.finalizedBlock,
        finalitySource: error.finalitySource,
      });
    }
    throw error;
  }

  const allowancesAtCommon = await readAllowancesAtCommon(deps, common.number);
  const feedsAtCommon = await readFeedsAtCommon(deps, common.number);
  const signatures = await readSignatureNoncesAtCommon(deps, common.number);
  const summary = await prisma.$transaction((tx) => rollbackAfter(tx, chainId, common, allowancesAtCommon, feedsAtCommon, signatures), {
    timeout: ROLLBACK_TX_TIMEOUT_MS,
    maxWait: ROLLBACK_TX_MAX_WAIT_MS,
  });
  const result = { detectedAt, common, depth: summary.blocks, summary };
  logger.warn("reorg rolled back", { chainId, detectedAt, commonBlock: common.number, commonHash: common.hash, ...summary });
  return result;
}

/**
 * Checks a head below the checkpoint (indexer.md §6, "Chain più corta del checkpoint"). Equal hashes at `head` mean a
 * provider behind on the same chain: nothing to do. Different hashes mean the chain was rewound under the checkpoint
 * (a node rewound with evm_revert, or a backup provider on another branch): no block after the checkpoint would ever
 * show the reorg until the chain grows past it, so the rollback starts here, as if block head + 1 had failed its check.
 * @returns The rollback, or null when the chain at `head` is the stored one (or `head` was never stored).
 */
export async function rollbackIfRewound(deps: ReorgDeps, head: bigint): Promise<ReorgResult | null> {
  const stored = await getStoredBlock(deps.prisma, deps.chainId, head);
  if (stored === null) return null;
  if ((await fetchBlockHeader(deps.client, head)).hash === stored.hash) return null;
  logger.warn("chain head is below the checkpoint and is another block: the chain was rewound, rolling back", { chainId: deps.chainId, head });
  return rollbackReorg(deps, head + 1n);
}
