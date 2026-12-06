// Periodic cleanup of the API's own rows (roadmap step 14, brought forward by BASSA-2 of the 2026-12-06 review):
// expired SIWE nonces, expired sessions and the past windows of the rate limit. With several instances it runs on each
// of them: a repeated DELETE … WHERE … < now() does no harm, it only finds nothing to delete.
import type { PrismaClient } from "@oam/db";

/** Rate-limit windows kept after they end: an hour, enough to look at a recent abuse in the table. */
export const RATE_LIMIT_RETENTION_MS = 60 * 60 * 1000;

export type CleanupResult = { nonces: number; sessions: number; rateLimitWindows: number };

/**
 * Deletes what has expired at `now`. A revoked session that has not expired stays, as access history (db.md).
 * @returns How many rows of each table went.
 */
export async function cleanupExpired(prisma: PrismaClient, now: Date): Promise<CleanupResult> {
  const [nonces, sessions, rateLimitWindows] = await Promise.all([
    prisma.siweNonce.deleteMany({ where: { expiresAt: { lte: now } } }),
    prisma.session.deleteMany({ where: { expiresAt: { lte: now } } }),
    prisma.rateLimitCounter.deleteMany({ where: { windowStart: { lt: new Date(now.getTime() - RATE_LIMIT_RETENTION_MS) } } }),
  ]);
  return { nonces: nonces.count, sessions: sessions.count, rateLimitWindows: rateLimitWindows.count };
}
