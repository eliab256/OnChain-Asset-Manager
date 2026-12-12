// Keeper and operations data for the admin page (roadmap step 9), from the DB only. "Now" is the time of the last
// indexed block (chainTime.ts), as the contracts compare with block.timestamp.
import { indexAbi, protocolAddresses, type SupportedChainId } from "@oam/abi";
import type { PrismaClient } from "@oam/db";
import { isPriceFeedStale } from "@oam/sdk";
import { encodeErrorResult } from "viem";
import { afterEvent, EVENT_ORDER, type EventKey } from "../http/events.js";
import type { IndexActionName } from "../http/schemas.js";
import { getChainNow } from "./chainTime.js";
import { decodeReason } from "./history.js";
import { latestSnapshots, valuationOf } from "./indexes.js";

/** How many IndexerError rows getIndexerStatus returns. */
export const RECENT_ERRORS = 20;

export async function getIndexesToRebalance(prisma: PrismaClient, chainId: number) {
  const rows = await prisma.index.findMany({ where: { chainId, initialized: true }, orderBy: [{ createdBlock: "asc" }, { address: "asc" }] });
  const tokens = await prisma.token.findMany({ where: { chainId, address: { in: rows.flatMap((row) => [row.asset0, row.asset1]) } }, select: { address: true, decimals: true } });
  const decimals = new Map(tokens.map((token) => [token.address, token.decimals]));
  const snapshots = await latestSnapshots(prisma, chainId, rows.map((row) => row.address));
  const candidates = [];
  for (const row of rows) {
    const snapshot = snapshots.get(row.address);
    const valued = valuationOf(row, snapshot, decimals.get(row.asset0) ?? null, decimals.get(row.asset1) ?? null);
    if (valued === null || snapshot === undefined || valued.needsRebalance !== true) continue;
    const effective = Number(valued.valuation.effectiveWeight0);
    candidates.push({ index: row.address, name: row.name, targetWeight0: row.weight0, effectiveWeight0: effective, deviation: Math.abs(effective - row.weight0), pricedAtBlock: snapshot.blockNumber });
  }
  return candidates;
}

/** Proposals the keeper can execute now: PENDING with executableAt <= now <= expiresAt (db.md, "Expired proposals"). */
export async function getExecutableWeightUpdates(prisma: PrismaClient, chainId: number) {
  const now = await getChainNow(prisma, chainId);
  const rows = await prisma.weightProposal.findMany({
    where: { chainId, status: "PENDING", executableAt: { lte: now }, expiresAt: { gte: now } },
    orderBy: [{ executableAt: "asc" }, { indexAddress: "asc" }],
  });
  return rows.map((row) => ({ ...row, index: row.indexAddress }));
}

export function getCollectableFees(prisma: PrismaClient, chainId: number) {
  return prisma.index
    .findMany({ where: { chainId, accruedFees: { gt: 0 } }, orderBy: [{ accruedFees: "desc" }, { address: "asc" }], select: { address: true, name: true, accruedFees: true } })
    .then((rows) => rows.map((row) => ({ index: row.address, name: row.name, accruedFees: row.accruedFees })));
}

/**
 * IndexActionFailed rows that are skips, not failures (db.md, "Origine ed esito di Rebalance" and "Fee da raccogliere a
 * zero"): a rebalance of an Index already within threshold and a fee collection with nothing accrued. Both errors have
 * no arguments, so their encoding is the 4-byte selector, taken from the ABI rather than written by hand.
 */
const SKIPS = [
  { action: "REBALANCE" as const, reasonData: { startsWith: encodeErrorResult({ abi: indexAbi, errorName: "Index__RebalanceNotNeeded" }) } },
  { action: "COLLECT_FEES" as const, reasonData: { startsWith: encodeErrorResult({ abi: indexAbi, errorName: "Index__NoFeesToCollect" }) } },
];


/**
 * Failed actions: IndexActionFailed rows and the failed rebalances inside a weight update, merged in the event order.
 * Both lists are read with the same cursor and `take`, then merged and cut: the page is exact (keyset on both). The
 * skips are left out in the query, not after it, so that a page is never short.
 */
export async function getFailedActions(prisma: PrismaClient, chainId: number, filters: { action?: IndexActionName | undefined; index?: string | undefined }, take: number, after: EventKey | undefined) {
  const byIndex = filters.index === undefined ? {} : { indexAddress: filters.index };
  const wantsRebalances = filters.action === undefined || filters.action === "EXECUTE_WEIGHTS";
  const [actions, rebalances] = await Promise.all([
    prisma.indexActionLog.findMany({
      where: { chainId, success: false, NOT: SKIPS, ...byIndex, ...(filters.action === undefined ? {} : { action: filters.action }), ...afterEvent(after) },
      orderBy: [...EVENT_ORDER],
      take,
    }),
    wantsRebalances
      ? prisma.rebalance.findMany({ where: { chainId, origin: "WEIGHTS_UPDATE", outcome: "FAILED", ...byIndex, ...afterEvent(after) }, orderBy: [...EVENT_ORDER], take })
      : Promise.resolve([]),
  ]);
  const merged = [
    ...actions.map((row) => ({ source: "ACTION" as const, index: row.indexAddress, caller: row.caller, action: row.action, reasonData: row.reasonData, error: decodeReason(row.reasonData), blockNumber: row.blockNumber, txHash: row.txHash, logIndex: row.logIndex, timestamp: row.timestamp })),
    ...rebalances.map((row) => ({ source: "WEIGHTS_UPDATE_REBALANCE" as const, index: row.indexAddress, caller: row.caller, action: "EXECUTE_WEIGHTS" as const, reasonData: row.reasonData, error: decodeReason(row.reasonData), blockNumber: row.blockNumber, txHash: row.txHash, logIndex: row.logIndex, timestamp: row.timestamp })),
  ];
  merged.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime() || (a.blockNumber === b.blockNumber ? b.logIndex - a.logIndex : a.blockNumber < b.blockNumber ? 1 : -1));
  return merged.slice(0, take);
}

/** Feeds older than their maxDelay at the time of the last indexed block, with the Indexes they block. */
export async function getStalePriceFeeds(prisma: PrismaClient, chainId: SupportedChainId) {
  const now = await getChainNow(prisma, chainId);
  const [feeds, indexes] = await Promise.all([
    prisma.priceFeed.findMany({ where: { chainId }, orderBy: { asset: "asc" } }),
    prisma.index.findMany({ where: { chainId }, select: { address: true, asset0: true, asset1: true }, orderBy: [{ createdBlock: "asc" }, { address: "asc" }] }),
  ]);
  const usdc = protocolAddresses[chainId].usdc.toLowerCase();
  const stale = feeds.filter(
    (feed) =>
      feed.lastUpdatedAt === null ||
      isPriceFeedStale({ updatedAt: BigInt(Math.floor(feed.lastUpdatedAt.getTime() / 1000)), blockTimestamp: BigInt(Math.floor(now.getTime() / 1000)), maxDelay: feed.maxDelay }),
  );
  const tokens = await prisma.token.findMany({ where: { chainId, address: { in: stale.map((feed) => feed.asset) } }, select: { address: true, symbol: true } });
  const symbol = new Map(tokens.map((token) => [token.address, token.symbol]));
  return stale.map((feed) => ({
    ...feed,
    symbol: symbol.get(feed.asset) ?? (feed.asset === usdc ? "USDC" : null),
    blockedIndexes: indexes.filter((index) => feed.asset === usdc || index.asset0 === feed.asset || index.asset1 === feed.asset).map((index) => index.address),
  }));
}

/** Sort key of the keeper attempts: off-chain rows, so createdAt and the id (stable: a reorg never touches them). */
export type AttemptKey = { createdAt: Date; id: bigint };

export async function getKeeperAttempts(
  prisma: PrismaClient,
  chainId: number,
  filters: { job?: "REBALANCE" | "EXECUTE_WEIGHTS" | "COLLECT_FEES" | undefined; status?: "PENDING" | "SUCCESS" | "PARTIAL" | "FAILED" | undefined },
  take: number,
  after: AttemptKey | undefined,
) {
  const rows = await prisma.keeperAttempt.findMany({
    where: {
      chainId,
      ...(filters.job === undefined ? {} : { job: filters.job }),
      ...(filters.status === undefined ? {} : { status: filters.status }),
      ...(after === undefined ? {} : { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] }),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take,
  });
  const txHashes = rows.flatMap((row) => (row.txHash === null ? [] : [row.txHash]));
  const logs = await prisma.indexActionLog.findMany({ where: { chainId, txHash: { in: txHashes } }, orderBy: { logIndex: "asc" }, select: { txHash: true, indexAddress: true, action: true, success: true } });
  return rows.map((row) => ({
    ...row,
    index: row.indexAddress,
    outcomes: logs.filter((log) => log.txHash === row.txHash).map((log) => ({ index: log.indexAddress, action: log.action, success: log.success })),
  }));
}

export async function getIndexerStatus(prisma: PrismaClient, chainId: number) {
  const [checkpoint, status, counts, recent] = await Promise.all([
    prisma.checkpoint.findUnique({ where: { chainId } }),
    prisma.indexerStatus.findUnique({ where: { chainId } }),
    prisma.indexerError.groupBy({ by: ["kind"], where: { chainId }, _count: { _all: true }, orderBy: { kind: "asc" } }),
    prisma.indexerError.findMany({ where: { chainId }, orderBy: { id: "desc" }, take: RECENT_ERRORS }),
  ]);
  return {
    checkpoint: checkpoint === null ? null : { blockNumber: checkpoint.lastBlockNumber, blockHash: checkpoint.lastBlockHash, updatedAt: checkpoint.updatedAt },
    head:
      status === null
        ? null
        : { blockNumber: status.headBlockNumber, checkedAt: status.headCheckedAt, lagBlocks: status.lagBlocks, blocksPerSecond: status.blocksPerSecond, eventsPerSecond: status.eventsPerSecond },
    errorCounts: counts.map((group) => ({ kind: group.kind, count: group._count._all })),
    recentErrors: recent,
  };
}
