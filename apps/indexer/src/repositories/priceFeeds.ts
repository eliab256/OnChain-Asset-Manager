// PriceFeed (one row per asset: the Chainlink proxy registered in the PriceFeedManager and the last round seen) and
// PricePoint (one row per round seen), roadmap step 12; db.md "Prezzi". The rounds come from the read at every block.
import type { Db } from "./db.js";

export type PriceFeedRow = {
  asset: string;
  feed: string;
  decimals: number | null;
  lastRoundId: bigint | null;
  lastAnswer: bigint | null;
};

const big = (value: { toFixed: () => string } | null): bigint | null => (value === null ? null : BigInt(value.toFixed()));

/** Every PriceFeed of the chain, by asset. */
export async function getPriceFeeds(db: Db, chainId: number): Promise<PriceFeedRow[]> {
  const rows = await db.priceFeed.findMany({ where: { chainId }, orderBy: { asset: "asc" } });
  return rows.map((row) => ({ asset: row.asset, feed: row.feed, decimals: row.decimals, lastRoundId: big(row.lastRoundId), lastAnswer: big(row.lastAnswer) }));
}

export type FeedConfig = { asset: string; feed: string; maxDelay: number; decimals: number | null; blockNumber: bigint };

/** PriceFeedRegistered: a new row with no round yet (the read at the end of the same block gives the first one). */
export async function insertPriceFeed(db: Db, chainId: number, config: FeedConfig): Promise<boolean> {
  const { count } = await db.priceFeed.createMany({
    data: [
      {
        chainId,
        asset: config.asset.toLowerCase(),
        feed: config.feed.toLowerCase(),
        maxDelay: config.maxDelay,
        decimals: config.decimals,
        registeredBlock: config.blockNumber,
        updatedBlock: config.blockNumber,
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}

/**
 * The round with the highest roundId seen for (asset, feed): what last* holds while that feed is the asset's. roundId
 * only grows on a proxy, so the highest is the last one seen.
 */
export async function lastPricePoint(db: Db, chainId: number, asset: string, feed: string, upTo?: bigint): Promise<{ roundId: bigint; answer: bigint; updatedAt: Date } | null> {
  const row = await db.pricePoint.findFirst({
    where: { chainId, asset: asset.toLowerCase(), feed: feed.toLowerCase(), ...(upTo === undefined ? {} : { blockNumber: { lte: upTo } }) },
    orderBy: { roundId: "desc" },
    select: { roundId: true, answer: true, updatedAt: true },
  });
  return row === null ? null : { roundId: BigInt(row.roundId.toFixed()), answer: BigInt(row.answer.toFixed()), updatedAt: row.updatedAt };
}

/**
 * Points the asset at another feed (PriceFeedUpdated, or a rollback), with its maxDelay and decimals; last* becomes the
 * last round already seen of that feed (none for a new feed), the same rule the recomputation follows.
 */
export async function setPriceFeedConfig(db: Db, chainId: number, config: FeedConfig): Promise<void> {
  const last = await lastPricePoint(db, chainId, config.asset, config.feed);
  await db.priceFeed.update({
    where: { chainId_asset: { chainId, asset: config.asset.toLowerCase() } },
    data: {
      feed: config.feed.toLowerCase(),
      maxDelay: config.maxDelay,
      decimals: config.decimals,
      updatedBlock: config.blockNumber,
      lastRoundId: last?.roundId.toString() ?? null,
      lastAnswer: last?.answer.toString() ?? null,
      lastUpdatedAt: last?.updatedAt ?? null,
    },
  });
}

export type RoundSeen = { asset: string; feed: string; roundId: bigint; answer: bigint; updatedAt: Date; blockNumber: bigint; timestamp: Date };

/**
 * A round seen for the first time: a PricePoint (skipped if the same round of the same feed is already there, as after
 * switching back to an old feed) and last* of the PriceFeed.
 */
export async function recordRound(db: Db, chainId: number, round: RoundSeen): Promise<void> {
  await db.pricePoint.createMany({
    data: [
      {
        chainId,
        asset: round.asset.toLowerCase(),
        feed: round.feed.toLowerCase(),
        roundId: round.roundId.toString(),
        answer: round.answer.toString(),
        updatedAt: round.updatedAt,
        blockNumber: round.blockNumber,
        timestamp: round.timestamp,
      },
    ],
    skipDuplicates: true,
  });
  await db.priceFeed.update({
    where: { chainId_asset: { chainId, asset: round.asset.toLowerCase() } },
    data: { lastRoundId: round.roundId.toString(), lastAnswer: round.answer.toString(), lastUpdatedAt: round.updatedAt },
  });
}

/**
 * The feed configuration of each asset whose PriceFeed changed after `blockNumber` (and existed at it), as the last
 * PriceFeedRegistered / PriceFeedUpdated up to that block says. Read before a rollback's transaction: the caller reads
 * the decimals of these feeds over RPC, which no table keeps.
 */
export async function feedConfigsAt(db: Db, chainId: number, blockNumber: bigint): Promise<Omit<FeedConfig, "decimals">[]> {
  const rows = await db.priceFeed.findMany({ where: { chainId, updatedBlock: { gt: blockNumber }, registeredBlock: { lte: blockNumber } }, select: { asset: true } });
  const configs: Omit<FeedConfig, "decimals">[] = [];
  for (const { asset } of rows) {
    const event = await db.rawEvent.findFirst({
      where: { chainId, eventName: { in: ["PriceFeedRegistered", "PriceFeedUpdated"] }, blockNumber: { lte: blockNumber }, args: { path: ["asset"], equals: asset } },
      orderBy: [{ blockNumber: "desc" }, { logIndex: "desc" }],
      select: { eventName: true, blockNumber: true, args: true },
    });
    if (event === null) continue;
    const args = event.args as { feed?: string; newFeed?: string; maxDelay: string };
    const feed = event.eventName === "PriceFeedRegistered" ? args.feed : args.newFeed;
    if (feed === undefined) continue;
    configs.push({ asset, feed, maxDelay: Number(args.maxDelay), blockNumber: event.blockNumber });
  }
  return configs;
}

/**
 * Rollback (db.md, "Reorg", point 3), after PricePoint was cut at the common block: the PriceFeed rows registered after
 * it go, the ones whose feed changed after it point back at the feed they had (`restore`, with decimals read over RPC),
 * and last* of every row becomes the last round left of its feed.
 * @returns How many rows were deleted and restored.
 */
export async function rollbackPriceFeeds(db: Db, chainId: number, common: bigint, restore: readonly FeedConfig[]): Promise<{ deleted: number; restored: number }> {
  const deleted = await db.priceFeed.deleteMany({ where: { chainId, registeredBlock: { gt: common } } });
  for (const config of restore) await setPriceFeedConfig(db, chainId, config);
  for (const row of await getPriceFeeds(db, chainId)) {
    const last = await lastPricePoint(db, chainId, row.asset, row.feed);
    await db.priceFeed.update({
      where: { chainId_asset: { chainId, asset: row.asset } },
      data: { lastRoundId: last?.roundId.toString() ?? null, lastAnswer: last?.answer.toString() ?? null, lastUpdatedAt: last?.updatedAt ?? null },
    });
  }
  return { deleted: deleted.count, restored: restore.length };
}
