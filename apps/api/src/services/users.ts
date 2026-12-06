// Public chain data of an address (roadmap step 7): balances, trades, transfers, allowances. The positions with their
// value are in positions.ts.
import type { PrismaClient } from "@oam/db";
import { maxUint256, zeroAddress } from "viem";
import { afterEvent, EVENT_ORDER, timeWhere, type EventKey } from "../http/events.js";

export async function getUserBalances(prisma: PrismaClient, chainId: number, user: string) {
  const rows = await prisma.position.findMany({
    where: { chainId, user, balance: { gt: 0 } },
    include: { index: { select: { name: true, symbol: true } } },
    orderBy: [{ index: { createdBlock: "asc" } }, { indexAddress: "asc" }],
  });
  return rows.map((row) => ({ index: row.indexAddress, name: row.index.name, symbol: row.index.symbol, balance: row.balance }));
}

export async function getUserTrades(
  prisma: PrismaClient,
  chainId: number,
  user: string,
  filters: { index?: string | undefined; kind?: "SEED" | "MINT" | "REDEEM" | undefined; from?: Date | undefined; to?: Date | undefined },
  take: number,
  after: EventKey | undefined,
) {
  const rows = await prisma.trade.findMany({
    where: {
      chainId,
      user,
      ...(filters.index === undefined ? {} : { indexAddress: filters.index }),
      ...(filters.kind === undefined ? {} : { kind: filters.kind }),
      ...timeWhere(filters.from, filters.to),
      ...afterEvent(after),
    },
    orderBy: [...EVENT_ORDER],
    take,
  });
  return rows.map((row) => ({ ...row, index: row.indexAddress }));
}

/**
 * Transfers of shares to or from the address between two holders: the mint (from 0x0) and the burn (to 0x0) are
 * trades, not transfers, and stay out. A self-transfer appears once, as "self".
 */
export async function getUserTransfers(
  prisma: PrismaClient,
  chainId: number,
  user: string,
  filters: { direction?: "in" | "out" | "all" | undefined; index?: string | undefined },
  take: number,
  after: EventKey | undefined,
) {
  const direction = filters.direction ?? "all";
  const side = direction === "in" ? [{ to: user }] : direction === "out" ? [{ from: user }] : [{ to: user }, { from: user }];
  const rows = await prisma.shareTransfer.findMany({
    where: {
      chainId,
      from: { not: zeroAddress },
      to: { not: zeroAddress },
      ...(filters.index === undefined ? {} : { indexAddress: filters.index }),
      AND: [{ OR: side }, afterEvent(after)],
    },
    orderBy: [...EVENT_ORDER],
    take,
  });
  return rows.map((row) => ({
    ...row,
    index: row.indexAddress,
    direction: row.from === row.to ? ("self" as const) : row.to === user ? ("in" as const) : ("out" as const),
  }));
}

/** Allowances of the address's shares that are not zero (the indexer deletes a row only on a rollback). */
export async function getUserAllowances(prisma: PrismaClient, chainId: number, owner: string) {
  const rows = await prisma.allowance.findMany({ where: { chainId, owner, value: { gt: 0 } }, orderBy: [{ indexAddress: "asc" }, { spender: "asc" }] });
  return rows.map((row) => ({ ...row, index: row.indexAddress, unlimited: BigInt(row.value.toFixed()) === maxUint256 }));
}
