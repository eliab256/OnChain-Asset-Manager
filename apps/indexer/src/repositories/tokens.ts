// Token: metadata of the assets of the Indexes (db.md, "Evento → tabella", IndexCreated). Read once over RPC the
// first time an asset appears, then never again: ERC20 metadata does not change.
import type { Db } from "./db.js";

export type TokenInput = { chainId: number; address: string; name: string; symbol: string; decimals: number };

/** True when the token's metadata is already stored, so the handler can skip the RPC reads. */
export async function hasToken(db: Db, chainId: number, address: string): Promise<boolean> {
  const row = await db.token.findUnique({ where: { chainId_address: { chainId, address: address.toLowerCase() } }, select: { address: true } });
  return row !== null;
}

/**
 * Inserts the metadata of a token. An existing row is left as it is.
 * @returns true if the row was inserted.
 */
export async function insertToken(db: Db, input: TokenInput): Promise<boolean> {
  const { count } = await db.token.createMany({
    data: [{ chainId: input.chainId, address: input.address.toLowerCase(), name: input.name, symbol: input.symbol, decimals: input.decimals }],
    skipDuplicates: true,
  });
  return count === 1;
}
