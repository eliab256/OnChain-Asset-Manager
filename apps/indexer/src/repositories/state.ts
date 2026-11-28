// Recomputation of the current-state tables from the event tables (db.md, "Reorg", point 3; roadmap step 7).
// The handlers keep Index and Position up to date by increments; these functions rebuild the same values from
// scratch, from the rows of Trade and ShareTransfer. A rollback calls them for the entities its deleted rows
// touched; the replay check calls them on everything and expects no change.
//
// The rules mirror the handlers exactly (indexer.md §5, "Scelte del flusso di acquisto"), so that recomputing
// gives what a replay from an empty database gives:
// - a Position exists when the user has a Trade (SEED, MINT or REDEEM) or a non-zero ShareTransfer as `from` or `to`;
// - its updatedBlock is the last block of those rows, the Index's the last block of its Trade and non-zero
//   ShareTransfer rows (createdBlock when there are none);
// - holderCount is the number of positions with a positive balance;
// - reserves are seed + mints − redeems + (after − before) of every Rebalance SUCCESS, accruedFees the fees of mints and
//   redeems after the last FeeCollection; initialized follows the Trade SEED, initializer the IndexActionLog INITIALIZE
//   paired with it; the weights are those of the last WeightsUpdated in RawEvent (the initial ones without it).
// Later steps of the roadmap (rebalance, fees, weights) extend these functions with their tables.
import { IndexAction, RebalanceOutcome, TradeKind } from "@oam/db";
import { zeroAddress } from "viem";
import type { Db } from "./db.js";

type DecimalLike = { toFixed: () => string } | null;

/** A Prisma Decimal (or a null sum) as a bigint. toFixed and not toString: Decimal.js uses exponents from 1e21 on. */
const toBig = (value: DecimalLike): bigint => (value === null ? 0n : BigInt(value.toFixed()));

const maxOf = (...values: (bigint | null | undefined)[]): bigint | null =>
  values.reduce<bigint | null>((acc, value) => (value === null || value === undefined ? acc : acc === null || value > acc ? value : acc), null);

/**
 * Every user that has a row of the Index in Trade, ShareTransfer or Position, zero address excluded: the set a full
 * recomputation (the replay check) works on.
 */
export async function usersOfIndex(db: Db, chainId: number, indexAddress: string): Promise<string[]> {
  const where = { chainId, indexAddress: indexAddress.toLowerCase() };
  const [trades, from, to, positions] = await Promise.all([
    db.trade.findMany({ where, select: { user: true }, distinct: ["user"] }),
    db.shareTransfer.findMany({ where, select: { from: true }, distinct: ["from"] }),
    db.shareTransfer.findMany({ where, select: { to: true }, distinct: ["to"] }),
    db.position.findMany({ where, select: { user: true } }),
  ]);
  const users = new Set([...trades.map((r) => r.user), ...from.map((r) => r.from), ...to.map((r) => r.to), ...positions.map((r) => r.user)]);
  users.delete(zeroAddress);
  return [...users].sort();
}

/**
 * Rebuilds the positions of `users` in an Index from Trade and ShareTransfer: balance, sharesMinted, sharesBurned,
 * usdcIn, usdcOut, feesPaid, seedUsdValue and updatedBlock as absolute values. A user left with no row that the handlers would turn into a
 * position loses the Position row, as a replay would never have created it.
 * @param users Lowercase addresses; the zero address is ignored.
 */
export async function recomputePositions(db: Db, chainId: number, indexAddress: string, users: readonly string[]): Promise<void> {
  const index = indexAddress.toLowerCase();
  const list = [...new Set(users.map((u) => u.toLowerCase()))].filter((u) => u !== zeroAddress);
  if (list.length === 0) return;

  const [trades, received, sent] = await Promise.all([
    db.trade.groupBy({
      by: ["user", "kind"],
      where: { chainId, indexAddress: index, user: { in: list } },
      _sum: { shares: true, usdcAmount: true, feeAmount: true, asset0UsdValue: true, asset1UsdValue: true },
      _max: { blockNumber: true },
    }),
    db.shareTransfer.groupBy({
      by: ["to"],
      where: { chainId, indexAddress: index, to: { in: list }, value: { gt: 0 } },
      _sum: { value: true },
      _max: { blockNumber: true },
    }),
    db.shareTransfer.groupBy({
      by: ["from"],
      where: { chainId, indexAddress: index, from: { in: list }, value: { gt: 0 } },
      _sum: { value: true },
      _max: { blockNumber: true },
    }),
  ]);
  const tradeOf = (user: string, kind: TradeKind) => trades.find((row) => row.user === user && row.kind === kind);
  const inOf = new Map(received.map((row) => [row.to, row]));
  const outOf = new Map(sent.map((row) => [row.from, row]));

  for (const user of list) {
    const key = { chainId, indexAddress: index, user };
    const seed = tradeOf(user, TradeKind.SEED);
    const mint = tradeOf(user, TradeKind.MINT);
    const redeem = tradeOf(user, TradeKind.REDEEM);
    const incoming = inOf.get(user);
    const outgoing = outOf.get(user);
    const updatedBlock = maxOf(
      seed?._max.blockNumber,
      mint?._max.blockNumber,
      redeem?._max.blockNumber,
      incoming?._max.blockNumber,
      outgoing?._max.blockNumber,
    );
    if (updatedBlock === null) {
      await db.position.deleteMany({ where: key });
      continue;
    }
    const values = {
      balance: (toBig(incoming?._sum.value ?? null) - toBig(outgoing?._sum.value ?? null)).toString(),
      sharesMinted: toBig(mint?._sum.shares ?? null).toString(),
      sharesBurned: toBig(redeem?._sum.shares ?? null).toString(),
      usdcIn: toBig(mint?._sum.usdcAmount ?? null).toString(),
      usdcOut: toBig(redeem?._sum.usdcAmount ?? null).toString(),
      feesPaid: (toBig(mint?._sum.feeAmount ?? null) + toBig(redeem?._sum.feeAmount ?? null)).toString(),
      seedUsdValue: (toBig(seed?._sum.asset0UsdValue ?? null) + toBig(seed?._sum.asset1UsdValue ?? null)).toString(),
      updatedBlock,
    };
    await db.position.upsert({ where: { chainId_indexAddress_user: key }, create: { ...key, ...values }, update: values });
  }
}

/**
 * Rebuilds the amounts of an Index from Trade, ShareTransfer and Position: totalSupply, reserves, accruedFees,
 * holderCount, updatedBlock, the current weights and the initialization (initialized, initializedBlock, initializedAt from the Trade SEED,
 * initializer from the IndexActionLog INITIALIZE paired with it; without a seed all of them go back to empty). Call it after recomputePositions, since holderCount counts the positions.
 * Name, assets and initial weights are left as they are (no event changes them).
 * @returns false if the Index does not exist (deleted by the rollback, nothing to do).
 */
export async function recomputeIndex(db: Db, chainId: number, indexAddress: string): Promise<boolean> {
  const address = indexAddress.toLowerCase();
  const row = await db.index.findUnique({
    where: { chainId_address: { chainId, address } },
    select: { createdBlock: true, initialWeight0: true, initialWeight1: true },
  });
  if (row === null) return false;
  const where = { chainId, indexAddress: address };

  const sumOf = (kind: TradeKind) =>
    db.trade.aggregate({ where: { ...where, kind }, _sum: { asset0Amount: true, asset1Amount: true, feeAmount: true }, _max: { blockNumber: true } });
  const [seed, mints, redeems, seedRow, rebalances, minted, burned, lastTransfer, holderCount] = await Promise.all([
    sumOf(TradeKind.SEED),
    sumOf(TradeKind.MINT),
    sumOf(TradeKind.REDEEM),
    db.trade.findFirst({
      where: { ...where, kind: TradeKind.SEED },
      orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
      select: { blockNumber: true, timestamp: true, txHash: true, logIndex: true },
    }),
    db.rebalance.aggregate({
      where: { ...where, outcome: RebalanceOutcome.SUCCESS },
      _sum: { asset0ReserveBefore: true, asset1ReserveBefore: true, asset0ReserveAfter: true, asset1ReserveAfter: true },
      _max: { blockNumber: true },
    }),
    db.shareTransfer.aggregate({ where: { ...where, from: zeroAddress }, _sum: { value: true } }),
    db.shareTransfer.aggregate({ where: { ...where, to: zeroAddress }, _sum: { value: true } }),
    db.shareTransfer.aggregate({ where: { ...where, value: { gt: 0 } }, _max: { blockNumber: true } }),
    db.position.count({ where: { ...where, balance: { gt: 0 } } }),
  ]);

  // The initializer as the handler pairs it (handlers/pairing.ts): the first INITIALIZE trigger after the seed in its tx.
  const initializer =
    seedRow === null
      ? null
      : await db.indexActionLog.findFirst({
          where: { ...where, action: IndexAction.INITIALIZE, success: true, txHash: seedRow.txHash, logIndex: { gt: seedRow.logIndex } },
          orderBy: { logIndex: "asc" },
          select: { caller: true },
        });
  // Fees: what the trades after the last collection added (FeesCollected sets accruedFees to zero, the trades add to it).
  const lastCollection = await db.feeCollection.findFirst({
    where,
    orderBy: [{ blockNumber: "desc" }, { logIndex: "desc" }],
    select: { blockNumber: true, logIndex: true },
  });
  const feesSince = await db.trade.aggregate({
    where:
      lastCollection === null
        ? where
        : { ...where, OR: [{ blockNumber: { gt: lastCollection.blockNumber } }, { blockNumber: lastCollection.blockNumber, logIndex: { gt: lastCollection.logIndex } }] },
    _sum: { feeAmount: true },
  });
  // Weights: the last WeightsUpdated of the Index that is still in RawEvent, so a missed proposal does not matter.
  const lastWeights = await db.rawEvent.findFirst({
    where: { chainId, address, eventName: "WeightsUpdated" },
    orderBy: [{ blockNumber: "desc" }, { logIndex: "desc" }],
    select: { blockNumber: true, args: true },
  });
  const weights = lastWeights === null ? null : (lastWeights.args as { asset0Weight: string; asset1Weight: string });
  const moved0 = toBig(rebalances._sum.asset0ReserveAfter) - toBig(rebalances._sum.asset0ReserveBefore);
  const moved1 = toBig(rebalances._sum.asset1ReserveAfter) - toBig(rebalances._sum.asset1ReserveBefore);

  await db.index.update({
    where: { chainId_address: { chainId, address } },
    data: {
      totalSupply: (toBig(minted._sum.value) - toBig(burned._sum.value)).toString(),
      reserve0: (toBig(seed._sum.asset0Amount) + toBig(mints._sum.asset0Amount) - toBig(redeems._sum.asset0Amount) + moved0).toString(),
      reserve1: (toBig(seed._sum.asset1Amount) + toBig(mints._sum.asset1Amount) - toBig(redeems._sum.asset1Amount) + moved1).toString(),
      accruedFees: toBig(feesSince._sum.feeAmount).toString(),
      weight0: weights === null ? row.initialWeight0 : Number(weights.asset0Weight),
      weight1: weights === null ? row.initialWeight1 : Number(weights.asset1Weight),
      holderCount,
      updatedBlock:
        maxOf(
          row.createdBlock,
          seed._max.blockNumber,
          mints._max.blockNumber,
          redeems._max.blockNumber,
          rebalances._max.blockNumber,
          lastTransfer._max.blockNumber,
          lastCollection?.blockNumber,
          lastWeights?.blockNumber,
        ) ??
        row.createdBlock,
      ...(seedRow === null
        ? { initialized: false, initializedBlock: null, initializedAt: null, initializer: null }
        : { initialized: true, initializedBlock: seedRow.blockNumber, initializedAt: seedRow.timestamp, initializer: initializer?.caller ?? null }),
    },
  });
  return true;
}

/**
 * Recomputes an Index and the positions of `users` in it (all its users when omitted): positions first, then the Index.
 * @returns false if the Index does not exist.
 */
export async function recomputeIndexState(db: Db, chainId: number, indexAddress: string, users?: readonly string[]): Promise<boolean> {
  const exists = await db.index.count({ where: { chainId, address: indexAddress.toLowerCase() } });
  if (exists === 0) return false;
  await recomputePositions(db, chainId, indexAddress, users ?? (await usersOfIndex(db, chainId, indexAddress)));
  return recomputeIndex(db, chainId, indexAddress);
}
