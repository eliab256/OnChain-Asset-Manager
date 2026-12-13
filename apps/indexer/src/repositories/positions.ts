// Position: one row per (Index, user), updated by increments (indexer.md §5). Created at the first event that
// touches the user, usually the Transfer of a mint.
import type { Prisma } from "@oam/db";
import type { Db } from "./db.js";

/** Signed changes to a position. Missing fields are left as they are. */
export type PositionDelta = {
  /** Shares, 18 decimals. */
  balance?: bigint;
  sharesMinted?: bigint;
  sharesBurned?: bigint;
  /** USDC 6 decimals. */
  usdcIn?: bigint;
  usdcOut?: bigint;
  feesPaid?: bigint;
  /** USD 18 decimals, only from the seed. */
  seedUsdValue?: bigint;
};

/** The balance of a position around a delta: what holderCount needs to see a holder appear or leave. */
export type BalanceChange = { before: bigint; after: bigint };

/**
 * Adds `delta` to the position of `user` in `indexAddress`, creating it when missing, and moves updatedBlock to
 * `blockNumber`. Call it only after the row of the event that causes it was inserted.
 * @returns The balance before and after the delta (equal when the delta has no balance).
 */
export async function applyPositionDelta(
  db: Db,
  chainId: number,
  indexAddress: string,
  user: string,
  delta: PositionDelta,
  blockNumber: bigint,
): Promise<BalanceChange> {
  const key = { chainId, indexAddress: indexAddress.toLowerCase(), user: user.toLowerCase() };
  const value = (amount: bigint | undefined) => (amount ?? 0n).toString();
  // Only the fields that change: with exactOptionalPropertyTypes Prisma does not accept a field set to undefined.
  const update: Prisma.PositionUpdateInput = { updatedBlock: blockNumber };
  if (delta.balance) update.balance = { increment: delta.balance.toString() };
  if (delta.sharesMinted) update.sharesMinted = { increment: delta.sharesMinted.toString() };
  if (delta.sharesBurned) update.sharesBurned = { increment: delta.sharesBurned.toString() };
  if (delta.usdcIn) update.usdcIn = { increment: delta.usdcIn.toString() };
  if (delta.usdcOut) update.usdcOut = { increment: delta.usdcOut.toString() };
  if (delta.feesPaid) update.feesPaid = { increment: delta.feesPaid.toString() };
  if (delta.seedUsdValue) update.seedUsdValue = { increment: delta.seedUsdValue.toString() };
  const row = await db.position.upsert({
    where: { chainId_indexAddress_user: key },
    create: {
      ...key,
      balance: value(delta.balance),
      sharesMinted: value(delta.sharesMinted),
      sharesBurned: value(delta.sharesBurned),
      usdcIn: value(delta.usdcIn),
      usdcOut: value(delta.usdcOut),
      feesPaid: value(delta.feesPaid),
      seedUsdValue: value(delta.seedUsdValue),
      updatedBlock: blockNumber,
    },
    update,
    select: { balance: true },
  });
  // toFixed and not toString: Decimal.js switches to exponent notation from 1e21 on, and BigInt rejects it.
  const after = BigInt(row.balance.toFixed());
  return { before: after - (delta.balance ?? 0n), after };
}
