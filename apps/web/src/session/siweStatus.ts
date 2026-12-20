import type { AuthenticationStatus } from "@rainbow-me/rainbowkit";
import { ApiError } from "../api/errors";

/**
 * An answer worth waiting for: the API is busy (429 RATE_LIMITED, 503) and will answer later. Not an unreachable API,
 * which turns authentication off instead (src/session/siwe.tsx).
 */
export function isBusy(error: unknown): boolean {
  return error instanceof ApiError && error.transient && error.code !== "API_UNREACHABLE";
}

/** Retry policy of the session reads: only a busy API, up to ten times (minutes, at the pace Retry-After asks). */
export function retryWhileBusy(failures: number, error: unknown): boolean {
  return failures < 10 && isBusy(error);
}

/**
 * RainbowKit's authentication status from the API session and the linked-wallet group. A busy API is "loading", never
 * "unauthenticated": a 429 on /v1/session would otherwise show a signed-in owner as signed out (the admin page becomes
 * a 404) and make RainbowKit ask for a new signature.
 */
export function authenticationStatus(p: {
  session: { isPending: boolean; error: unknown; data: { address: string } | null | undefined };
  /** `group`: the linked wallets, or only the session's wallet while the list isn't loaded (`loaded` false). */
  linked: { isPending: boolean; error: unknown; loaded: boolean; group: readonly string[] };
  connected: string | undefined;
}): AuthenticationStatus {
  const { session, linked } = p;
  if (session.isPending) return "loading";
  if (session.data === undefined && isBusy(session.error)) return "loading";
  const sessionData = session.data ?? null;
  if (sessionData === null) return "unauthenticated";
  if (linked.isPending) return "loading";
  const inGroup = p.connected !== undefined && linked.group.includes(p.connected);
  // Without the list, only the session's own wallet is known: another wallet of the group waits for the API.
  if (!inGroup && !linked.loaded && isBusy(linked.error)) return "loading";
  return inGroup ? "authenticated" : "unauthenticated";
}
