// Histories of the Indexes and of the asset prices (roadmap step 6). The series (NAV, prices) are aggregated in SQL:
// with an interval, the last point of each interval; without, every point. At most MAX_SERIES_POINTS per answer.
import type { Prisma, PrismaClient } from "@oam/db";
import { decodeProtocolError } from "@oam/sdk";
import { afterEvent, EVENT_ORDER, timeWhere, type EventKey } from "../http/events.js";
import { ApiError } from "../http/problem.js";
import { requireIndex } from "./indexes.js";

/** api.md §7, "Serie storiche": past this the client widens the interval or narrows the range. */
export const MAX_SERIES_POINTS = 1000;
export const SERIES_INTERVALS = ["1h", "1d", "1w"] as const;
export type SeriesInterval = (typeof SERIES_INTERVALS)[number];
/** Units of date_trunc: an allowlist, so no text of the request reaches the SQL. */
const TRUNC_UNIT: Record<SeriesInterval, string> = { "1h": "hour", "1d": "day", "1w": "week" };

function checkPoints<T>(rows: T[]): T[] {
  if (rows.length > MAX_SERIES_POINTS) {
    throw new ApiError("TOO_MANY_POINTS", `More than ${MAX_SERIES_POINTS} points: use a wider interval or a shorter range`);
  }
  return rows;
}

type NavRow = { blockNumber: bigint; timestamp: Date; navUsd: Prisma.Decimal; sharePriceUsd: Prisma.Decimal; totalSupply: Prisma.Decimal };

export async function getNavSeries(prisma: PrismaClient, chainId: number, index: string, from: Date, to: Date, interval: SeriesInterval | undefined) {
  await requireIndex(prisma, chainId, index);
  const limit = MAX_SERIES_POINTS + 1;
  if (interval === undefined) {
    return checkPoints(
      await prisma.navSnapshot.findMany({
        where: { chainId, indexAddress: index, timestamp: { gte: from, lt: to } },
        orderBy: [{ timestamp: "asc" }, { blockNumber: "asc" }],
        take: limit,
        select: { blockNumber: true, timestamp: true, navUsd: true, sharePriceUsd: true, totalSupply: true },
      }),
    );
  }
  // DISTINCT ON needs the same expression in ORDER BY: the bucket is computed once in the subquery.
  const rows = await prisma.$queryRaw<NavRow[]>`
    SELECT DISTINCT ON (bucket) "blockNumber", "timestamp", "navUsd", "sharePriceUsd", "totalSupply"
    FROM (
      SELECT date_trunc(${TRUNC_UNIT[interval]}, "timestamp") AS bucket, "blockNumber", "timestamp", "navUsd", "sharePriceUsd", "totalSupply"
      FROM "NavSnapshot"
      WHERE "chainId" = ${chainId} AND "indexAddress" = ${index} AND "timestamp" >= ${from} AND "timestamp" < ${to}
    ) AS points
    ORDER BY bucket ASC, "timestamp" DESC, "blockNumber" DESC
    LIMIT ${limit}`;
  return checkPoints(rows);
}

type PriceRow = { feed: string; roundId: Prisma.Decimal; answer: Prisma.Decimal; updatedAt: Date; blockNumber: bigint; timestamp: Date };

/** Price rounds of an asset, across feed replacements (PricePoint is read by asset). */
export async function getPriceSeries(prisma: PrismaClient, chainId: number, asset: string, from: Date, to: Date, interval: SeriesInterval | undefined) {
  const current = await prisma.priceFeed.findUnique({ where: { chainId_asset: { chainId, asset } }, select: { feed: true, decimals: true } });
  if (current === null) throw new ApiError("ASSET_NOT_FOUND", `No price feed for ${asset} on chain ${chainId}`);
  const limit = MAX_SERIES_POINTS + 1;
  const rows =
    interval === undefined
      ? await prisma.pricePoint.findMany({
          where: { chainId, asset, timestamp: { gte: from, lt: to } },
          orderBy: [{ timestamp: "asc" }, { blockNumber: "asc" }],
          take: limit,
          select: { feed: true, roundId: true, answer: true, updatedAt: true, blockNumber: true, timestamp: true },
        })
      : await prisma.$queryRaw<PriceRow[]>`
          SELECT DISTINCT ON (bucket) "feed", "roundId", "answer", "updatedAt", "blockNumber", "timestamp"
          FROM (
            SELECT date_trunc(${TRUNC_UNIT[interval]}, "timestamp") AS bucket, "feed", "roundId", "answer", "updatedAt", "blockNumber", "timestamp"
            FROM "PricePoint"
            WHERE "chainId" = ${chainId} AND "asset" = ${asset} AND "timestamp" >= ${from} AND "timestamp" < ${to}
          ) AS points
          ORDER BY bucket ASC, "timestamp" DESC, "blockNumber" DESC
          LIMIT ${limit}`;
  return checkPoints(rows).map((row) => {
    const decimals = row.feed === current.feed ? current.decimals : null;
    const answer = BigInt(row.answer.toFixed());
    return { ...row, decimals, priceUsd: decimals === null || answer < 0n ? null : toUsd18(answer, decimals) };
  });
}

/** A Chainlink answer in USD with 18 decimals, as the indexer normalises the prices of NavSnapshot. */
function toUsd18(answer: bigint, decimals: number): bigint {
  return decimals <= 18 ? answer * 10n ** BigInt(18 - decimals) : answer / 10n ** BigInt(decimals - 18);
}

export function decodeReason(reasonData: string | null): { errorName: string; args: string[] } | null {
  if (reasonData === null || !reasonData.startsWith("0x")) return null;
  const decoded = decodeProtocolError(reasonData as `0x${string}`);
  return decoded === undefined ? null : { errorName: decoded.errorName, args: decoded.args.map((arg) => String(arg)) };
}

type Range = { from?: Date | undefined; to?: Date | undefined };

export async function getIndexTrades(prisma: PrismaClient, chainId: number, index: string, filters: Range & { kind?: "SEED" | "MINT" | "REDEEM" | undefined }, take: number, after: EventKey | undefined) {
  await requireIndex(prisma, chainId, index);
  const rows = await prisma.trade.findMany({
    where: { chainId, indexAddress: index, ...(filters.kind === undefined ? {} : { kind: filters.kind }), ...timeWhere(filters.from, filters.to), ...afterEvent(after) },
    orderBy: [...EVENT_ORDER],
    take,
  });
  return rows.map((row) => ({ ...row, index: row.indexAddress }));
}

export async function getIndexRebalances(prisma: PrismaClient, chainId: number, index: string, filters: Range & { outcome?: "SUCCESS" | "FAILED" | "SKIPPED" | undefined }, take: number, after: EventKey | undefined) {
  await requireIndex(prisma, chainId, index);
  const rows = await prisma.rebalance.findMany({
    where: { chainId, indexAddress: index, ...(filters.outcome === undefined ? {} : { outcome: filters.outcome }), ...timeWhere(filters.from, filters.to), ...afterEvent(after) },
    orderBy: [...EVENT_ORDER],
    take,
  });
  return rows.map((row) => ({ ...row, error: decodeReason(row.reasonData) }));
}

export async function getIndexFeeCollections(prisma: PrismaClient, chainId: number, index: string, filters: Range, take: number, after: EventKey | undefined) {
  await requireIndex(prisma, chainId, index);
  return prisma.feeCollection.findMany({
    where: { chainId, indexAddress: index, ...timeWhere(filters.from, filters.to), ...afterEvent(after) },
    orderBy: [...EVENT_ORDER],
    take,
  });
}
