import { describe, expect, it } from "vitest";
import { makeFormatters, shortAddress, shortHex } from "./format";

const ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const HASH = `0x${"ab".repeat(32)}`;

describe("shortAddress", () => {
  it("keeps 0x plus four characters and the last four", () => {
    expect(shortAddress(ADDRESS)).toBe("0x7099…79C8");
  });
});

describe("shortHex", () => {
  it("cuts a long hex in the middle, keeping 0x and `keep` characters on each side", () => {
    expect(shortHex(HASH)).toBe(`0x${"ab".repeat(5)}…${"ab".repeat(5)}`);
    expect(shortHex(HASH, 4)).toBe("0xabab…abab");
  });

  it("leaves a hex that is already short untouched", () => {
    expect(shortHex("0x1234")).toBe("0x1234");
    // 21 characters with keep = 10: the cut would not save anything
    const exact = `0x${"1".repeat(19)}`;
    expect(shortHex(exact)).toBe(exact);
  });
});

describe("makeFormatters (en)", () => {
  const f = makeFormatters("en");

  it("formats USD with at most two decimals, negatives and zero included", () => {
    expect(f.usd(1234.567)).toBe("$1,234.57");
    expect(f.usd(0)).toBe("$0.00");
    expect(f.usd(-12.5)).toBe("-$12.50");
    expect(f.usdPrecise(0.123456, 4)).toBe("$0.1235");
  });

  it("compacts large USD amounts", () => {
    expect(f.usdCompact(1_234_567)).toBe("$1.23M");
    expect(f.usdCompact(2_500_000_000)).toBe("$2.5B");
  });

  it("formats plain and fixed numbers", () => {
    expect(f.number(1.5)).toBe("1.5");
    expect(f.number(1.23456, 4)).toBe("1.2346");
    expect(f.fixed(1.5)).toBe("1.50");
    expect(f.fixed(0, 3)).toBe("0.000");
  });

  it("formats a fraction as a signed percentage", () => {
    expect(f.pct(0.0123)).toBe("+1.23%");
    expect(f.pct(-0.0123)).toBe("-1.23%");
    expect(f.pct(0)).toBe("0.00%");
    expect(f.pct(0.0123, false)).toBe("1.23%");
  });

  it("shows a change that rounds to 0.00% without a sign", () => {
    expect(f.pct(0.000001)).toBe("0.00%");
    expect(f.pct(-0.000001)).toBe("0.00%");
  });

  it("turns basis points into a percentage", () => {
    expect(f.bps(6_000)).toBe("60%");
    expect(f.bps(1)).toBe("0.01%");
    expect(f.bps(10_000)).toBe("100%");
  });

  it("formats dates", () => {
    // Noon UTC: the same calendar day in every time zone the tests may run in.
    const day = new Date("2026-12-14T12:00:00Z");
    expect(f.date(day)).toBe("Dec 14, 2026");
    expect(f.shortDate(day)).toBe("Dec 14");
    expect(f.dateTime(day)).toMatch(/^Dec 14, 2026/);
  });
});

describe("makeFormatters (other locales)", () => {
  it("uses the locale's separators", () => {
    const it_ = makeFormatters("it");
    expect(it_.usd(1234.5)).toBe("1234,50\u00a0USD");
    expect(it_.fixed(1234.5)).toBe("1234,50");
    expect(it_.pct(0.0123)).toBe("+1,23%");
    const es = makeFormatters("es");
    expect(es.number(12345.678)).toBe("12.345,68");
  });
});
