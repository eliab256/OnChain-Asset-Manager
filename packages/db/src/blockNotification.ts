// The notice of a block written by the indexer (db.md, "Avviso dei blocchi"): pg_notify on one channel, sent inside
// the block's transaction, so Postgres delivers it only at the commit and drops it on a rollback. The API listens to it
// for its SSE streams (apps/api/api.md §12) and reads the data from the DB: the notice carries only the block.
import type { Prisma } from "./generated/prisma/client.js";

/** Channel of pg_notify / LISTEN. */
export const BLOCK_CHANNEL = "oam_block";

/** A block written by the indexer. */
export type BlockNotification = { chainId: number; blockNumber: bigint };

/** Sends the notice of `blockNumber`; call it as the last statement of the block's transaction. */
export async function notifyBlockIndexed(db: Prisma.TransactionClient, chainId: number, blockNumber: bigint): Promise<void> {
  const payload = JSON.stringify({ chainId, blockNumber: blockNumber.toString() });
  await db.$executeRaw`SELECT pg_notify(${BLOCK_CHANNEL}, ${payload})`;
}

/** The notice as LISTEN receives it, or undefined for a payload that is not one (another writer of the channel). */
export function parseBlockNotification(payload: string | undefined): BlockNotification | undefined {
  if (payload === undefined) return undefined;
  try {
    const value = JSON.parse(payload) as { chainId?: unknown; blockNumber?: unknown };
    if (typeof value.chainId !== "number" || !Number.isSafeInteger(value.chainId)) return undefined;
    if (typeof value.blockNumber !== "string" || !/^\d+$/.test(value.blockNumber)) return undefined;
    return { chainId: value.chainId, blockNumber: BigInt(value.blockNumber) };
  } catch {
    return undefined;
  }
}
