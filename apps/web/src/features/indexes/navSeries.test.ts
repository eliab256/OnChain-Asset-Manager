import { describe, expect, it } from "vitest";
import { axisDigits, changeOver, navRange, ONE_DAY_MS, sharePriceSeries } from "./navSeries";

const NOW = Date.parse("2026-12-14T12:00:00Z");

describe("navRange", () => {
  it("ends at chain time and picks an interval under 1,000 points", () => {
    expect(navRange("7d", NOW)).toEqual({ from: "2026-12-07T12:00:00.000Z", to: "2026-12-14T12:00:01.000Z", interval: "1h" });
    expect(navRange("30d", NOW).interval).toBe("1h");
    expect(navRange("1y", NOW)).toMatchObject({ from: "2025-12-14T12:00:00.000Z", interval: "1d" });
  });
});

describe("sharePriceSeries", () => {
  it("converts the API points to USD per share", () => {
    const points = sharePriceSeries([
      { blockNumber: "1", timestamp: "2026-12-14T11:00:00Z", navUsd: "0", sharePriceUsd: "1010000000000000000", totalSupply: "0" },
    ]);
    expect(points).toEqual([{ t: Date.parse("2026-12-14T11:00:00Z"), v: 1.01 }]);
  });
});

describe("changeOver", () => {
  const H = 3_600_000;
  it("compares with the last point at least the window old", () => {
    const points = [
      { t: NOW - 30 * H, v: 100 },
      { t: NOW - 25 * H, v: 200 },
      { t: NOW - 10 * H, v: 300 },
      { t: NOW, v: 220 },
    ];
    expect(changeOver(points, ONE_DAY_MS)).toBeCloseTo(0.1);
  });

  it("is undefined when the series is shorter than the window or empty", () => {
    expect(changeOver([{ t: NOW - H, v: 1 }, { t: NOW, v: 2 }], ONE_DAY_MS)).toBeUndefined();
    expect(changeOver([], ONE_DAY_MS)).toBeUndefined();
  });
});

describe("axisDigits", () => {
  it("keeps 2 decimals for normal moves and a flat or single-point series", () => {
    expect(axisDigits([100, 120])).toBe(2);
    expect(axisDigits([1, 1])).toBe(2);
    expect(axisDigits([1])).toBe(2);
  });

  it("adds decimals until the gridlines differ, up to 8", () => {
    expect(axisDigits([1, 1.004])).toBe(3);
    expect(axisDigits([1, 1.00004])).toBe(5);
    expect(axisDigits([1, 1 + 1e-12])).toBe(8);
  });
});
