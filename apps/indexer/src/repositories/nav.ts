// NavSnapshot: one row per Index and per block in which its reserves, its supply or one of its prices changed (db.md,
// "Prezzi" and the paragraph after "Controllo sulle fee"; roadmap step 12). Written at the end of the block.
import type { NavTrigger } from "@oam/db";
import type { Db } from "./db.js";

export type NavSnapshotInput = {
  chainId: number;
  indexAddress: string;
  blockNumber: bigint;
  timestamp: Date;
  trigger: NavTrigger;
  reserve0: bigint;
  reserve1: bigint;
  totalSupply: bigint;
  /** USD 18 decimals. */
  price0Usd: bigint;
  price1Usd: bigint;
  navUsd: bigint;
  sharePriceUsd: bigint;
};

/** Inserts the snapshot, skipping it when the block already has one for the Index (a block processed again). */
export async function insertNavSnapshot(db: Db, input: NavSnapshotInput): Promise<boolean> {
  const { count } = await db.navSnapshot.createMany({
    data: [
      {
        chainId: input.chainId,
        indexAddress: input.indexAddress.toLowerCase(),
        blockNumber: input.blockNumber,
        timestamp: input.timestamp,
        trigger: input.trigger,
        reserve0: input.reserve0.toString(),
        reserve1: input.reserve1.toString(),
        totalSupply: input.totalSupply.toString(),
        price0Usd: input.price0Usd.toString(),
        price1Usd: input.price1Usd.toString(),
        navUsd: input.navUsd.toString(),
        sharePriceUsd: input.sharePriceUsd.toString(),
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}
