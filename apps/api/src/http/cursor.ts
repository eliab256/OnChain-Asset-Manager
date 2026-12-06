// Cursors of the paginated lists (api.md §7, "Paginazione"). A cursor is base64url of JSON { k, f }: `k` is the sort
// key of the last row returned, `f` a fingerprint of the filters of the request that made it. The cursor is opaque but
// not signed: a forged key only moves the page to another point of public data, and it is validated like any input.
// A cursor reused with other filters, or not decodable, answers 400 INVALID_CURSOR, never 500.
import { createHash } from "node:crypto";
import type { z } from "zod";
import { ApiError } from "./problem.js";

/** JSON form of a sort key: strings and numbers only (bigint and dates travel as strings). */
export type CursorKey = Record<string, string | number>;

/** Length of the fingerprint in hex characters: 64 bits, enough to tell two filter sets of one client apart. */
const FINGERPRINT_LENGTH = 16;

/**
 * Fingerprint of the filters: SHA-256 of their canonical JSON (keys sorted, undefined dropped), truncated.
 * @param filters Parsed path and query parameters of the request, without `limit` and `cursor`.
 */
export function filtersFingerprint(filters: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(filters)).digest("hex").slice(0, FINGERPRINT_LENGTH);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function encodeCursor(key: CursorKey, fingerprint: string): string {
  return Buffer.from(JSON.stringify({ k: key, f: fingerprint }), "utf8").toString("base64url");
}

/**
 * Decodes a cursor and checks it against the filters of this request.
 * @param raw The `cursor` query parameter.
 * @param fingerprint filtersFingerprint of this request.
 * @param keySchema Schema of the sort key of the route: turns the JSON form back into typed values (bigint, Date).
 * @returns The typed sort key.
 */
export function decodeCursor<K>(raw: string, fingerprint: string, keySchema: z.ZodType<K>): K {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new ApiError("INVALID_CURSOR", "The cursor cannot be decoded");
  }
  if (typeof parsed !== "object" || parsed === null || !("k" in parsed) || !("f" in parsed)) {
    throw new ApiError("INVALID_CURSOR", "The cursor cannot be decoded");
  }
  const { k, f } = parsed;
  if (f !== fingerprint) throw new ApiError("INVALID_CURSOR", "The cursor was made with other filters: start again without it");
  const key = keySchema.safeParse(k);
  if (!key.success) throw new ApiError("INVALID_CURSOR", "The cursor cannot be decoded");
  return key.data;
}
