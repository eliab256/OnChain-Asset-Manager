// IndexerError: the log of problems the indexer met and went past (or stopped on).
// Rows are never deleted, not even by a reorg (db.md, "Reorg", point 6).
//
// Every row has the same three parts (indexer.md §5, "Errori"): the block (blockNumber), the kind (one of
// INDEXER_ERROR_KINDS, what the metrics count) and the context (where: logContext for an error caused by a log, the
// subject alone otherwise), plus a free message for a person.
import type { Db } from "./db.js";

/**
 * Every kind of IndexerError, grouped by where it is written. A string column, not a Prisma enum, so a new kind needs no
 * migration: this list is what keeps the values in check (recordIndexerError takes only these).
 */
export const INDEXER_ERROR_KINDS = [
  // Pipeline and reorg (pipeline.ts, reorg.ts): the chain or the ABI do not match what the indexer expects.
  "unknownLog",
  "unexpectedEmitter",
  "logBlockMismatch",
  "parentHashMismatch",
  "storedBlockMismatch",
  "noCommonAncestor",
  "reorgTooDeep",
  // Index and IndexManager events: an earlier event is missing, or a secondary read failed.
  "reserveMismatch",
  "negativeBalance",
  "unpairedIndexEvent",
  "unknownIndex",
  "unknownIndexAction",
  "tokenMetadata",
  "twoOpenWeightProposals",
  "noOpenWeightProposal",
  "feeMismatch",
  // Price feeds and the end of the block.
  "feedDecimals",
  "twoOpenPriceFeedProposals",
  "noOpenPriceFeedProposal",
  "unknownPriceFeed",
  "priceRead",
  "navSkipped",
  // MultiSig and Timelock.
  "unknownMultisigWallet",
  "unknownMultisigTransaction",
  "upgradeWithoutTimelock",
  "upgraderChanged",
  "upgraderRead",
] as const;

export type IndexerErrorKind = (typeof INDEXER_ERROR_KINDS)[number];

export type IndexerErrorInput = {
  chainId: number;
  /** Block being processed (or where a reorg was detected): every error of the indexer belongs to one. */
  blockNumber: bigint;
  kind: IndexerErrorKind;
  /** Where it happened, without the kind: logContext(log, ...) for an error caused by a log. */
  context?: string;
  message: string;
};

/** The position of a log, as every context ends: "<txHash>:<logIndex>". */
export const logPosition = (log: { txHash: string; logIndex: number }): string => `${log.txHash}:${log.logIndex}`;

/**
 * The context of an error caused by a log: the subjects (an address, an asset, a txId…) then "at <txHash>:<logIndex>",
 * e.g. "0xIndex 0xUser at 0xTx:3".
 */
export function logContext(log: { txHash: string; logIndex: number }, ...subjects: readonly (string | number | bigint)[]): string {
  return [...subjects.map(String), "at", logPosition(log)].join(" ");
}

/**
 * Writes an IndexerError row. Inside a block's transaction the row is rolled back with the block,
 * so a retried block does not leave duplicates.
 */
export async function recordIndexerError(db: Db, input: IndexerErrorInput): Promise<void> {
  await db.indexerError.create({
    data: {
      chainId: input.chainId,
      blockNumber: input.blockNumber,
      kind: input.kind,
      context: input.context ?? null,
      message: input.message,
    },
  });
}
