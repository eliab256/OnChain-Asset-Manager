import { usdToNumber } from "../../api/units";
import type { Schemas } from "../../api/schema.generated";
import type { Period } from "../../lib/periods";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DAYS: Record<Period, number> = { "7d": 7, "30d": 30, "90d": 90, "1y": 365 };

/** One point of a chart: time in ms, value. */
export interface ChartPoint {
  t: number;
  v: number;
}

/**
 * Query of getIndexNavHistory for a period ending at `nowMs` (chain time). The interval keeps the series under the
 * API's 1,000 points: 7d and 30d hourly (168 and 720), 90d and 1y daily.
 */
export function navRange(period: Period, nowMs: number): { from: string; to: string; interval: "1h" | "1d" } {
  return {
    from: new Date(nowMs - DAYS[period] * DAY).toISOString(),
    // `to` is exclusive in the API: one second past now keeps the latest point.
    to: new Date(nowMs + 1000).toISOString(),
    interval: period === "7d" || period === "30d" ? "1h" : "1d",
  };
}

/** Share price series (USD per share) from the API points. */
export function sharePriceSeries(points: readonly Schemas["NavPoint"][]): ChartPoint[] {
  return points.map((p) => ({ t: Date.parse(p.timestamp), v: usdToNumber(p.sharePriceUsd) }));
}

/**
 * Change of the last value against the last one at least `windowMs` older, as a fraction (0.01 = +1%).
 * Undefined when the series doesn't reach that far back or the old value is zero.
 */
export function changeOver(points: readonly ChartPoint[], windowMs: number): number | undefined {
  const last = points.at(-1);
  if (!last) return undefined;
  let base: ChartPoint | undefined;
  for (const p of points) {
    if (p.t <= last.t - windowMs) base = p;
    else break;
  }
  if (!base || base.v === 0) return undefined;
  return last.v / base.v - 1;
}

export const ONE_DAY_MS = DAY;

/**
 * Decimals for the price axis: enough to tell the gridlines apart (a fresh Index moves by fractions of a cent
 * around $1), at least 2 and at most 8. The axis has four lines over the range, so the step is a quarter of it.
 */
export function axisDigits(values: readonly number[]): number {
  if (values.length < 2) return 2;
  const step = (Math.max(...values) - Math.min(...values)) / 4;
  if (step <= 0) return 2;
  return Math.min(8, Math.max(2, Math.ceil(-Math.log10(step))));
}
