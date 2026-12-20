import { describe, expect, it } from "vitest";
import type { PricePoint } from "../mock/market";
import { correlation, dailyReturns, rebase, seriesStats } from "./stats";

const DAY = 86_400_000;
const series = (...values: number[]): PricePoint[] => values.map((v, i) => ({ t: i * DAY, v }));

describe("rebase", () => {
  it("scales the series so that it starts at the base, keeping the times", () => {
    expect(rebase(series(50, 75, 25))).toEqual(series(100, 150, 50));
    expect(rebase(series(2, 3), 1)).toEqual(series(1, 1.5));
  });

  it("returns an empty series for an empty one", () => {
    expect(rebase([])).toEqual([]);
  });
});

describe("dailyReturns", () => {
  it("gives one return per pair of consecutive points", () => {
    const r = dailyReturns(series(100, 110, 99));
    expect(r).toHaveLength(2);
    expect(r[0]).toBeCloseTo(0.1);
    expect(r[1]).toBeCloseTo(-0.1);
  });

  it("has no return with fewer than two points", () => {
    expect(dailyReturns([])).toEqual([]);
    expect(dailyReturns(series(100))).toEqual([]);
  });

  it("counts a fall to zero as a -100% return, and no return from zero", () => {
    expect(dailyReturns(series(100, 0))).toEqual([-1]);
    expect(dailyReturns(series(100, 0, 50))).toEqual([-1]);
  });
});

describe("seriesStats", () => {
  it("computes total return, drawdown and best and worst day", () => {
    const stats = seriesStats(series(100, 120, 90, 110));
    expect(stats.totalReturn).toBeCloseTo(0.1);
    // peak 120, trough 90
    expect(stats.maxDrawdown).toBeCloseTo(-0.25);
    // 90 → 110
    expect(stats.bestDay).toBeCloseTo(2 / 9);
    expect(stats.worstDay).toBeCloseTo(-0.25);
  });

  it("annualises the volatility of the daily returns over 365 days", () => {
    // returns +10% and -10%: sample standard deviation sqrt(0.02)
    const stats = seriesStats([{ t: 0, v: 100 }, { t: DAY, v: 110 }, { t: 2 * DAY, v: 99 }]);
    expect(stats.volatility).toBeCloseTo(Math.sqrt(0.02) * Math.sqrt(365));
  });

  it("is flat for a constant series and for a single point", () => {
    expect(seriesStats(series(5, 5, 5))).toEqual({ totalReturn: 0, volatility: 0, maxDrawdown: 0, bestDay: 0, worstDay: 0 });
    expect(seriesStats(series(5))).toEqual({ totalReturn: 0, volatility: 0, maxDrawdown: 0, bestDay: 0, worstDay: 0 });
  });

  it("is flat for an empty series", () => {
    expect(seriesStats([])).toEqual({ totalReturn: 0, volatility: 0, maxDrawdown: 0, bestDay: 0, worstDay: 0 });
  });

  it("has no drawdown when the series only rises", () => {
    expect(seriesStats(series(1, 2, 3, 4)).maxDrawdown).toBe(0);
  });
});

describe("correlation", () => {
  it("is 1 for series that move together and -1 for opposite ones", () => {
    const a = series(100, 110, 99, 120);
    expect(correlation(a, rebase(a, 7))).toBeCloseTo(1);
    // returns +10%, -10%, +20% against -10%, +10%, -20%
    const b = series(100, 90, 99, 79.2);
    expect(correlation(a, b)).toBeCloseTo(-1);
  });

  it("is 0 with fewer than two returns or a constant series", () => {
    expect(correlation(series(1, 2), series(1, 3))).toBe(0);
    expect(correlation(series(1, 2, 3), series(4, 4, 4))).toBe(0);
  });

  it("uses only the overlapping returns when the lengths differ", () => {
    const a = series(100, 110, 99, 120, 50);
    expect(correlation(a, series(100, 110, 99, 120))).toBeCloseTo(1);
  });
});
