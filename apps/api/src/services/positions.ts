// Positions of an address (getUserPositions): the chain data of the address, public, and the personal part of its
// wallet group (PositionCost, roadmap step 11), given only to a session of that group.
import type { Prisma, PrismaClient } from "@oam/db";
import { latestSnapshots } from "./indexes.js";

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

  const prices = await latestSnapshots(prisma, chainId, rows.map((row) => row.indexAddress));

  return rows.map((row) => {
    const snapshot = prices.get(row.indexAddress);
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
        snapshot === undefined
          ? null
          : {
              sharePriceUsd: snapshot.sharePriceUsd,
              // The formula of db.md, "PnL di un wallet": shares (18 decimals) × USD per share (18) / 10^18, rounded down.
              valueUsd: valueAt(big(row.balance), snapshot.sharePriceUsd),
              block: snapshot.blockNumber,
              timestamp: snapshot.timestamp,
            },
    };
  });
}

const big = (value: Prisma.Decimal): bigint => BigInt(value.toFixed());

/** The formula of db.md, "PnL di un wallet": shares (18 decimals) × USD per share (18) / 10^18, rounded down. */
function valueAt(shares: bigint, sharePriceUsd: Prisma.Decimal): bigint {
  return (shares * big(sharePriceUsd)) / SCALE_18;
}

/** Cost and PnL of some shares of one Index (db.md, "Costo medio e PnL personali"). Amounts in USD 18 decimals. */
type CostFigures = {
  balance: bigint;
  costBasisUsd: bigint;
  unknownCostShares: bigint;
  realizedPnlUsd: bigint;
  /** balance × price; null without NavSnapshot. */
  valueUsd: bigint | null;
  /** (balance − unknownCostShares) × price − costBasisUsd; null without NavSnapshot. */
  unrealizedPnlUsd: bigint | null;
  /** realizedPnlUsd + unrealizedPnlUsd; null without NavSnapshot. */
  pnlUsd: bigint | null;
  /** Some shares have no known cost: the PnL covers only the others. */
  partial: boolean;
};

export type PersonalWalletRow = CostFigures & { wallet: string; index: string };
export type PersonalTotalRow = CostFigures & { index: string };
export type PersonalPositions = { wallets: string[]; positions: PersonalWalletRow[]; totals: PersonalTotalRow[] };

function figures(balance: bigint, costBasisUsd: bigint, unknownCostShares: bigint, realizedPnlUsd: bigint, price: Prisma.Decimal | undefined): CostFigures {
  if (price === undefined) {
    return { balance, costBasisUsd, unknownCostShares, realizedPnlUsd, valueUsd: null, unrealizedPnlUsd: null, pnlUsd: null, partial: unknownCostShares > 0n };
  }
  const unrealizedPnlUsd = valueAt(balance - unknownCostShares, price) - costBasisUsd;
  return {
    balance,
    costBasisUsd,
    unknownCostShares,
    realizedPnlUsd,
    valueUsd: valueAt(balance, price),
    unrealizedPnlUsd,
    pnlUsd: realizedPnlUsd + unrealizedPnlUsd,
    partial: unknownCostShares > 0n,
  };
}

/**
 * The personal part of getUserPositions: cost and PnL of every position of every wallet of the group (closed ones
 * included, they keep their realized PnL), by Index creation then wallet, and the totals of the group per Index. The
 * totals are the sums of the wallet rows, so they match what the page shows wallet by wallet. A Position without its
 * PositionCost row counts as zero cost: the indexer writes one for every Position in the same block, so the gap exists
 * only in a DB written by hand.
 * @param wallets The group, lowercase (groupVisibleTo).
 */
export async function getPersonalPositions(prisma: PrismaClient, chainId: number, wallets: string[]): Promise<PersonalPositions> {
  const rows = await prisma.position.findMany({
    where: { chainId, user: { in: wallets } },
    include: { cost: true },
    orderBy: [{ index: { createdBlock: "asc" } }, { indexAddress: "asc" }, { user: "asc" }],
  });
  const prices = await latestSnapshots(prisma, chainId, rows.map((row) => row.indexAddress));

  const positions = rows.map((row): PersonalWalletRow => {
    const cost = row.cost;
    return {
      wallet: row.user,
      index: row.indexAddress,
      ...figures(
        big(row.balance),
        cost === null ? 0n : big(cost.costBasisUsd),
        cost === null ? 0n : big(cost.unknownCostShares),
        cost === null ? 0n : big(cost.realizedPnlUsd),
        prices.get(row.indexAddress)?.sharePriceUsd,
      ),
    };
  });

  // Rows are grouped by Index already (sorted by Index first): one total per run of the same Index.
  const totals: PersonalTotalRow[] = [];
  for (const row of positions) {
    const last = totals.at(-1);
    if (last === undefined || last.index !== row.index) {
      const { wallet: _wallet, ...total } = row;
      totals.push(total);
      continue;
    }
    last.balance += row.balance;
    last.costBasisUsd += row.costBasisUsd;
    last.unknownCostShares += row.unknownCostShares;
    last.realizedPnlUsd += row.realizedPnlUsd;
    last.valueUsd = sumOrNull(last.valueUsd, row.valueUsd);
    last.unrealizedPnlUsd = sumOrNull(last.unrealizedPnlUsd, row.unrealizedPnlUsd);
    last.pnlUsd = sumOrNull(last.pnlUsd, row.pnlUsd);
    last.partial ||= row.partial;
  }
  return { wallets, positions, totals };
}

/** Both rows of one Index share its price, so either both are null or neither is. */
function sumOrNull(a: bigint | null, b: bigint | null): bigint | null {
  return a === null || b === null ? null : a + b;
}
