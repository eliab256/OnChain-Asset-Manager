// Output schemas of the keeper and operations routes (api.md §7, table "Keeper e operativo"; roadmap step 9). The keeper
// does not use them (it reads the chain with the SDK): they feed the admin page.
import { z } from "zod";
import { eventFields } from "../http/events.js";
import { addressOut, blockNumberString, isoDate, txHashOut, uintString } from "../http/schemas.js";
import { decodedError } from "./history.js";
import { WeightProposal } from "./indexes.js";

const weight = (description: string) => z.number().int().min(0).max(1_000_000).meta({ description: `${description}, 1_000_000 = 100%` });

export const RebalanceCandidate = z
  .object({
    index: addressOut,
    name: z.string(),
    targetWeight0: weight("Target weight of asset0"),
    effectiveWeight0: weight("Weight of asset0 by value"),
    deviation: weight("|effective − target| of asset0; a rebalance is needed beyond 3%"),
    pricedAtBlock: blockNumberString,
  })
  .meta({ id: "RebalanceCandidate" });

export const ExecutableWeightUpdate = WeightProposal.extend({ index: addressOut }).meta({ id: "ExecutableWeightUpdate" });

export const CollectableFees = z
  .object({
    index: addressOut,
    name: z.string(),
    accruedFees: uintString("Fees accrued since the last collection, USDC 6 decimals"),
  })
  .meta({ id: "CollectableFees" });

export const FailedAction = z
  .object({
    source: z.enum(["ACTION", "WEIGHTS_UPDATE_REBALANCE"]).meta({ description: "ACTION: IndexActionFailed of the IndexManager; WEIGHTS_UPDATE_REBALANCE: the rebalance inside an executed weight update" }),
    index: addressOut,
    caller: addressOut.nullable(),
    action: z.enum(["INITIALIZE", "REBALANCE", "PROPOSE_WEIGHTS", "EXECUTE_WEIGHTS", "CANCEL_WEIGHTS", "COLLECT_FEES"]),
    reasonData: z.string().nullable(),
    error: decodedError,
    ...eventFields,
  })
  .meta({ id: "FailedAction" });

export const StalePriceFeed = z
  .object({
    asset: addressOut,
    symbol: z.string().nullable(),
    feed: addressOut,
    maxDelay: z.number().int().meta({ description: "Seconds" }),
    lastUpdatedAt: isoDate.nullable().meta({ description: "updatedAt of the latest round; null if the indexer has seen none" }),
    blockedIndexes: z.array(addressOut).meta({ description: "Indexes that cannot mint or redeem while the feed is stale (every Index for USDC)" }),
  })
  .meta({ id: "StalePriceFeed" });

export const KeeperAttempt = z
  .object({
    job: z.enum(["REBALANCE", "EXECUTE_WEIGHTS", "COLLECT_FEES"]),
    index: addressOut.nullable().meta({ description: "Null for a batch call" }),
    status: z.enum(["PENDING", "SUCCESS", "PARTIAL", "FAILED"]),
    txHash: txHashOut.nullable(),
    nonce: z.number().int().nullable(),
    gasLimit: uintString("Gas").nullable(),
    reasonData: z.string().nullable(),
    decodedError: z.string().nullable(),
    outcomes: z
      .array(z.object({ index: addressOut, action: z.string(), success: z.boolean() }))
      .meta({ description: "Result per Index of the transaction (IndexActionLog), for batch calls" }),
    createdAt: isoDate,
    updatedAt: isoDate,
  })
  .meta({ id: "KeeperAttempt" });

export const IndexerStatus = z
  .object({
    checkpoint: z
      .object({ blockNumber: blockNumberString, blockHash: txHashOut, updatedAt: isoDate })
      .nullable()
      .meta({ description: "Last block written; null before the first" }),
    head: z
      .object({
        blockNumber: blockNumberString,
        checkedAt: isoDate.meta({ description: "When the indexer read the head: an old value means the indexer is stopped" }),
        lagBlocks: uintString("Blocks behind the head at checkedAt"),
        blocksPerSecond: z.number(),
        eventsPerSecond: z.number(),
      })
      .nullable()
      .meta({ description: "Written by the indexer's metrics reporter; null before its first report" }),
    errorCounts: z.array(z.object({ kind: z.string(), count: z.number().int() })).meta({ description: "IndexerError rows by kind, since the start" }),
    recentErrors: z
      .array(z.object({ kind: z.string(), blockNumber: blockNumberString.nullable(), context: z.string().nullable(), message: z.string(), createdAt: isoDate }))
      .meta({ description: "The latest errors, newest first" }),
  })
  .meta({ id: "IndexerStatus" });
