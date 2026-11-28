// Event tables of the share flows (seed, mint, redeem, transfer): Trade and ShareTransfer (db.md, "Evento → tabella"). One row per log, unique on
// (chainId, txHash, logIndex). The insert says whether the row is new: the handler applies the increments to
// Index and Position only then (indexer.md §5, "Incrementi solo su righe nuove").
import type { TradeKind } from "@oam/db";
import type { Db } from "./db.js";

/** Where a row coming from a log was emitted. */
export type EventLocation = {
  chainId: number;
  indexAddress: string;
  blockNumber: bigint;
  txHash: string;
  logIndex: number;
  /** Timestamp of the block. */
  timestamp: Date;
};

export type TradeInput = EventLocation & {
  kind: TradeKind;
  user: string;
  /** Shares minted or burned, 18 decimals. */
  shares: bigint;
  /** Asset token decimals. */
  asset0Amount: bigint;
  asset1Amount: bigint;
  /** USDC 6 decimals: usdcAmountIn (gross) for MINT, usdcAmountOut (net) for REDEEM, null for SEED. */
  usdcAmount: bigint | null;
  /** USDC 6 decimals, null for SEED. */
  feeAmount: bigint | null;
  /** USD value of each asset of the seed, 18 decimals; only for SEED, omitted otherwise. */
  asset0UsdValue?: bigint;
  asset1UsdValue?: bigint;
};

const location = (input: EventLocation) => ({
  chainId: input.chainId,
  indexAddress: input.indexAddress.toLowerCase(),
  blockNumber: input.blockNumber,
  txHash: input.txHash.toLowerCase(),
  logIndex: input.logIndex,
  timestamp: input.timestamp,
});

/**
 * Inserts a Trade row, skipping it when the same log is already stored.
 * @returns true if the row was inserted: false only when the block is processed again.
 */
export async function insertTrade(db: Db, input: TradeInput): Promise<boolean> {
  const { count } = await db.trade.createMany({
    data: [
      {
        ...location(input),
        kind: input.kind,
        user: input.user.toLowerCase(),
        shares: input.shares.toString(),
        asset0Amount: input.asset0Amount.toString(),
        asset1Amount: input.asset1Amount.toString(),
        usdcAmount: input.usdcAmount?.toString() ?? null,
        feeAmount: input.feeAmount?.toString() ?? null,
        asset0UsdValue: input.asset0UsdValue?.toString() ?? null,
        asset1UsdValue: input.asset1UsdValue?.toString() ?? null,
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}

export type ShareTransferInput = EventLocation & {
  from: string;
  to: string;
  /** Shares, 18 decimals. */
  value: bigint;
};

/**
 * Inserts a ShareTransfer row (every Transfer of an Index, mint and burn included), skipping it when the same log is
 * already stored.
 * @returns true if the row was inserted.
 */
export async function insertShareTransfer(db: Db, input: ShareTransferInput): Promise<boolean> {
  const { count } = await db.shareTransfer.createMany({
    data: [{ ...location(input), from: input.from.toLowerCase(), to: input.to.toLowerCase(), value: input.value.toString() }],
    skipDuplicates: true,
  });
  return count === 1;
}
