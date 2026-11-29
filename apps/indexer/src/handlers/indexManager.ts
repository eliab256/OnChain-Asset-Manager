// Handlers of the IndexManager events (indexer.md §5). IndexCreated writes Contract (step 4), Index and Token
// (step 6 of localHelpers/indexer-roadmap.md); IndexActionTriggered and IndexActionFailed write IndexActionLog, and a
// failed REBALANCE also a Rebalance row (step 10).
import { decodeProtocolError } from "@oam/sdk";
import { ContractKind, IndexAction, RebalanceOrigin, RebalanceOutcome } from "@oam/db";
import { erc20Abi, type Address } from "viem";
import { multicallAt, readContractAt } from "../chain/reads.js";
import { insertIndexActionLog, insertRebalance } from "../repositories/actions.js";
import { insertIndexContract } from "../repositories/contracts.js";
import { logContext, recordIndexerError } from "../repositories/errors.js";
import { indexExists, insertIndex } from "../repositories/indexes.js";
import { holdersOf } from "../repositories/notifications.js";
import { hasToken, insertToken } from "../repositories/tokens.js";
import { notifyFromLog } from "./common.js";
import { actionName } from "./pairing.js";
import type { Handler, HandlerContext } from "./types.js";

/**
 * Stores the metadata of an asset the first time it appears. The reads are secondary (indexer.md §5, "Errori"): a
 * token whose name, symbol or decimals do not answer leaves an IndexerError row and the block goes on.
 */
async function ensureToken(context: HandlerContext<"IndexCreated">, asset: Address): Promise<void> {
  const { db, chainId, client, block, log } = context;
  if (await hasToken(db, chainId, asset)) return;
  const contract = { address: asset, abi: erc20Abi } as const;
  const [name, symbol, decimals] = await multicallAt(client, {
    contracts: [
      { ...contract, functionName: "name" },
      { ...contract, functionName: "symbol" },
      { ...contract, functionName: "decimals" },
    ],
    blockNumber: block.number,
  });
  if (name.status !== "success" || symbol.status !== "success" || decimals.status !== "success") {
    const failed = [name, symbol, decimals].find((result) => result.status === "failure");
    await recordIndexerError(db, {
      chainId,
      blockNumber: block.number,
      kind: "tokenMetadata",
      context: logContext(log, asset),
      message: `name/symbol/decimals of ${asset} did not answer at block ${block.number}: ${failed?.error?.message ?? "unknown error"}`,
    });
    return;
  }
  await insertToken(db, { chainId, address: asset, name: name.result, symbol: symbol.result, decimals: decimals.result });
}

/**
 * IndexCreated: registers the new Index in Contract (kind INDEX, startBlock = block of creation), writes its Index row
 * with name and symbol read at this block (the event does not carry them) and the Token rows of the two assets, then
 * returns the Index in addedContracts so the pipeline dispatches its events from the same block on. The Index row
 * must exist before the Index's own events, which have a foreign key on it: they come later in the same block at
 * the earliest, and handlers run in logIndex order. Processing the block again inserts nothing and reads nothing.
 */
export const indexCreated: Handler<"IndexCreated"> = {
  kinds: [ContractKind.INDEX_MANAGER],
  async handle(context) {
    const { db, chainId, client, block, log } = context;
    const { indexAddress, asset0, asset1, asset0Weight, asset1Weight, feePercentage, assetManager } = log.args;
    await insertIndexContract(db, chainId, indexAddress, block.number);
    const added = { addedContracts: [{ address: indexAddress, kind: ContractKind.INDEX }] };
    if ((await db.index.count({ where: { chainId, address: indexAddress } })) > 0) return added;

    // Our own contract: a failing read is not secondary, the block fails and is retried.
    const [name, symbol] = await Promise.all([
      readContractAt(client, { address: indexAddress, abi: erc20Abi, functionName: "name", blockNumber: block.number }),
      readContractAt(client, { address: indexAddress, abi: erc20Abi, functionName: "symbol", blockNumber: block.number }),
    ]);
    await insertIndex(db, {
      chainId,
      address: indexAddress,
      name,
      symbol,
      asset0,
      asset1,
      feePercentage,
      assetManager,
      weight0: Number(asset0Weight),
      weight1: Number(asset1Weight),
      createdBlock: block.number,
      createdTxHash: log.txHash,
      createdAt: block.timestamp,
    });
    await ensureToken(context, asset0);
    await ensureToken(context, asset1);
    return added;
  },
};

/** The custom error of a rebalance not needed: the Index is already within its threshold. Not a failure (db.md). */
const REBALANCE_NOT_NEEDED = "Index__RebalanceNotNeeded";

/**
 * The common part of the two action events: the action as the Prisma enum, and an IndexerError instead of a row when
 * the event names an action the enum does not have or an Index the DB does not know (a row would break the foreign key).
 */
async function checkAction(
  context: HandlerContext<"IndexActionTriggered"> | HandlerContext<"IndexActionFailed">,
): Promise<IndexAction | undefined> {
  const { db, chainId, block, log } = context;
  const action = actionName(Number(log.args.action));
  if (action === undefined) {
    await recordIndexerError(db, { chainId, blockNumber: block.number, kind: "unknownIndexAction", context: logContext(log, log.args.indexAddress), message: `${log.eventName} with action ${log.args.action}, not in IndexAction` });
    return undefined;
  }
  if (!(await indexExists(db, chainId, log.args.indexAddress))) {
    await recordIndexerError(db, {
      chainId,
      blockNumber: block.number,
      kind: "unknownIndex",
      context: logContext(log, log.args.indexAddress),
      message: `${log.eventName} for ${log.args.indexAddress}, which is not in Index: no IndexCreated was seen for it`,
    });
    return undefined;
  }
  return IndexAction[action];
}

/** IndexActionTriggered: an IndexActionLog row with success = true. The caller of the Index's events comes from here (handlers/pairing.ts). */
export const indexActionTriggered: Handler<"IndexActionTriggered"> = {
  kinds: [ContractKind.INDEX_MANAGER],
  async handle(context) {
    const { db, chainId, block, log } = context;
    const action = await checkAction(context);
    if (action === undefined) return undefined;
    await insertIndexActionLog(db, {
      chainId,
      indexAddress: log.args.indexAddress,
      blockNumber: block.number,
      txHash: log.txHash,
      logIndex: log.logIndex,
      timestamp: block.timestamp,
      caller: log.args.caller,
      action,
      success: true,
      reasonData: null,
    });
    return undefined;
  },
};

/**
 * IndexActionFailed: an IndexActionLog row with success = false and the raw revert data ("0x" when empty, never null).
 * With REBALANCE also a Rebalance row, origin DIRECT: SKIPPED when the revert is Index__RebalanceNotNeeded (decoded with
 * the SDK, the same test as executeWeightUpdate's), otherwise FAILED. Its caller is the event's own.
 */
export const indexActionFailed: Handler<"IndexActionFailed"> = {
  kinds: [ContractKind.INDEX_MANAGER],
  async handle(context) {
    const { db, chainId, block, log } = context;
    const action = await checkAction(context);
    if (action === undefined) return undefined;
    const reasonData = log.args.reasonData === "0x" || log.args.reasonData.length === 0 ? "0x" : log.args.reasonData.toLowerCase();
    const at = { chainId, indexAddress: log.args.indexAddress, blockNumber: block.number, txHash: log.txHash, logIndex: log.logIndex, timestamp: block.timestamp };
    await insertIndexActionLog(db, { ...at, caller: log.args.caller, action, success: false, reasonData });
    if (action !== IndexAction.REBALANCE) return undefined;
    const error = decodeProtocolError(reasonData as `0x${string}`)?.errorName ?? null;
    const skipped = error === REBALANCE_NOT_NEEDED;
    await insertRebalance(db, {
      ...at,
      origin: RebalanceOrigin.DIRECT,
      outcome: skipped ? RebalanceOutcome.SKIPPED : RebalanceOutcome.FAILED,
      caller: log.args.caller,
      reasonData,
    });
    // An Index already within its threshold is not a failure (db.md, "Origine ed esito di Rebalance"): no notification.
    if (!skipped) {
      await notifyFromLog(context, await holdersOf(db, chainId, [log.args.indexAddress]), log.args.indexAddress, { type: "REBALANCE_FAILED", origin: RebalanceOrigin.DIRECT, error });
    }
    return undefined;
  },
};
