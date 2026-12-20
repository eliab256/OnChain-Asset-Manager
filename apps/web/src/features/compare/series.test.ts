import { describe, expect, it } from "vitest";
import { alignDaily, assetPriceSeries } from "./series";

const DAY = 86_400_000;
const T0 = Date.parse("2026-12-01T00:00:00Z");
const E18 = 10n ** 18n;

describe("assetPriceSeries", () => {
  it("reads priceUsd (18 decimals) at the round's updatedAt, sorted, without rounds lacking a price", () => {
    const point = (updatedAt: string, priceUsd: string | null) => ({ feed: "0x1", roundId: "1", answer: "1", decimals: 8, priceUsd, updatedAt, blockNumber: "1", timestamp: updatedAt });
    const out = assetPriceSeries([
      point("2026-12-02T00:00:00Z", (3000n * E18).toString()),
      point("2026-12-01T00:00:00Z", (2500n * E18 + E18 / 2n).toString()),
      point("2026-12-03T00:00:00Z", null),
    ]);
    expect(out).toEqual([
      { t: T0, v: 2500.5 },
      { t: T0 + DAY, v: 3000 },
    ]);
  });
});

describe("alignDaily", () => {
  it("puts both series on the same daily grid ending at `to`, carrying the last value forward", () => {
    const a = [
      { t: T0, v: 1 },
      { t: T0 + DAY + 5, v: 2 },
    ];
    const b = [{ t: T0 - DAY, v: 10 }];
    const { a: outA, b: outB } = alignDaily(a, b, T0, T0 + 3 * DAY);
    expect(outA.map((p) => p.t)).toEqual([T0, T0 + DAY, T0 + 2 * DAY, T0 + 3 * DAY]);
    expect(outA.map((p) => p.v)).toEqual([1, 1, 2, 2]);
    expect(outB.map((p) => p.v)).toEqual([10, 10, 10, 10]);
    expect(outB.map((p) => p.t)).toEqual(outA.map((p) => p.t));
  });

  it("drops the days before either series starts", () => {
    const a = [{ t: T0 + 2 * DAY, v: 5 }];
    const b = [{ t: T0, v: 1 }];
    const out = alignDaily(a, b, T0, T0 + 3 * DAY);
    expect(out.a.map((p) => p.t)).toEqual([T0 + 2 * DAY, T0 + 3 * DAY]);
    expect(out.b.map((p) => p.v)).toEqual([1, 1]);
  });

  it("is empty when a series has no point", () => {
    expect(alignDaily([], [{ t: T0, v: 1 }], T0, T0 + DAY)).toEqual({ a: [], b: [] });
  });
});
