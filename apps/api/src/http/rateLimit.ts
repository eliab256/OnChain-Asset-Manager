// Rate limit of /v1 (api.md §8): fixed one-minute windows counted in Postgres (RateLimitCounter), so every API instance
// shares them. Every request increments, in one SQL statement, the global counter, the counter of its client and, for
// IPv6, the counter of its /48; GET /v1/siwe/nonce and POST /v1/siwe/verify also a counter of their own per client.
// The writes that take the indexer's cost lock have one more counter, per client and per session wallet, counted by the
// route builder once the session is known (routeLimiter). Every per-route counter also has one for the client's IPv6
// /48, at NETWORK_ROUTE_FACTOR times its limit. Past a limit the answer is 429 RATE_LIMITED with Retry-After. A rejected request still counts: an abusive client does
// not get its quota back by insisting.
import { Prisma, type PrismaClient } from "@oam/db";
import type { RequestHandler, Response } from "express";
import { clientKey, networkKey } from "./clientKey.js";
import { ApiError } from "./problem.js";

export type RateLimits = {
  /**
   * Requests per minute to /v1 from everyone together. Near the measured capacity, not the expected traffic: it stops
   * the API only when the database is really under pressure, so a few clients cannot lock everyone out with it.
   */
  global: number;
  /** Requests per minute to /v1 from one client (IPv4, or IPv6 /64). */
  client: number;
  /** Requests per minute to /v1 from one IPv6 /48: one customer with many /64s is still one customer. */
  network: number;
  /** GET /v1/siwe/nonce per minute from one client: each writes a row. */
  nonce: number;
  /** POST /v1/siwe/verify per minute from one client: each costs an eth_call to the RPC. */
  verify: number;
  /**
   * Writes that recompute personal costs (linkWallets, unlinkWallet, declareTransferCost) per minute, from one client and
   * from one session wallet: each holds the cost lock that the indexer takes at every block (MEDIA-1 of the 2026-12-12
   * review).
   */
  costWrite: number;
  /** submitMultisigSignature per minute from one client: each that passes the checks of the DB costs two RPC reads. */
  multisigSignature: number;
};

/** Counters that a route opts into (RouteDefinition.rateLimit), beyond the ones of every /v1 request. */
export type RouteLimit = "costWrite" | "multisigSignature";

/**
 * Limit of a per-route counter for an IPv6 /48, as a multiple of the per-client one: the ratio of the defaults of
 * RATE_LIMIT_NETWORK and RATE_LIMIT_CLIENT. Without it a /48 changes /64 at every request and every per-route limit
 * rises to the generic network one (MEDIA-1 of the fourth review, 2026-12-12). Also used for the SSE streams.
 */
export const NETWORK_ROUTE_FACTOR = 5;

export const DEFAULT_RATE_LIMITS: RateLimits = { global: 30_000, client: 300, network: 1500, nonce: 10, verify: 10, costWrite: 20, multisigSignature: 10 };
const WINDOW_MS = 60_000;

/**
 * The per-route counters: method and path under the /v1 mount. The comparison is exact, and it holds because the
 * routers of route.ts are case-sensitive and strict: /siwe/Nonce or /siwe/nonce/ reach no route (404).
 */
const ROUTE_COUNTERS: { method: string; path: string; name: "nonce" | "verify" }[] = [
  { method: "GET", path: "/siwe/nonce", name: "nonce" },
  { method: "POST", path: "/siwe/verify", name: "verify" },
];

const SCOPES: Record<string, string> = {
  global: "the API",
  client: "this client",
  net48: "this network",
  nonce: "the SIWE nonce",
  verify: "the SIWE verification",
  costWrite: "the writes that recompute personal costs",
  multisigSignature: "the MultiSig signatures",
};

/**
 * Increments `counters` in one SQL statement (each value a bound parameter) and throws 429 RATE_LIMITED, with
 * Retry-After set on `res`, when one of them is past its limit.
 */
async function count(prisma: PrismaClient, res: Response, counters: [key: string, limit: number][], time: number): Promise<void> {
  const windowStart = new Date(Math.floor(time / WINDOW_MS) * WINDOW_MS);
  const values = Prisma.join(counters.map(([key]) => Prisma.sql`(${key}, ${windowStart}, 1)`));
  const rows = await prisma.$queryRaw<{ key: string; count: number }[]>`
    INSERT INTO "RateLimitCounter" ("key", "windowStart", "count") VALUES ${values}
    ON CONFLICT ("key", "windowStart") DO UPDATE SET "count" = "RateLimitCounter"."count" + 1
    RETURNING "key", "count"`;
  const over = counters.find(([key, limit]) => (rows.find((row) => row.key === key)?.count ?? 0) > limit);
  if (over === undefined) return;
  res.set("Retry-After", String(Math.ceil((windowStart.getTime() + WINDOW_MS - time) / 1000)));
  throw new ApiError("RATE_LIMITED", `Too many requests to ${SCOPES[over[0].split(":")[0] ?? ""] ?? "the API"}: retry after the time in Retry-After`);
}

/**
 * The middleware, mounted on /v1 before the routes.
 * @param now Clock of the windows (tests pass their own).
 */
export function rateLimiter(prisma: PrismaClient, limits: RateLimits, now: () => number = Date.now): RequestHandler {
  return async (req, res, next) => {
    const client = clientKey(req.ip);
    const network = networkKey(req.ip);
    const counters: [key: string, limit: number][] = [
      ["global", limits.global],
      [`client:${client}`, limits.client],
    ];
    if (network !== undefined) counters.push([`net48:${network}`, limits.network]);
    for (const route of ROUTE_COUNTERS) {
      if (req.method !== route.method || req.path !== route.path) continue;
      counters.push([`${route.name}:${client}`, limits[route.name]]);
      if (network !== undefined) counters.push([`${route.name}:net48:${network}`, limits[route.name] * NETWORK_ROUTE_FACTOR]);
    }
    await count(prisma, res, counters, now());
    next();
  };
}

/** Counts a route's own limit (RouteDefinition.rateLimit), once the route is matched and its session known. */
export type RouteLimiter = (req: { ip?: string | undefined }, res: Response, limit: RouteLimit, sessionAddress: string | undefined) => Promise<void>;

/**
 * The counters of the routes that opt into one: per client and, with a session, per session wallet. A client that
 * spreads its writes over many IPs is still one wallet, and a wallet's quota cannot be spent by someone without its
 * session. Called by the route builder after the Origin and session checks, before the handler.
 * @param now Clock of the windows (tests pass their own).
 */
export function routeLimiter(prisma: PrismaClient, limits: RateLimits, now: () => number = Date.now): RouteLimiter {
  return async (req, res, limit, sessionAddress) => {
    const counters: [key: string, limit: number][] = [[`${limit}:${clientKey(req.ip)}`, limits[limit]]];
    const network = networkKey(req.ip);
    if (network !== undefined) counters.push([`${limit}:net48:${network}`, limits[limit] * NETWORK_ROUTE_FACTOR]);
    if (sessionAddress !== undefined) counters.push([`${limit}:wallet:${sessionAddress}`, limits[limit]]);
    await count(prisma, res, counters, now());
  };
}
