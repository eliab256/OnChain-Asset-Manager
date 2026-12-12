// Building blocks of the zod schemas (api.md §7, "Forma delle risposte" and "Input"). Output scalars take what Prisma
// returns (bigint, Decimal, Date) and give the JSON form, so a route cannot forget a conversion: the response schema
// is the only serialization. Every output scalar ends in a pipe to the JSON type, which is what the OpenAPI document
// describes (zod-openapi renders responses with their output type).
import { Prisma } from "@oam/db";
import { isAddress } from "viem";
import { z } from "zod";

const UNSIGNED_INTEGER = /^\d+$/;

/** A bigint or a Prisma Decimal as a decimal string, never in exponent notation. */
export function integerString(value: bigint | Prisma.Decimal): string {
  // Decimal.toString() switches to exponent notation from 1e21 ("1e+24" for a million tokens in wei); toFixed() never.
  return typeof value === "bigint" ? value.toString() : value.toFixed();
}

const bigintOrDecimal = z.union([z.bigint(), z.custom<Prisma.Decimal>((value) => Prisma.Decimal.isDecimal(value), "Expected a Decimal")]);

/**
 * Unsigned integer in base units (wei of the assets, 6 decimals for USDC, 18 for shares and USD), as a decimal string.
 * @param description Unit of the field, for the OpenAPI document (api.md §7: every amount names its unit).
 */
export function uintString(description: string) {
  return bigintOrDecimal
    .transform(integerString)
    .pipe(z.string().regex(UNSIGNED_INTEGER))
    .meta({ description, example: "1000000000000000000" });
}

/** Signed integer (a PnL) as a decimal string. */
export function intString(description: string) {
  return bigintOrDecimal
    .transform(integerString)
    .pipe(z.string().regex(/^-?\d+$/))
    .meta({ description, example: "-1500000000000000000" });
}

/** A weight of an Index as a JSON number in units of 1e6 (1_000_000 = 100%), like the contracts. */
export function weightNumber(description: string) {
  return z.number().int().min(0).max(1_000_000).meta({ description: `${description}, 1_000_000 = 100%` });
}

/** The actions of IndexActionTriggered / IndexActionFailed, as the IndexAction enum of the DB. */
export const INDEX_ACTIONS = ["INITIALIZE", "REBALANCE", "PROPOSE_WEIGHTS", "EXECUTE_WEIGHTS", "CANCEL_WEIGHTS", "COLLECT_FEES"] as const;
export const IndexActionName = z.enum(INDEX_ACTIONS).meta({ id: "IndexActionName" });
export type IndexActionName = z.infer<typeof IndexActionName>;

/** A block number (BigInt in the DB) as a decimal string. */
export const blockNumberString = z
  .bigint()
  .transform((value) => value.toString())
  .pipe(z.string().regex(UNSIGNED_INTEGER))
  .meta({ description: "Block number", example: "26178000" });

/** A Date as ISO 8601 in UTC. */
export const isoDate = z
  .date()
  .transform((value) => value.toISOString())
  .pipe(z.iso.datetime())
  .meta({ description: "ISO 8601, UTC", example: "2026-12-06T12:00:00.000Z" });

/** An address in the answer: already lowercase in the DB, checked so a mixed-case one cannot slip out. */
export const addressOut = z.string().regex(/^0x[0-9a-f]{40}$/).meta({ description: "Address, lowercase", example: "0x5fbdb2315678afecb367f032d93f642f64180aa3" });

/** A transaction hash in the answer. */
export const txHashOut = z.string().regex(/^0x[0-9a-f]{64}$/).meta({ description: "Transaction hash, lowercase" });

/**
 * An address in the input (path or query): lowercase or a valid EIP-55 checksum, normalized to lowercase. A mixed-case
 * address with a wrong checksum is refused, because it is more likely a typo than a different address.
 */
export const addressIn = z
  .string()
  .refine((value) => isAddress(value, { strict: true }), "Invalid address (lowercase, or EIP-55 checksum)")
  .transform((value) => value.toLowerCase() as `0x${string}`)
  .meta({ description: "Address, lowercase or EIP-55 checksum", example: "0x5FbDB2315678afecb367f032d93F642f64180aa3" });

/** Largest uint256: an input integer that a typed data field has to hold. */
const MAX_UINT256 = 2n ** 256n - 1n;

/**
 * An unsigned integer in the input, as a decimal string (JSON numbers lose precision above 2^53), up to uint256.
 * Leading zeros are refused: one value, one spelling.
 * @param description Unit of the field, for the OpenAPI document.
 */
export function uintIn(description: string) {
  return z
    .string()
    .regex(/^(0|[1-9]\d{0,77})$/, "Expected an unsigned integer as a decimal string")
    .transform((value) => BigInt(value))
    .refine((value) => value <= MAX_UINT256, "Above uint256")
    .meta({ description, example: "1000000000000000000" });
}

/** A transaction hash in the input, any case, normalized to lowercase. */
export const txHashIn = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, "Expected a 32-byte transaction hash")
  .transform((value) => value.toLowerCase() as `0x${string}`)
  .meta({ description: "Transaction hash" });

/**
 * An EIP-712 signature of an EOA: 65 bytes (r, s, v). The backend's own typed data are checked by ECDSA recovery only,
 * without a chain (api.md §10): an ERC-1271 or ERC-6492 signature of a smart wallet is refused.
 */
export const eoaSignatureIn = z
  .string()
  .regex(/^0x[0-9a-fA-F]{130}$/, "Expected a 65-byte signature of an externally owned account")
  .transform((value) => value as `0x${string}`)
  .meta({ description: "65-byte EIP-712 signature (r, s, v) of an externally owned account" });

/** Most values of one repeated query parameter: a filter is a few assets or Indexes, never hundreds. */
export const MAX_LIST_VALUES = 20;

/**
 * A query parameter that may repeat (`?asset=0x…&asset=0x…`): Express gives a string for one occurrence and an array
 * for more, this always gives an array (or undefined when absent), with at most MAX_LIST_VALUES values.
 */
export function queryList<T extends z.ZodType>(item: T) {
  return z
    .preprocess((value) => (value === undefined || Array.isArray(value) ? value : [value]), z.array(item).min(1).max(MAX_LIST_VALUES))
    .optional();
}

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

/** `limit` and `cursor` of every paginated list (api.md §7, "Paginazione"). */
export const paginationQuery = {
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT).meta({ description: `Rows per page, 1 to ${MAX_LIMIT}` }),
  cursor: z.string().min(1).optional().meta({ description: "nextCursor of the previous page, unchanged" }),
};
