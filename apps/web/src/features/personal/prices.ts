import { parseUnits } from "viem";
import { SHARES_DECIMALS, USD_DECIMALS } from "../../api/units";

/**
 * A USD amount typed by the user, 18 decimals. Accepts "12.5" and "12,5", up to 18 decimals, zero included (shares
 * received as a gift have a price of 0). Null when the input is not a number.
 */
export function parseUsd(input: string): bigint | null {
  const text = input.trim().replace(",", ".");
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(text)) return null;
  if ((text.split(".")[1] ?? "").length > USD_DECIMALS) return null;
  return parseUnits(text.endsWith(".") ? text.slice(0, -1) || "0" : text, USD_DECIMALS);
}

/**
 * Price per whole share, USD 18 decimals, as declareTransferCost wants it. From a price per share it is the value
 * itself; from the total paid it is total / shares, rounded down (shares in 18 decimals).
 */
export function pricePerShare(amountUsd: bigint, mode: "perShare" | "total", shares: bigint): bigint {
  if (mode === "perShare") return amountUsd;
  if (shares <= 0n) throw new Error("No shares to divide by");
  return (amountUsd * 10n ** BigInt(SHARES_DECIMALS)) / shares;
}
