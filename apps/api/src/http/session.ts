// The session cookie (api.md §7 and localHelpers/apis.md, "Nota sull'autenticazione"). The cookie carries a random
// token; the DB keeps only its SHA-256 (Session.tokenHash), so a copy of the DB opens no session. The cookie is
// __Host-oam_session: the prefix forces Secure, Path=/ and no Domain, so a subdomain cannot overwrite it. Browsers treat
// http://localhost as a secure context, so the Secure cookie works in development too.
import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@oam/db";
import type { RequestHandler, Response } from "express";
import { findValidSession, touchSession } from "../services/sessions.js";

export const SESSION_COOKIE = "__Host-oam_session";
/** Fixed lifetime of a session, no sliding renewal (db.md, "Sessioni"). */
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Bytes of randomness of a session token: 256 bits. */
const TOKEN_BYTES = 32;

/** The session of a request, once the cookie matched a valid Session row. */
export type SessionInfo = { tokenHash: string; address: string; issuedAt: Date; expiresAt: Date };

/** A new random session token (base64url, 43 characters) and its hash for the DB. */
export function newSessionToken(): { token: string; tokenHash: string } {
  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  return { token, tokenHash: hashToken(token) };
}

/** SHA-256 of a token, hex without 0x: the only form the DB holds. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The value of one cookie in a Cookie header, or undefined. The first occurrence wins, as in browsers. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return undefined;
}

/** Set-Cookie of a new session. */
export function setSessionCookie(res: Response, token: string): void {
  res.append("Set-Cookie", `${SESSION_COOKIE}=${token}; Max-Age=${SESSION_TTL_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`);
}

/** Set-Cookie that deletes the session cookie in the browser (logout). */
export function clearSessionCookie(res: Response): void {
  res.append("Set-Cookie", `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`);
}

/**
 * The session of an `access: "session"` route, where the builder has already answered 401 without one: narrows the
 * type, and fails loudly if a route is ever declared public by mistake.
 */
export function requireSession(session: SessionInfo | undefined): SessionInfo {
  if (session === undefined) throw new Error('access: "session" route reached without a session');
  return session;
}

/** Token shape: base64url of 32 bytes. Anything else is not looked up in the DB. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Loads the session of the cookie into res.locals.session when it matches a Session that is not revoked and not
 * expired. A missing, malformed, unknown, revoked or expired cookie just means no session: the route decides whether
 * it needs one (401 SESSION_REQUIRED). A session cookie that opens nothing is deleted in the browser on the same
 * answer, so a logout with an expired or revoked cookie (a 401) still leaves the browser clean.
 */
export function sessionLoader(prisma: PrismaClient, now: () => Date = () => new Date()): RequestHandler {
  return async (req, res, next) => {
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (token === undefined) return next();
    const session = TOKEN_SHAPE.test(token) ? await findValidSession(prisma, hashToken(token), now()) : null;
    if (session === null) {
      clearSessionCookie(res);
      return next();
    }
    res.locals["session"] = session;
    await touchSession(prisma, session.tokenHash, now());
    next();
  };
}
