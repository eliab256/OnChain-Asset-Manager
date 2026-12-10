// Index data: list, detail, composition, stats, holders and weight proposals. The valuation (NAV, effective weights,
// share price, rebalance threshold) is computed by the SDK's Index entity with the same inputs the indexer gives it for
// NavSnapshot: never a second formula.
import { Index as SdkIndex, type IndexValuation } from "@oam/sdk";
import type { Prisma, PrismaClient } from "@oam/db";
import type { EventKey } from "../http/events.js";
import { afterEvent, EVENT_ORDER } from "../http/events.js";
import { ApiError } from "../http/problem.js";

type IndexRow = Prisma.IndexGetPayload<object>;
type TokenRow = { address: string; symbol: string | null; decimals: number | null };
type SnapshotRow = { blockNumber: bigint; timestamp: Date; navUsd: Prisma.Decimal; sharePriceUsd: Prisma.Decimal; price0Usd: Prisma.Decimal; price1Usd: Prisma.Decimal };

const toBig = (value: Prisma.Decimal): bigint => BigInt(value.toFixed());

/** The Index row, or 404 INDEX_NOT_FOUND. */
export async function requireIndex(prisma: PrismaClient, chainId: number, address: string): Promise<IndexRow> {
  const row = await prisma.index.findUnique({ where: { chainId_address: { chainId, address } } });
  if (row === null) throw new ApiError("INDEX_NOT_FOUND", `No Index at ${address} on chain ${chainId}`);
  return row;
}

/** Symbol and decimals of the assets, from Token; an asset without a row keeps nulls. */
async function tokensOf(prisma: PrismaClient, chainId: number, addresses: string[]): Promise<(address: string) => TokenRow> {
  const rows = await prisma.token.findMany({ where: { chainId, address: { in: [...new Set(addresses)] } }, select: { address: true, symbol: true, decimals: true } });
  const byAddress = new Map(rows.map((row) => [row.address, row]));
  return (address) => byAddress.get(address) ?? { address, symbol: null, decimals: null };
}

/**
 * The latest NavSnapshot of each Index (one findFirst each, in parallel, on the unique index (chainId, indexAddress,
 * blockNumber)); an Index without snapshot is absent from the map. The only reader of "latest price of an Index" for
 * the Index, position and keeper routes: if one query with DISTINCT ON is ever needed, it changes here.
 */
export async function latestSnapshots(prisma: PrismaClient, chainId: number, indexes: readonly string[]): Promise<Map<string, SnapshotRow>> {
  const rows = await Promise.all(
    [...new Set(indexes)].map((indexAddress) =>
      prisma.navSnapshot.findFirst({
        where: { chainId, indexAddress },
        orderBy: { blockNumber: "desc" },
        select: { indexAddress: true, blockNumber: true, timestamp: true, navUsd: true, sharePriceUsd: true, price0Usd: true, price1Usd: true },
      }),
    ),
  );
  return new Map(rows.flatMap((row) => (row === null ? [] : [[row.indexAddress, row] as const])));
}

/**
 * Valuation of an Index with the SDK: current reserves and weights of the Index row, prices (USD 18 decimals) of the
 * latest NavSnapshot. Null when a price or an asset's decimals are missing, or when the SDK refuses the snapshot.
 */
export function valuationOf(row: IndexRow, snapshot: SnapshotRow | undefined, decimals0: number | null, decimals1: number | null): { valuation: IndexValuation; needsRebalance: boolean | null } | null {
  if (snapshot === undefined || decimals0 === null || decimals1 === null) return null;
  let index: SdkIndex;
  try {
    index = SdkIndex.fromSnapshot({
      address: row.address as `0x${string}`,
      asset0: row.asset0 as `0x${string}`,
      asset1: row.asset1 as `0x${string}`,
      decimals0,
      decimals1,
      // USDC does not enter the NAV (the indexer passes the same placeholders).
      usdcDecimals: 6,
      reserve0: toBig(row.reserve0),
      reserve1: toBig(row.reserve1),
      weight0: BigInt(row.weight0),
      weight1: BigInt(row.weight1),
      feePercentage: BigInt(row.feePercentage),
      totalFees: toBig(row.accruedFees),
      totalSupply: toBig(row.totalSupply),
      isInitialized: row.initialized,
      priceAsset0: toBig(snapshot.price0Usd),
      priceAsset1: toBig(snapshot.price1Usd),
      priceUsdc: 10n ** 18n,
    });
  } catch {
    return null;
  }
  return { valuation: index.getValuation(), needsRebalance: row.initialized ? index.needsRebalance() : null };
}

function summaryOf(row: IndexRow, token: (address: string) => TokenRow, snapshot: SnapshotRow | undefined) {
  return {
    address: row.address,
    name: row.name,
    symbol: row.symbol,
    asset0: token(row.asset0),
    asset1: token(row.asset1),
    weight0: row.weight0,
    weight1: row.weight1,
    feePercentage: row.feePercentage,
    initialized: row.initialized,
    totalSupply: row.totalSupply,
    holderCount: row.holderCount,
    tvlUsd: snapshot?.navUsd ?? null,
    sharePriceUsd: snapshot?.sharePriceUsd ?? null,
    createdBlock: row.createdBlock,
    createdAt: row.createdAt,
  };
}

/** Every Index of the chain by creation; optionally only those holding one of `assets`, or in one state. */
export async function listIndexes(prisma: PrismaClient, chainId: number, filters: { asset?: string[] | undefined; status?: "CREATED" | "INITIALIZED" | undefined }) {
  const rows = await prisma.index.findMany({
    where: {
      chainId,
      ...(filters.asset === undefined ? {} : { OR: [{ asset0: { in: filters.asset } }, { asset1: { in: filters.asset } }] }),
      ...(filters.status === undefined ? {} : { initialized: filters.status === "INITIALIZED" }),
    },
    orderBy: [{ createdBlock: "asc" }, { address: "asc" }],
  });
  const [token, snapshots] = await Promise.all([
    tokensOf(prisma, chainId, rows.flatMap((row) => [row.asset0, row.asset1])),
    latestSnapshots(prisma, chainId, rows.map((row) => row.address)),
  ]);
  return rows.map((row) => summaryOf(row, token, snapshots.get(row.address)));
}

/** The open weight proposal of an Index (PENDING or EXPIRED: an expired one is still open on chain), or null. */
export function getPendingWeightProposal(prisma: PrismaClient, chainId: number, indexAddress: string) {
  return prisma.weightProposal.findFirst({ where: { chainId, indexAddress, status: { in: ["PENDING", "EXPIRED"] } }, orderBy: [...EVENT_ORDER] });
}

export async function getIndexDetail(prisma: PrismaClient, chainId: number, address: string) {
  const row = await requireIndex(prisma, chainId, address);
  const [token, snapshots, pending] = await Promise.all([
    tokensOf(prisma, chainId, [row.asset0, row.asset1]),
    latestSnapshots(prisma, chainId, [row.address]),
    getPendingWeightProposal(prisma, chainId, row.address),
  ]);
  return {
    ...summaryOf(row, token, snapshots.get(row.address)),
    sharesDecimals: 18 as const,
    initialWeight0: row.initialWeight0,
    initialWeight1: row.initialWeight1,
    reserve0: row.reserve0,
    reserve1: row.reserve1,
    accruedFees: row.accruedFees,
    assetManager: row.assetManager,
    createdTxHash: row.createdTxHash,
    initializer: row.initializer,
    initializedBlock: row.initializedBlock,
    initializedAt: row.initializedAt,
    updatedBlock: row.updatedBlock,
    pendingWeightProposal: pending,
  };
}

export async function getIndexComposition(prisma: PrismaClient, chainId: number, address: string) {
  const row = await requireIndex(prisma, chainId, address);
  const [token, snapshots] = await Promise.all([tokensOf(prisma, chainId, [row.asset0, row.asset1]), latestSnapshots(prisma, chainId, [row.address])]);
  const snapshot = snapshots.get(row.address);
  const valued = valuationOf(row, snapshot, token(row.asset0).decimals, token(row.asset1).decimals);
  return {
    reserve0: row.reserve0,
    reserve1: row.reserve1,
    targetWeight0: row.weight0,
    targetWeight1: row.weight1,
    valuation:
      valued === null || snapshot === undefined
        ? null
        : {
            price0Usd: snapshot.price0Usd,
            price1Usd: snapshot.price1Usd,
            usdValue0: valued.valuation.usdValue0,
            usdValue1: valued.valuation.usdValue1,
            totalUsdValue: valued.valuation.totalUsdValue,
            effectiveWeight0: Number(valued.valuation.effectiveWeight0),
            effectiveWeight1: Number(valued.valuation.effectiveWeight1),
            needsRebalance: valued.needsRebalance,
            pricedAtBlock: snapshot.blockNumber,
            pricedAt: snapshot.timestamp,
          },
  };
}

export async function getIndexStats(prisma: PrismaClient, chainId: number, address: string, from: Date, to: Date) {
  const row = await requireIndex(prisma, chainId, address);
  const period = { chainId, indexAddress: address, timestamp: { gte: from, lt: to } };
  const [snapshots, trades, collected] = await Promise.all([
    latestSnapshots(prisma, chainId, [address]),
    prisma.trade.groupBy({ by: ["kind"], where: { ...period, kind: { in: ["MINT", "REDEEM"] } }, _count: { _all: true }, _sum: { usdcAmount: true, feeAmount: true } }),
    // The same period as the trades: every amount of the answer but accruedFees (a state, not a flow) covers [from, to).
    prisma.feeCollection.aggregate({ where: period, _sum: { amount: true } }),
  ]);
  const of = (kind: "MINT" | "REDEEM") => trades.find((group) => group.kind === kind);
  const sum = (value: Prisma.Decimal | null | undefined): bigint => (value === null || value === undefined ? 0n : toBig(value));
  const snapshot = snapshots.get(address);
  return {
    from,
    to,
    totalSupply: row.totalSupply,
    holderCount: row.holderCount,
    tvlUsd: snapshot?.navUsd ?? null,
    sharePriceUsd: snapshot?.sharePriceUsd ?? null,
    mintCount: of("MINT")?._count._all ?? 0,
    redeemCount: of("REDEEM")?._count._all ?? 0,
    mintVolumeUsdc: sum(of("MINT")?._sum.usdcAmount),
    redeemVolumeUsdc: sum(of("REDEEM")?._sum.usdcAmount),
    feesUsdc: sum(of("MINT")?._sum.feeAmount) + sum(of("REDEEM")?._sum.feeAmount),
    feesCollectedUsdc: sum(collected._sum.amount),
    accruedFeesUsdc: row.accruedFees,
  };
}

/** Sort key of the holders: balance descending, then address ascending. */
export type HolderKey = { balance: string; user: string };

export async function getIndexHolders(prisma: PrismaClient, chainId: number, address: string, take: number, after: HolderKey | undefined) {
  await requireIndex(prisma, chainId, address);
  const rows = await prisma.position.findMany({
    where: {
      chainId,
      indexAddress: address,
      balance: { gt: 0 },
      ...(after === undefined ? {} : { OR: [{ balance: { lt: after.balance } }, { balance: after.balance, user: { gt: after.user } }] }),
    },
    orderBy: [{ balance: "desc" }, { user: "asc" }],
    take,
    select: { user: true, balance: true, updatedBlock: true },
  });
  return rows.map((row) => ({ address: row.user, balance: row.balance, updatedBlock: row.updatedBlock }));
}

export async function getIndexWeightProposals(
  prisma: PrismaClient,
  chainId: number,
  address: string,
  status: "PENDING" | "EXECUTED" | "CANCELLED" | "EXPIRED" | undefined,
  take: number,
  after: EventKey | undefined,
) {
  await requireIndex(prisma, chainId, address);
  return prisma.weightProposal.findMany({
    where: { chainId, indexAddress: address, ...(status === undefined ? {} : { status }), ...afterEvent(after) },
    orderBy: [...EVENT_ORDER],
    take,
  });
}
