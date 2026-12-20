import { describe, expect, it } from "vitest";
import type { PricePoint } from "../mock/market";
import { PERIODS, isPeriod, slicePeriod } from "./periods";

const daily = (n: number): PricePoint[] => Array.from({ length: n }, (_, i) => ({ t: i, v: i }));

describe("isPeriod", () => {
  it("accepts only the listed periods", () => {
    for (const p of PERIODS) expect(isPeriod(p)).toBe(true);
    for (const value of ["1d", "7D", "", null, undefined, 7]) expect(isPeriod(value), String(value)).toBe(false);
  });
});

describe("slicePeriod", () => {
  it("keeps the last days plus one point, so 7d has 7 daily changes", () => {
    const points = daily(400);
    expect(slicePeriod(points, "7d")).toEqual(points.slice(392));
    expect(slicePeriod(points, "30d")).toHaveLength(31);
    expect(slicePeriod(points, "90d")).toHaveLength(91);
    expect(slicePeriod(points, "1y")).toHaveLength(366);
    expect(slicePeriod(points, "1y").at(-1)).toEqual(points.at(-1));
  });

  it("returns the whole series when it is shorter than the period", () => {
    const points = daily(5);
    expect(slicePeriod(points, "30d")).toEqual(points);
    expect(slicePeriod([], "7d")).toEqual([]);
  });
});
