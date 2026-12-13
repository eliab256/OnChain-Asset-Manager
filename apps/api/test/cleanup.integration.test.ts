// The cleanup job (roadmap step 14): what has expired goes, the rest stays.
import { describe, expect, it } from "vitest";
import { cleanupExpired, RATE_LIMIT_RETENTION_MS } from "../src/services/cleanup.js";
import { useTestDatabase } from "./helpers/db.js";

const NOW = new Date(Date.UTC(2026, 11, 6, 12));
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const later = (ms: number) => new Date(NOW.getTime() + ms);

describe("cleanupExpired", () => {
  const db = useTestDatabase();

  it("deletes expired nonces, expired sessions and old rate-limit windows, and keeps the others", async () => {
    await db().siweNonce.createMany({ data: [{ nonce: "old", expiresAt: ago(1) }, { nonce: "fresh", expiresAt: later(60_000) }] });
    const session = (tokenHash: string, expiresAt: Date, revokedAt: Date | null) => ({ tokenHash: tokenHash.padEnd(64, "0"), address: "0x0000000000000000000000000000000000000001", chainId: 31337, expiresAt, revokedAt });
    await db().session.createMany({ data: [session("a", ago(1), null), session("b", later(60_000), null), session("c", later(60_000), ago(5))] });
    await db().rateLimitCounter.createMany({
      data: [
        { key: "global", windowStart: ago(RATE_LIMIT_RETENTION_MS + 60_000), count: 1 },
        { key: "global", windowStart: ago(60_000), count: 1 },
      ],
    });

    expect(await cleanupExpired(db(), NOW)).toEqual({ nonces: 1, sessions: 1, rateLimitWindows: 1 });
    expect((await db().siweNonce.findMany()).map((n) => n.nonce)).toEqual(["fresh"]);
    // The revoked but not expired session stays, as access history.
    expect((await db().session.findMany({ orderBy: { tokenHash: "asc" } })).map((s) => s.tokenHash[0])).toEqual(["b", "c"]);
    expect(await db().rateLimitCounter.count()).toBe(1);
    expect(await cleanupExpired(db(), NOW)).toEqual({ nonces: 0, sessions: 0, rateLimitWindows: 0 });
  });
});
