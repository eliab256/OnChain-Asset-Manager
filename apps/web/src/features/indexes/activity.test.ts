import { describe, expect, it } from "vitest";
import type { Schemas } from "../../api/schema.generated";
import { mergeActivity } from "./activity";

const trade = (block: string, logIndex: number): Schemas["Trade"] => ({
  index: "0xi",
  kind: "MINT",
  user: "0xu",
  shares: "1",
  asset0Amount: "0",
  asset1Amount: "0",
  usdcAmount: "100",
  feeAmount: "1",
  blockNumber: block,
  txHash: `0xt${block}${logIndex}`,
  logIndex,
  timestamp: "2026-12-14T00:00:00Z",
});
const rebalance = (block: string, logIndex: number): Schemas["Rebalance"] => ({
  origin: "DIRECT",
  outcome: "FAILED",
  caller: "0xk",
  asset0ReserveBefore: null,
  asset1ReserveBefore: null,
  asset0ReserveAfter: null,
  asset1ReserveAfter: null,
  reasonData: "0x",
  error: { errorName: "Index__RebalanceSlippageTooHigh", args: [] },
  blockNumber: block,
  txHash: `0xr${block}${logIndex}`,
  logIndex,
  timestamp: "2026-12-14T00:00:00Z",
});
const fee = (block: string, logIndex: number): Schemas["FeeCollection"] => ({
  feeCollector: "0xf",
  amount: "5",
  caller: "0xf",
  blockNumber: block,
  txHash: `0xf${block}${logIndex}`,
  logIndex,
  timestamp: "2026-12-14T00:00:00Z",
});

describe("mergeActivity", () => {
  it("orders by block then log index, newest first, across the three lists", () => {
    const rows = mergeActivity([trade("10", 1), trade("8", 0)], [rebalance("10", 3)], [fee("9", 0)], 10);
    expect(rows.map((r) => `${r.kind}@${r.blockNumber}:${r.logIndex}`)).toEqual(["REBALANCE@10:3", "MINT@10:1", "FEES@9:0", "MINT@8:0"]);
  });

  it("orders blocks as numbers, not strings", () => {
    const rows = mergeActivity([trade("9", 0), trade("10", 0)], [], [], 10);
    expect(rows.map((r) => r.blockNumber)).toEqual([10n, 9n]);
  });

  it("keeps the rebalance outcome and error and cuts to the limit", () => {
    const rows = mergeActivity([trade("1", 0)], [rebalance("2", 0)], [], 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "REBALANCE", outcome: "FAILED", errorName: "Index__RebalanceSlippageTooHigh" });
  });
});
