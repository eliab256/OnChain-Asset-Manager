import { formatUnits, parseUnits } from "viem";

/** Max slippage choices, as the Router's tolerance on the 1e6 scale (10_000 = 1%). */
export const SLIPPAGE_OPTIONS = { "0.5": 5_000n, "1": 10_000n, "2": 20_000n } as const;
export type Slippage = keyof typeof SLIPPAGE_OPTIONS;

/**
 * Smallest tolerance the Router accepts (> 0): the preview with it is the expected amount, the one with the
 * chosen tolerance is the minimum the transaction accepts.
 */
export const ESTIMATE_TOLERANCE = 1n;

/** Permit valid for 20 minutes of chain time. */
export const PERMIT_VALIDITY_SECONDS = 20n * 60n;

/**
 * Amount typed by the user, in base units. Accepts "1234.5" and "1234,5"; refuses more decimals than the
 * token has, signs, exponents and zero. Null when the input is not a valid positive amount.
 */
export function parseAmount(input: string, decimals: number): bigint | null {
  const text = input.trim().replace(",", ".");
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(text)) return null;
  const fraction = text.split(".")[1] ?? "";
  if (fraction.length > decimals) return null;
  const value = parseUnits(text.endsWith(".") ? text.slice(0, -1) || "0" : text, decimals);
  return value > 0n ? value : null;
}

/** Base units to the plain string the input field shows (no grouping, dot as separator). */
export function toInputString(value: bigint, decimals: number): string {
  return formatUnits(value, decimals);
}

/** Base units to a number for display only. */
export function toDisplayNumber(value: bigint, decimals: number): number {
  return Number(formatUnits(value, decimals));
}
