// Rows written through Prisma for the integration tests of the routes: each factory fills every required column with
// a default and takes overrides. Event rows get a unique transaction hash from a counter, so (chainId, txHash,
// logIndex) never collides inside a test.
import type { Prisma, PrismaClient } from "@oam/db";

export const CHAIN = 31337;
let counter = 0;

/** A fresh transaction hash for an event row. */
export function txHash(): string {
  counter += 1;
  return `0x${counter.toString(16).padStart(64, "0")}`;
}

/** An address from a small number: 0x…0001 and so on. */
export function address(n: number): string {
  return `0x${n.toString(16).padStart(40, "0")}`;
}

/** A Date from a number of seconds, as block timestamps are. */
export const at = (seconds: number): Date => new Date(seconds * 1000);

export async function createIndex(prisma: PrismaClient, data: Partial<Prisma.IndexUncheckedCreateInput> & { address: string }): Promise<void> {
  await prisma.index.create({
    data: {
      chainId: CHAIN,
      name: `Index ${data.address}`,
      symbol: "IDX",
      asset0: address(0xa0),
      asset1: address(0xa1),
      feePercentage: 10_000,
      assetManager: address(0xee),
      initialWeight0: 500_000,
      initialWeight1: 500_000,
      weight0: 500_000,
      weight1: 500_000,
      createdBlock: 1n,
      createdTxHash: txHash(),
      createdAt: at(1),
      updatedBlock: 1n,
      ...data,
    },
  });
}

export async function createTokens(prisma: PrismaClient, decimals0 = 18, decimals1 = 8): Promise<void> {
  await prisma.token.createMany({
    data: [
      { chainId: CHAIN, address: address(0xa0), symbol: "WETH", name: "Wrapped Ether", decimals: decimals0 },
      { chainId: CHAIN, address: address(0xa1), symbol: "WBTC", name: "Wrapped Bitcoin", decimals: decimals1 },
    ],
  });
}

/** Block and Checkpoint at `number`, with the time that the routes use as "now". */
export async function setHead(prisma: PrismaClient, number: bigint, seconds: number): Promise<void> {
  await prisma.block.create({ data: { chainId: CHAIN, number, hash: txHash(), parentHash: txHash(), timestamp: at(seconds) } });
  await prisma.checkpoint.upsert({
    where: { chainId: CHAIN },
    create: { chainId: CHAIN, lastBlockNumber: number, lastBlockHash: `0x${"cd".repeat(32)}` },
    update: { lastBlockNumber: number },
  });
}

type EventPlace = { blockNumber: bigint; logIndex?: number; timestamp: Date };

export async function createTrade(prisma: PrismaClient, index: string, user: string, place: EventPlace, data: Partial<Prisma.TradeUncheckedCreateInput> = {}): Promise<void> {
  await prisma.trade.create({
    data: { chainId: CHAIN, indexAddress: index, kind: "MINT", user, shares: "1", asset0Amount: "1", asset1Amount: "1", usdcAmount: "100", feeAmount: "1", txHash: txHash(), logIndex: 0, ...place, ...data },
  });
}

export async function createTransfer(prisma: PrismaClient, index: string, from: string, to: string, place: EventPlace): Promise<void> {
  await prisma.shareTransfer.create({ data: { chainId: CHAIN, indexAddress: index, from, to, value: "5", txHash: txHash(), logIndex: 0, ...place } });
}

export async function createSnapshot(prisma: PrismaClient, index: string, blockNumber: bigint, timestamp: Date, data: Partial<Prisma.NavSnapshotUncheckedCreateInput> = {}): Promise<void> {
  await prisma.navSnapshot.create({
    data: {
      chainId: CHAIN,
      indexAddress: index,
      blockNumber,
      timestamp,
      trigger: "EVENT",
      reserve0: "1",
      reserve1: "1",
      totalSupply: "1",
      price0Usd: (2000n * 10n ** 18n).toString(),
      price1Usd: (60000n * 10n ** 18n).toString(),
      navUsd: "1",
      sharePriceUsd: "1",
      ...data,
    },
  });
}

export async function createActionLog(prisma: PrismaClient, index: string, place: EventPlace, data: Partial<Prisma.IndexActionLogUncheckedCreateInput> = {}): Promise<void> {
  await prisma.indexActionLog.create({ data: { chainId: CHAIN, indexAddress: index, caller: address(0xcc), action: "REBALANCE", success: false, reasonData: "0x", txHash: txHash(), logIndex: 0, ...place, ...data } });
}

export async function createRebalance(prisma: PrismaClient, index: string, place: EventPlace, data: Partial<Prisma.RebalanceUncheckedCreateInput> = {}): Promise<void> {
  await prisma.rebalance.create({ data: { chainId: CHAIN, indexAddress: index, origin: "DIRECT", outcome: "SUCCESS", caller: address(0xcc), txHash: txHash(), logIndex: 0, ...place, ...data } });
}
