// SIWE nonces and sessions (roadmap step 10, db.md "Sessioni (SIWE)"). Sessions are off-chain: their clock is the
// server's, unlike the chain rules of chainTime.ts.
import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@oam/db";
import { ApiError } from "../http/problem.js";
import type { SessionInfo } from "../http/session.js";

/** A nonce lives 10 minutes: enough to sign, short enough that a leaked one is useless soon. */
export const NONCE_TTL_MS = 10 * 60 * 1000;
/** lastSeenAt is written only when older than this, so that a read does not become a write. */
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

/** A new single-use nonce: 128 random bits as 32 hex characters (EIP-4361 asks at least 8 alphanumerics). */
export async function createNonce(prisma: PrismaClient, now: Date): Promise<{ nonce: string; expiresAt: Date }> {
  const nonce = randomBytes(16).toString("hex");
  const expiresAt = new Date(now.getTime() + NONCE_TTL_MS);
  await prisma.siweNonce.create({ data: { nonce, expiresAt, createdAt: now } });
  return { nonce, expiresAt };
}

/**
 * Consumes the nonce and opens the session in one DB transaction (db.md): the DELETE of the nonce is what makes it
 * single-use, so two verifySiwe in parallel with the same message open one session. A session already on the request
 * is revoked in the same transaction, before the new one is opened.
 */
export async function openSession(
  prisma: PrismaClient,
  input: { nonce: string; address: string; chainId: number; tokenHash: string; userAgent: string | undefined; previousTokenHash: string | undefined },
  now: Date,
  ttlSeconds: number,
): Promise<SessionInfo> {
  return prisma.$transaction(async (tx) => {
    const consumed = await tx.siweNonce.deleteMany({ where: { nonce: input.nonce, expiresAt: { gt: now } } });
    if (consumed.count === 0) throw new ApiError("NONCE_USED", "The nonce was already used, has expired or was never issued: ask a new one");
    if (input.previousTokenHash !== undefined) {
      await tx.session.updateMany({ where: { tokenHash: input.previousTokenHash, revokedAt: null }, data: { revokedAt: now } });
    }
    const session = await tx.session.create({
      data: {
        tokenHash: input.tokenHash,
        address: input.address.toLowerCase(),
        chainId: input.chainId,
        issuedAt: now,
        expiresAt: new Date(now.getTime() + ttlSeconds * 1000),
        lastSeenAt: now,
        userAgent: input.userAgent?.slice(0, 256) ?? null,
      },
    });
    return { tokenHash: session.tokenHash, address: session.address, issuedAt: session.issuedAt, expiresAt: session.expiresAt };
  });
}

/** The session of a token hash if it is not revoked and not expired. */
export async function findValidSession(prisma: PrismaClient, tokenHash: string, now: Date): Promise<SessionInfo | null> {
  return prisma.session.findFirst({
    where: { tokenHash, revokedAt: null, expiresAt: { gt: now } },
    select: { tokenHash: true, address: true, issuedAt: true, expiresAt: true },
  });
}

/** Writes lastSeenAt only when the stored value is older than TOUCH_INTERVAL_MS. */
export async function touchSession(prisma: PrismaClient, tokenHash: string, now: Date): Promise<void> {
  await prisma.session.updateMany({ where: { tokenHash, lastSeenAt: { lt: new Date(now.getTime() - TOUCH_INTERVAL_MS) } }, data: { lastSeenAt: now } });
}

/** Revokes one session (logout). */
export async function revokeSession(prisma: PrismaClient, tokenHash: string, now: Date): Promise<void> {
  await prisma.session.updateMany({ where: { tokenHash, revokedAt: null }, data: { revokedAt: now } });
}

/** Revokes every session of the address still valid, this one included (logoutAll). */
export async function revokeAllSessions(prisma: PrismaClient, address: string, now: Date): Promise<number> {
  const { count } = await prisma.session.updateMany({ where: { address, revokedAt: null, expiresAt: { gt: now } }, data: { revokedAt: now } });
  return count;
}
