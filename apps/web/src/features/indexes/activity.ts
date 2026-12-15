import type { Schemas } from "../../api/schema.generated";

/** One row of an Index's activity: a trade, a rebalance or a fee collection. */
export type ActivityRow =
  | { kind: "SEED" | "MINT" | "REDEEM"; account: string; usdcAmount: string | null; shares: string; key: string; blockNumber: bigint; logIndex: number; timestamp: string; txHash: string }
  | { kind: "REBALANCE"; account: string | null; outcome: Schemas["Rebalance"]["outcome"]; errorName: string | null; key: string; blockNumber: bigint; logIndex: number; timestamp: string; txHash: string }
  | { kind: "FEES"; account: string; usdcAmount: string; key: string; blockNumber: bigint; logIndex: number; timestamp: string; txHash: string };

/**
 * The three event lists merged newest first (by block, then log index: the order of the chain, not of the clock),
 * cut to `limit`. Each list must already be newest first and hold at least `limit` rows, as the API pages do.
 */
export function mergeActivity(
  trades: readonly Schemas["Trade"][],
  rebalances: readonly Schemas["Rebalance"][],
  fees: readonly Schemas["FeeCollection"][],
  limit: number,
): ActivityRow[] {
  const rows: ActivityRow[] = [
    ...trades.map((t) => ({
      kind: t.kind,
      account: t.user,
      usdcAmount: t.usdcAmount,
      shares: t.shares,
      key: `${t.txHash}:${t.logIndex}`,
      blockNumber: BigInt(t.blockNumber),
      logIndex: t.logIndex,
      timestamp: t.timestamp,
      txHash: t.txHash,
    })),
    ...rebalances.map((r) => ({
      kind: "REBALANCE" as const,
      account: r.caller,
      outcome: r.outcome,
      errorName: r.error?.errorName ?? null,
      key: `${r.txHash}:${r.logIndex}`,
      blockNumber: BigInt(r.blockNumber),
      logIndex: r.logIndex,
      timestamp: r.timestamp,
      txHash: r.txHash,
    })),
    ...fees.map((f) => ({
      kind: "FEES" as const,
      account: f.feeCollector,
      usdcAmount: f.amount,
      key: `${f.txHash}:${f.logIndex}`,
      blockNumber: BigInt(f.blockNumber),
      logIndex: f.logIndex,
      timestamp: f.timestamp,
      txHash: f.txHash,
    })),
  ];
  rows.sort((a, b) => (a.blockNumber === b.blockNumber ? b.logIndex - a.logIndex : a.blockNumber < b.blockNumber ? 1 : -1));
  return rows.slice(0, limit);
}
