import type { Schemas } from "../../api/schema.generated";
import { usdToNumber } from "../../api/units";
import type { PricePoint } from "../../lib/stats";

const DAY = 86_400_000;

/**
 * Asset price series (USD) from the Chainlink rounds the indexer stored. The x axis is the round's updatedAt; a round
 * without a USD price (feed no longer the asset's) is left out.
 */
export function assetPriceSeries(points: readonly Schemas["PricePoint"][]): PricePoint[] {
  const out: PricePoint[] = [];
  for (const p of points) {
    if (p.priceUsd !== null) out.push({ t: Date.parse(p.updatedAt), v: usdToNumber(p.priceUsd) });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Last value at or before `t` in a series sorted by time; undefined before the first point. */
function valueAt(points: readonly PricePoint[], t: number): number | undefined {
  let value: number | undefined;
  for (const p of points) {
    if (p.t > t) break;
    value = p.v;
  }
  return value;
}

/**
 * Both series on one daily grid ending at `toMs`: one point per day, the last known value at that moment (a price
 * holds until the next round or NAV change). Days where either series has no value yet are dropped, so the two
 * arrays have the same length and the same times: returns, correlation and drawdown compare like with like.
 */
export function alignDaily(a: readonly PricePoint[], b: readonly PricePoint[], fromMs: number, toMs: number): { a: PricePoint[]; b: PricePoint[] } {
  const outA: PricePoint[] = [];
  const outB: PricePoint[] = [];
  const days = Math.floor((toMs - fromMs) / DAY);
  for (let i = days; i >= 0; i--) {
    const t = toMs - i * DAY;
    const va = valueAt(a, t);
    const vb = valueAt(b, t);
    if (va === undefined || vb === undefined) continue;
    outA.push({ t, v: va });
    outB.push({ t, v: vb });
  }
  return { a: outA, b: outB };
}
