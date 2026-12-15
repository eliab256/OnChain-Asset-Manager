import type { Schemas } from "../../api/schema.generated";

/** Symbols of the two assets of an Index; a token without a readable symbol shows "?". */
export function pairSymbols(index: { asset0: Schemas["TokenInfo"]; asset1: Schemas["TokenInfo"] }): [string, string] {
  return [index.asset0.symbol ?? "?", index.asset1.symbol ?? "?"];
}
