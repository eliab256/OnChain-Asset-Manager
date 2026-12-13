// The steps at the end of every block (indexer.md §4, "processBlock"; roadmap steps 11 and 12), split in two:
// - prepareEndOfBlock, before the block's transaction: the RPC read of every feed (one multicall), because it runs at
//   every block and must not hold a DB connection while it waits on the node (indexer.md §4, "RPC and transaction");
// - runEndOfBlock, inside the transaction after every handler: expired proposals, the new rounds (PricePoint and
//   PriceFeed.last*), the NavSnapshot of every Index whose reserves, supply or prices changed in the block, and the
//   personal cost (PositionCost, TransferCost) of every wallet group the block touched (roadmap step 13), and the
//   PRICE_FEED_STALE notifications of the feeds older than their maxDelay at the block (roadmap step 17).
import { NavTrigger, recomputeCostsOfUsers, type PrismaClient } from "@oam/db";
import { Index as SdkIndex } from "@oam/sdk";
import type { PublicClient } from "viem";
import { readFeedRounds, type FeedRead } from "./chain/feeds.js";
import type { ChainLog } from "./chain/logs.js";
import type { BlockHeader } from "./chain/blocks.js";
import type { Db } from "./repositories/db.js";
import { recordIndexerError } from "./repositories/errors.js";
import { insertNavSnapshot } from "./repositories/nav.js";
import { holdersOfAsset, insertNotifications } from "./repositories/notifications.js";
import { getPriceFeeds, recordRound } from "./repositories/priceFeeds.js";
import { expirePriceFeedProposals, expireWeightProposals } from "./repositories/proposals.js";
import { usdcOf } from "./handlers/common.js";

/** Events of an Index that change its reserves or its supply: its NavSnapshot of the block is EVENT. */
const STATE_EVENTS = new Set(["IndexInitialized", "SharesMinted", "SharesBurned", "IndexRebalanced"]);
const STANDARD_DECIMALS = 18;

export type EndOfBlockInput = {
  /** latestRoundData() of every feed, by lowercase feed address. */
  rounds: Map<string, FeedRead>;
  /** The Indexes whose reserves or supply change in the block (lowercase). */
  eventIndexes: Set<string>;
  /** Index → the users whose trades or transfers are in the block (lowercase, zero address excluded). */
  costUsers: Map<string, Set<string>>;
};

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * Reads, at the block, latestRoundData() of every feed in PriceFeed plus the ones the block's logs register or switch
 * to (PriceFeedRegistered, PriceFeedUpdated): those rows do not exist yet when the read starts, and without them the
 * first round of a new feed would wait for the next block. No feed, no RPC call.
 */
export async function prepareEndOfBlock(prisma: PrismaClient, client: PublicClient, chainId: number, blockNumber: bigint, logs: readonly ChainLog[]): Promise<EndOfBlockInput> {
  const feeds = (await getPriceFeeds(prisma, chainId)).map((row) => row.feed);
  const eventIndexes = new Set<string>();
  const costUsers = new Map<string, Set<string>>();
  const touch = (index: string, user: string) => {
    if (user.toLowerCase() === ZERO_ADDRESS) return;
    const users = costUsers.get(index.toLowerCase()) ?? new Set<string>();
    users.add(user.toLowerCase());
    costUsers.set(index.toLowerCase(), users);
  };
  for (const log of logs) {
    if (log.kind !== "decoded") continue;
    if (log.eventName === "IndexInitialized") touch(log.address, log.args.depositor);
    if (log.eventName === "SharesMinted" || log.eventName === "SharesBurned") touch(log.address, log.args.user);
    if (log.eventName === "Transfer") {
      touch(log.address, log.args.from);
      touch(log.address, log.args.to);
    }
    if (log.eventName === "PriceFeedRegistered") feeds.push(log.args.feed);
    if (log.eventName === "PriceFeedUpdated") feeds.push(log.args.newFeed);
    if (STATE_EVENTS.has(log.eventName)) eventIndexes.add(log.address.toLowerCase());
  }
  return { rounds: await readFeedRounds(client, feeds, blockNumber), eventIndexes, costUsers };
}

/** A Chainlink answer in USD with 18 decimals, as PriceFeedManager.getPrice normalises it. */
export function toUsd18(answer: bigint, decimals: number): bigint {
  return decimals <= STANDARD_DECIMALS ? answer * 10n ** BigInt(STANDARD_DECIMALS - decimals) : answer / 10n ** BigInt(decimals - STANDARD_DECIMALS);
}

/**
 * The block's end steps, inside its transaction and after every handler (see the file header).
 * @param blockIsNew The Block row was inserted now: the notifications are written only then, as the handlers' are.
 */
export async function runEndOfBlock(db: Db, chainId: number, block: BlockHeader, input: EndOfBlockInput, blockIsNew: boolean): Promise<void> {
  await expireWeightProposals(db, chainId, block.timestamp);
  await expirePriceFeedProposals(db, chainId, block.timestamp);

  // New rounds. The rows are read here, inside the transaction: the handlers of the block may have added or switched one.
  const changedAssets = new Set<string>();
  for (const row of await getPriceFeeds(db, chainId)) {
    const read = input.rounds.get(row.feed);
    if (read === undefined) continue;
    if (!read.ok) {
      await recordIndexerError(db, { chainId, blockNumber: block.number, kind: "priceRead", context: `${row.asset} ${row.feed}`, message: `latestRoundData() failed: ${read.error}` });
      continue;
    }
    if (read.round.roundId === row.lastRoundId) continue;
    await recordRound(db, chainId, {
      asset: row.asset,
      feed: row.feed,
      roundId: read.round.roundId,
      answer: read.round.answer,
      updatedAt: new Date(Number(read.round.updatedAt) * 1000),
      blockNumber: block.number,
      timestamp: block.timestamp,
    });
    changedAssets.add(row.asset);
  }
  if (input.eventIndexes.size > 0 || changedAssets.size > 0) await writeNavSnapshots(db, chainId, block, input.eventIndexes, changedAssets);
  await recomputeTouchedCosts(db, chainId, input.costUsers);
  if (blockIsNew) await notifyStaleFeeds(db, chainId, block);
}

/**
 * PRICE_FEED_STALE (db.md, "Notifications"): a feed is stale when timestamp of the block − lastUpdatedAt > maxDelay, with
 * the block's time, never the server's, so a block processed again gives the same key. After the new rounds, so a round
 * read in this block counts. dedupKey "stale:<feed>:<lastUpdatedAt in seconds>": one notification per stale round, at
 * the first block that sees it stale, to the holders of that block; a new round that goes stale again is a new key.
 * When the first stale block had no holder, the next one tries again.
 */
export async function notifyStaleFeeds(db: Db, chainId: number, block: BlockHeader): Promise<void> {
  const now = Math.floor(block.timestamp.getTime() / 1000);
  const feeds = await db.priceFeed.findMany({ where: { chainId, lastUpdatedAt: { not: null } }, orderBy: { asset: "asc" } });
  for (const row of feeds) {
    if (row.lastUpdatedAt === null) continue;
    const lastUpdatedAt = Math.floor(row.lastUpdatedAt.getTime() / 1000);
    if (now - lastUpdatedAt <= row.maxDelay) continue;
    const dedupKey = `stale:${row.feed}:${lastUpdatedAt}`;
    if ((await db.notification.count({ where: { chainId, type: "PRICE_FEED_STALE", dedupKey } })) > 0) continue;
    await insertNotifications(db, {
      chainId,
      recipients: await holdersOfAsset(db, chainId, row.asset, usdcOf(chainId)),
      indexAddress: null,
      payload: { type: "PRICE_FEED_STALE", asset: row.asset, feed: row.feed, lastUpdatedAt, maxDelay: row.maxDelay },
      dedupKey,
      blockNumber: block.number,
      txHash: null,
    });
  }
}

/**
 * The personal cost of every (Index, wallet group) the block touched, recomputed from scratch with the function shared
 * with the API (@oam/db, positionCost.ts). Each group once per Index, even when several of its wallets are in the block.
 * A Transfer that is not of an Index (no Index row) touches nothing.
 */
export async function recomputeTouchedCosts(db: Db, chainId: number, costUsers: ReadonlyMap<string, ReadonlySet<string>>): Promise<void> {
  for (const [index, users] of costUsers) {
    if ((await db.index.count({ where: { chainId, address: index } })) === 0) continue;
    await recomputeCostsOfUsers(db, chainId, index, users);
  }
}

/**
 * One NavSnapshot per Index touched in the block, with the values at the end of the block: EVENT when its reserves or
 * supply changed, PRICE when only a price of one of its two assets did (a new USDC round touches no Index: USDC is not
 * in the NAV). No row with totalSupply 0: there is no share price, and the gap in the chart is the true datum. The
 * valuation is the SDK's (Index.getValuation), the same math as the contract's.
 */
async function writeNavSnapshots(db: Db, chainId: number, block: BlockHeader, eventIndexes: Set<string>, changedAssets: Set<string>): Promise<void> {
  const assets = [...changedAssets];
  const indexes = await db.index.findMany({
    where: { chainId, OR: [{ address: { in: [...eventIndexes] } }, { asset0: { in: assets } }, { asset1: { in: assets } }] },
  });
  if (indexes.length === 0) return;
  const feeds = new Map((await getPriceFeeds(db, chainId)).map((row) => [row.asset, row]));
  const tokens = new Map(
    (await db.token.findMany({ where: { chainId, address: { in: indexes.flatMap((row) => [row.asset0, row.asset1]) } }, select: { address: true, decimals: true } })).map((row) => [
      row.address,
      row.decimals,
    ]),
  );

  for (const row of indexes) {
    const totalSupply = BigInt(row.totalSupply.toFixed());
    if (totalSupply === 0n) continue;
    const problem = (message: string) => recordIndexerError(db, { chainId, blockNumber: block.number, kind: "navSkipped", context: row.address, message });
    const feed0 = feeds.get(row.asset0);
    const feed1 = feeds.get(row.asset1);
    const decimals0 = tokens.get(row.asset0);
    const decimals1 = tokens.get(row.asset1);
    if (feed0?.lastAnswer == null || feed1?.lastAnswer == null || feed0.decimals === null || feed1.decimals === null) {
      await problem("no price (or no feed decimals) for one of the assets: NavSnapshot skipped");
      continue;
    }
    if (decimals0 === undefined || decimals1 === undefined) {
      await problem("no Token row (decimals) for one of the assets: NavSnapshot skipped");
      continue;
    }
    const price0Usd = toUsd18(feed0.lastAnswer, feed0.decimals);
    const price1Usd = toUsd18(feed1.lastAnswer, feed1.decimals);
    const reserve0 = BigInt(row.reserve0.toFixed());
    const reserve1 = BigInt(row.reserve1.toFixed());
    let valuation;
    try {
      valuation = SdkIndex.fromSnapshot({
        address: row.address as `0x${string}`,
        asset0: row.asset0 as `0x${string}`,
        asset1: row.asset1 as `0x${string}`,
        decimals0,
        decimals1,
        // USDC is not in the NAV: getValuation never reads its decimals or price, so any valid value does.
        usdcDecimals: 6,
        reserve0,
        reserve1,
        weight0: BigInt(row.weight0),
        weight1: BigInt(row.weight1),
        feePercentage: BigInt(row.feePercentage),
        totalFees: BigInt(row.accruedFees.toFixed()),
        totalSupply,
        isInitialized: row.initialized,
        priceAsset0: price0Usd,
        priceAsset1: price1Usd,
        priceUsdc: 10n ** 18n,
      }).getValuation();
    } catch (error) {
      await problem(`valuation refused: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    await insertNavSnapshot(db, {
      chainId,
      indexAddress: row.address,
      blockNumber: block.number,
      timestamp: block.timestamp,
      trigger: eventIndexes.has(row.address) ? NavTrigger.EVENT : NavTrigger.PRICE,
      reserve0,
      reserve1,
      totalSupply,
      price0Usd,
      price1Usd,
      navUsd: valuation.totalUsdValue,
      sharePriceUsd: valuation.sharePrice,
    });
  }
}
