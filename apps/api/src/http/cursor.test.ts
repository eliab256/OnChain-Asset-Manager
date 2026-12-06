import { describe, expect, it } from "vitest";
import { z } from "zod";
import { decodeCursor, encodeCursor, filtersFingerprint } from "./cursor.js";
import { ApiError } from "./problem.js";

const key = z.object({ block: z.string().regex(/^\d+$/).transform(BigInt), logIndex: z.number().int() });

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) return error.code;
    throw error;
  }
  return undefined;
}

describe("cursor", () => {
  const fingerprint = filtersFingerprint({ kind: "MINT", index: "0xabc" });

  it("decodes what it encoded, with typed values", () => {
    const cursor = encodeCursor({ block: "100", logIndex: 3 }, fingerprint);
    expect(decodeCursor(cursor, fingerprint, key)).toEqual({ block: 100n, logIndex: 3 });
  });

  it("gives the same fingerprint whatever the order of the filters, and ignores undefined ones", () => {
    expect(filtersFingerprint({ index: "0xabc", kind: "MINT", from: undefined })).toBe(fingerprint);
    expect(filtersFingerprint({ kind: "REDEEM", index: "0xabc" })).not.toBe(fingerprint);
  });

  it.each([
    ["not base64url JSON", "%%%"],
    ["base64url of something that is not JSON", Buffer.from("hello").toString("base64url")],
    ["JSON without the key", Buffer.from(JSON.stringify({ f: "x" })).toString("base64url")],
    ["a key of the wrong shape", encodeCursor({ block: "abc", logIndex: 3 }, filtersFingerprint({ kind: "MINT", index: "0xabc" }))],
    ["JSON null", Buffer.from("null").toString("base64url")],
  ])("answers INVALID_CURSOR for %s", (_label, raw) => {
    expect(codeOf(() => decodeCursor(raw, fingerprint, key))).toBe("INVALID_CURSOR");
  });

  it("answers INVALID_CURSOR when the filters changed since the cursor was made", () => {
    const cursor = encodeCursor({ block: "100", logIndex: 3 }, filtersFingerprint({ kind: "REDEEM", index: "0xabc" }));
    expect(codeOf(() => decodeCursor(cursor, fingerprint, key))).toBe("INVALID_CURSOR");
  });
});
