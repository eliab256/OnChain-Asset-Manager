import { describe, expect, it } from "vitest";
import type { Schemas } from "../../api/schema.generated";
import { en } from "../../i18n/locales/en";
import { makeFormatters } from "../../lib/format";
import { notificationBody, notificationLink, transferTxHash } from "./notificationText";

const f = makeFormatters("en");
const base = { dedupKey: "0xabc:3", index: "0xi", read: false, count: 1, recipients: ["0xr"], blockNumber: "10", txHash: "0xabc", createdAt: "2026-12-15T10:00:00Z" };
const names = { index: "IDX", token: (a: string) => (a === "0xweth" ? "WETH" : undefined) };

function n(payload: Schemas["NotificationPayload"]): Schemas["NotificationGroup"] {
  return { ...base, type: payload.type, payload };
}

describe("notificationBody", () => {
  it("writes a trade with shares and USDC from the payload units", () => {
    const text = notificationBody(en, f, n({ type: "TRADE_CONFIRMED", kind: "MINT", shares: "2500000000000000000", usdcAmount: "2500000", feeAmount: "0" }), names);
    expect(text).toBe("You bought 2.5 IDX shares for 2.5 USDC.");
  });

  it("names a token held by an Index and shortens one it doesn't know", () => {
    const stale = (asset: string) =>
      notificationBody(en, f, n({ type: "PRICE_FEED_STALE", asset, feed: "0xf", lastUpdatedAt: 1_765_000_000, maxDelay: 3600 }), names);
    expect(stale("0xweth")).toContain("The price of WETH");
    expect(stale("0x1234567890abcdef1234567890abcdef12345678")).toContain("The price of 0x1234…5678");
  });

  it("falls back to a readable reason for a failed rebalance without a protocol error", () => {
    expect(notificationBody(en, f, n({ type: "REBALANCE_FAILED", origin: "DIRECT", error: null }), names)).toContain("unknown reason");
  });
});

describe("notificationLink and transferTxHash", () => {
  it("sends MultiSig notifications to the admin page only for an owner", () => {
    const multisig = n({ type: "MULTISIG_READY", multisig: "0xm", txId: "4", target: "0xt", confirmations: 2, required: 2 });
    expect(notificationLink(multisig, true)).toBe("/admin");
    expect(notificationLink(multisig, false)).toBeNull();
    expect(notificationLink(n({ type: "REBALANCE_EXECUTED", origin: "DIRECT" }), false)).toBe("/index/0xi");
  });

  it("reads the transaction of a SHARES_RECEIVED from its dedupKey", () => {
    expect(transferTxHash(n({ type: "SHARES_RECEIVED", from: "0xs", shares: "1" }))).toBe("0xabc");
    expect(transferTxHash(n({ type: "REBALANCE_EXECUTED", origin: "DIRECT" }))).toBeNull();
  });
});
