// Event tables of the IndexManager's actions (db.md, "Evento → tabella"; roadmap step 10): IndexActionLog, one row per
// IndexActionTriggered / IndexActionFailed, and Rebalance, one row per rebalance attempt (IndexRebalanced, and
// IndexActionFailed with REBALANCE). Unique on (chainId, txHash, logIndex); the insert says whether the row is new.
import type { IndexAction, RebalanceOrigin, RebalanceOutcome } from "@oam/db";
import type { Db } from "./db.js";
import type { EventLocation } from "./events.js";

const location = (input: EventLocation) => ({
  chainId: input.chainId,
  indexAddress: input.indexAddress.toLowerCase(),
  blockNumber: input.blockNumber,
  txHash: input.txHash.toLowerCase(),
  logIndex: input.logIndex,
  timestamp: input.timestamp,
});

export type IndexActionLogInput = EventLocation & {
  caller: string;
  action: IndexAction;
  success: boolean;
  /** Raw revert data of a failure, "0x" when empty (never null for a failure: null means "no failure"); null on success. */
  reasonData: string | null;
};

/** Inserts an IndexActionLog row, skipping it when the same log is already stored. @returns true if inserted. */
export async function insertIndexActionLog(db: Db, input: IndexActionLogInput): Promise<boolean> {
  const { count } = await db.indexActionLog.createMany({
    data: [{ ...location(input), caller: input.caller.toLowerCase(), action: input.action, success: input.success, reasonData: input.reasonData }],
    skipDuplicates: true,
  });
  return count === 1;
}

export type RebalanceInput = EventLocation & {
  origin: RebalanceOrigin;
  outcome: RebalanceOutcome;
  /** Null only when no IndexActionTriggered pairs with the event (an IndexerError row says so). */
  caller: string | null;
  /** Asset token decimals, only for SUCCESS. */
  reserves?: { before0: bigint; before1: bigint; after0: bigint; after1: bigint };
  reasonData: string | null;
};

/** Inserts a Rebalance row, skipping it when the same log is already stored. @returns true if inserted. */
export async function insertRebalance(db: Db, input: RebalanceInput): Promise<boolean> {
  const { reserves } = input;
  const { count } = await db.rebalance.createMany({
    data: [
      {
        ...location(input),
        origin: input.origin,
        outcome: input.outcome,
        caller: input.caller?.toLowerCase() ?? null,
        asset0ReserveBefore: reserves?.before0.toString() ?? null,
        asset1ReserveBefore: reserves?.before1.toString() ?? null,
        asset0ReserveAfter: reserves?.after0.toString() ?? null,
        asset1ReserveAfter: reserves?.after1.toString() ?? null,
        reasonData: input.reasonData,
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}
