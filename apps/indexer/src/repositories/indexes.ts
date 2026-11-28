// Index: one row per Index of the protocol, the state the API reads (db.md, "Evento → tabella").
// Created by IndexCreated, then updated by increments from the Index's events (indexer.md §5, "Incrementi solo su
// righe nuove"): the handler applies a delta only after inserting the event's own row.
import type { Prisma } from "@oam/db";
import type { Db } from "./db.js";

export type IndexInput = {
  chainId: number;
  address: string;
  name: string;
  symbol: string;
  asset0: string;
  asset1: string;
  /** Units of 1_000_000 = 100%. */
  feePercentage: number;
  assetManager: string;
  /** Initial weights, units of 1_000_000 = 100%: they are also the current ones until WeightsUpdated. */
  weight0: number;
  weight1: number;
  createdBlock: bigint;
  createdTxHash: string;
  /** Timestamp of the creation block. */
  createdAt: Date;
};

/**
 * Inserts the Index created by IndexCreated, with the initial weights as current weights and every amount at 0.
 * @returns true if the row was inserted, false if the Index was already there (block processed again).
 */
export async function insertIndex(db: Db, input: IndexInput): Promise<boolean> {
  const { count } = await db.index.createMany({
    data: [
      {
        chainId: input.chainId,
        address: input.address.toLowerCase(),
        name: input.name,
        symbol: input.symbol,
        asset0: input.asset0.toLowerCase(),
        asset1: input.asset1.toLowerCase(),
        feePercentage: input.feePercentage,
        assetManager: input.assetManager.toLowerCase(),
        initialWeight0: input.weight0,
        initialWeight1: input.weight1,
        weight0: input.weight0,
        weight1: input.weight1,
        createdBlock: input.createdBlock,
        createdTxHash: input.createdTxHash.toLowerCase(),
        createdAt: input.createdAt,
        updatedBlock: input.createdBlock,
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}

/** Signed changes to the amounts of an Index. Missing fields are left as they are. */
export type IndexDelta = {
  /** Shares, 18 decimals. */
  totalSupply?: bigint;
  /** Asset token decimals. */
  reserve0?: bigint;
  reserve1?: bigint;
  /** USDC, 6 decimals. */
  accruedFees?: bigint;
  holderCount?: number;
};

/**
 * Adds `delta` to the Index and moves updatedBlock to `blockNumber`. Call it only after the row of the event that
 * causes it was inserted, never on a block processed again.
 * @throws if the Index does not exist: its IndexCreated must come first (foreign key of every event row).
 */
export async function applyIndexDelta(db: Db, chainId: number, address: string, delta: IndexDelta, blockNumber: bigint): Promise<void> {
  // Only the fields that change: with exactOptionalPropertyTypes Prisma does not accept a field set to undefined.
  const data: Prisma.IndexUpdateInput = { updatedBlock: blockNumber };
  if (delta.totalSupply) data.totalSupply = { increment: delta.totalSupply.toString() };
  if (delta.reserve0) data.reserve0 = { increment: delta.reserve0.toString() };
  if (delta.reserve1) data.reserve1 = { increment: delta.reserve1.toString() };
  if (delta.accruedFees) data.accruedFees = { increment: delta.accruedFees.toString() };
  if (delta.holderCount) data.holderCount = { increment: delta.holderCount };
  await db.index.update({ where: { chainId_address: { chainId, address: address.toLowerCase() } }, data });
}

/**
 * Marks an Index as initialized at the block of its IndexInitialized.
 * @param initializer The caller of the paired IndexActionTriggered (the account that called the IndexManager), or null if none.
 */
export async function markIndexInitialized(
  db: Db,
  chainId: number,
  address: string,
  blockNumber: bigint,
  timestamp: Date,
  initializer: string | null,
): Promise<void> {
  await db.index.update({
    where: { chainId_address: { chainId, address: address.toLowerCase() } },
    data: { initialized: true, initializedBlock: blockNumber, initializedAt: timestamp, initializer: initializer?.toLowerCase() ?? null },
  });
}

/** True if the Index is in the table: an action event naming another address must not write a row (foreign key). */
export async function indexExists(db: Db, chainId: number, address: string): Promise<boolean> {
  return (await db.index.count({ where: { chainId, address: address.toLowerCase() } })) === 1;
}

/** The current reserves of an Index, to check the `before` of an IndexRebalanced against them. */
export async function getReserves(db: Db, chainId: number, address: string): Promise<{ reserve0: bigint; reserve1: bigint }> {
  const row = await db.index.findUniqueOrThrow({ where: { chainId_address: { chainId, address: address.toLowerCase() } }, select: { reserve0: true, reserve1: true } });
  return { reserve0: BigInt(row.reserve0.toFixed()), reserve1: BigInt(row.reserve1.toFixed()) };
}

/** Sets the current weights of an Index (WeightsUpdated) and moves updatedBlock. */
export async function setIndexWeights(db: Db, chainId: number, address: string, weight0: number, weight1: number, blockNumber: bigint): Promise<void> {
  await db.index.update({ where: { chainId_address: { chainId, address: address.toLowerCase() } }, data: { weight0, weight1, updatedBlock: blockNumber } });
}

/**
 * Sets accruedFees to zero (FeesCollected) and moves updatedBlock.
 * @returns The accrued fees before, for the check against the event's amount (db.md, "Controllo sulle fee").
 */
export async function resetAccruedFees(db: Db, chainId: number, address: string, blockNumber: bigint): Promise<bigint> {
  const where = { chainId_address: { chainId, address: address.toLowerCase() } };
  const before = await db.index.findUniqueOrThrow({ where, select: { accruedFees: true } });
  await db.index.update({ where, data: { accruedFees: "0", updatedBlock: blockNumber } });
  return BigInt(before.accruedFees.toFixed());
}
