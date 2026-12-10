// Sign-In with Ethereum and sessions (api.md §7, table "Sessione e wallet collegati"; roadmap step 10). Global routes:
// a session is of a wallet, valid on every chain.
import { z } from "zod";
import { resourceRoute } from "../http/route.js";
import { newSessionToken, requireSession, SESSION_TTL_SECONDS } from "../http/session.js";
import { LogoutAllResult, SessionView, SiweNonce, SiweVerifyBody } from "../schemas/session.js";
import { createNonce, openSession, revokeAllSessions, revokeSession } from "../services/sessions.js";
import { verifySiwe } from "../services/siwe.js";

export const getSiweNonceRoute = resourceRoute({
  operationId: "getSiweNonce",
  summary: "A single-use nonce for the SIWE message, valid 10 minutes (10 per minute per client)",
  method: "get",
  path: "/siwe/nonce",
  scope: "global",
  access: "public",
  response: SiweNonce,
  handler: (_input, ctx) => createNonce(ctx.prisma, ctx.now),
});

export const verifySiweRoute = resourceRoute({
  operationId: "verifySiwe",
  summary: "Checks a signed SIWE message, consumes its nonce and opens a session (cookie __Host-oam_session, 7 days)",
  method: "post",
  path: "/siwe/verify",
  scope: "global",
  access: "public",
  checkOrigin: true,
  body: SiweVerifyBody,
  response: SessionView,
  handler: async ({ body }, ctx) => {
    const verified = await verifySiwe(ctx.prisma, ctx.chains, body.message, body.signature as `0x${string}`, ctx.frontendOrigin, ctx.now);
    const { token, tokenHash } = newSessionToken();
    const session = await openSession(
      ctx.prisma,
      { nonce: verified.nonce, address: verified.address, chainId: verified.chainId, tokenHash, userAgent: ctx.userAgent, previousTokenHash: ctx.session?.tokenHash },
      ctx.now,
      SESSION_TTL_SECONDS,
    );
    // Only after the transaction: a refused nonce must not leave a cookie behind.
    ctx.cookies.setSession(token);
    return session;
  },
});

export const getSessionRoute = resourceRoute({
  operationId: "getSession",
  summary: "The wallet of the current session and its expiry, or null without a valid session",
  method: "get",
  path: "/session",
  scope: "global",
  access: "public",
  response: SessionView.nullable(),
  // Only the public fields: ctx.session also holds the token hash, which must never leave the API whatever the schema.
  handler: (_input, ctx) => Promise.resolve(ctx.session === undefined ? null : { address: ctx.session.address, issuedAt: ctx.session.issuedAt, expiresAt: ctx.session.expiresAt }),
});

export const logoutRoute = resourceRoute({
  operationId: "logout",
  summary: "Revokes the current session and deletes its cookie",
  method: "delete",
  path: "/session",
  scope: "global",
  access: "session",
  response: z.null(),
  handler: async (_input, ctx) => {
    await revokeSession(ctx.prisma, requireSession(ctx.session).tokenHash, ctx.now);
    ctx.cookies.clearSession();
    return null;
  },
});

export const logoutAllRoute = resourceRoute({
  operationId: "logoutAll",
  summary: "Revokes every valid session of the current wallet, this one included",
  method: "delete",
  path: "/sessions",
  scope: "global",
  access: "session",
  response: LogoutAllResult,
  handler: async (_input, ctx) => {
    const revoked = await revokeAllSessions(ctx.prisma, requireSession(ctx.session).address, ctx.now);
    ctx.cookies.clearSession();
    return { revoked };
  },
});
