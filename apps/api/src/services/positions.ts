// Positions of an address with the chain data only (getUserPositions without a session). Cost basis and PnL are
// personal (PositionCost) and arrive with the session (step 11).
import type { Prisma, PrismaClient } from "@oam/db";

const SCALE_18 = 10n ** 18n;

export type PositionPriceRow = { sharePriceUsd: Prisma.Decimal; valueUsd: bigint; block: bigint; timestamp: Date };

export type PublicPositionRow = {
  index: string;
  name: string;
  symbol: string;
  balance: Prisma.Decimal;
  sharesMinted: Prisma.Decimal;
  sharesBurned: Prisma.Decimal;
  usdcIn: Prisma.Decimal;
  usdcOut: Prisma.Decimal;
  feesPaid: Prisma.Decimal;
  seedUsdValue: Prisma.Decimal;
  updatedBlock: bigint;
  price: PositionPriceRow | null;
};

/**
 * Every Position of `user` on `chainId` (closed ones included), by Index creation, each with the latest share price
 * of its Index in the DB and the value of the balance at that price.
 * @param prisma The client of the API.
 * @param chainId Chain of the request.
 * @param user Address, lowercase.
 */
export async function getPublicPositions(prisma: PrismaClient, chainId: number, user: string): Promise<PublicPositionRow[]> {
  const rows = await prisma.position.findMany({
    where: { chainId, user },
    include: { index: { select: { name: true, symbol: true } } },
    orderBy: [{ index: { createdBlock: "asc" } }, { indexAddress: "asc" }],
  });

  // The latest NavSnapshot of each Index: one findFirst each on the unique index (chainId, indexAddress, blockNumber).
  // A user holds a few Indexes, so a few small queries beat a DISTINCT ON in raw SQL.
  const snapshots = await Promise.all(
    rows.map((row) =>
      prisma.navSnapshot.findFirst({
        where: { chainId, indexAddress: row.indexAddress },
        orderBy: { blockNumber: "desc" },
        select: { sharePriceUsd: true, blockNumber: true, timestamp: true },
      }),
    ),
  );

  return rows.map((row, i) => {
    const snapshot = snapshots[i];
    return {
      index: row.indexAddress,
      name: row.index.name,
      symbol: row.index.symbol,
      balance: row.balance,
      sharesMinted: row.sharesMinted,
      sharesBurned: row.sharesBurned,
      usdcIn: row.usdcIn,
      usdcOut: row.usdcOut,
      feesPaid: row.feesPaid,
      seedUsdValue: row.seedUsdValue,
      updatedBlock: row.updatedBlock,
      price:
        snapshot === null || snapshot === undefined
          ? null
          : {
              sharePriceUsd: snapshot.sharePriceUsd,
              // The formula of db.md, "PnL di un wallet": shares (18 decimals) × USD per share (18) / 10^18, rounded down.
              valueUsd: (BigInt(row.balance.toFixed()) * BigInt(snapshot.sharePriceUsd.toFixed())) / SCALE_18,
              block: snapshot.blockNumber,
              timestamp: snapshot.timestamp,
            },
    };
  });
}
