// FeeCollection: one row per FeesCollected (db.md, "Evento → tabella", "Controllo sulle fee"; roadmap step 11).
import type { Db } from "./db.js";
import type { EventLocation } from "./events.js";

export type FeeCollectionInput = EventLocation & {
  feeCollector: string;
  /** USDC 6 decimals. */
  amount: bigint;
  caller: string | null;
};

/** Inserts a FeeCollection row, skipping it when the same log is already stored. @returns true if inserted. */
export async function insertFeeCollection(db: Db, input: FeeCollectionInput): Promise<boolean> {
  const { count } = await db.feeCollection.createMany({
    data: [
      {
        chainId: input.chainId,
        indexAddress: input.indexAddress.toLowerCase(),
        blockNumber: input.blockNumber,
        txHash: input.txHash.toLowerCase(),
        logIndex: input.logIndex,
        timestamp: input.timestamp,
        feeCollector: input.feeCollector.toLowerCase(),
        amount: input.amount.toString(),
        caller: input.caller?.toLowerCase() ?? null,
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}
