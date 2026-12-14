// The API sends bigint and Decimal values as decimal strings in base units (api.md §7, "Numbers"):
// wei of the assets, 6 decimals for USDC, 18 for shares, weights in 1e6, every USD value with 18 decimals.
// Conversions happen here only, so a unit is never guessed in a component.
import { formatUnits } from "viem";

export const USDC_DECIMALS = 6;
export const SHARES_DECIMALS = 18;
export const USD_DECIMALS = 18;
export const WEIGHT_SCALE = 1_000_000;

/** Exact value, for math and for calls to the contracts. */
export function toBigInt(value: string): bigint {
  if (!/^-?\d+$/.test(value)) throw new Error(`Not an integer string: ${value}`);
  return BigInt(value);
}

/** Number for display only: loses precision beyond ~15 significant digits. */
export function unitsToNumber(value: string, decimals: number): number {
  return Number(formatUnits(toBigInt(value), decimals));
}

/** A USD value computed by the API (TVL, position value, cost, PnL). */
export const usdToNumber = (value: string) => unitsToNumber(value, USD_DECIMALS);
export const usdcToNumber = (value: string) => unitsToNumber(value, USDC_DECIMALS);
export const sharesToNumber = (value: string) => unitsToNumber(value, SHARES_DECIMALS);

/** A weight in 1e6 as a fraction: "600000" -> 0.6. */
export function weightToFraction(value: string): number {
  return Number(toBigInt(value)) / WEIGHT_SCALE;
}
