// Rate limit of /v1 (api.md §8): fixed one-minute windows counted in Postgres (RateLimitCounter), so every API instance
// shares them. Every request increments, in one SQL statement, the global counter, the counter of its client and, for
// IPv6, the counter of its /48; GET /v1/siwe/nonce and POST /v1/siwe/verify also a counter of their own per client.
// Past a limit the answer is 429 RATE_LIMITED with Retry-After. A rejected request still counts: an abusive client does
// not get its quota back by insisting.
import { Prisma, type PrismaClient } from "@oam/db";
import type { RequestHandler } from "express";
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
};

export const DEFAULT_RATE_LIMITS: RateLimits = { global: 30_000, client: 300, network: 1500, nonce: 10, verify: 10 };
const WINDOW_MS = 60_000;

/**
 * The per-route counters: method and path under the /v1 mount. The comparison is exact, and it holds because the
 * routers of route.ts are case-sensitive and strict: /siwe/Nonce or /siwe/nonce/ reach no route (404).
 */
const ROUTE_COUNTERS: { method: string; path: string; name: "nonce" | "verify" }[] = [
  { method: "GET", path: "/siwe/nonce", name: "nonce" },
  { method: "POST", path: "/siwe/verify", name: "verify" },
];

const SCOPES: Record<string, string> = { global: "the API", client: "this client", net48: "this network", nonce: "the SIWE nonce", verify: "the SIWE verification" };

/**
 * The middleware, mounted on /v1 before the routes.
 * @param now Clock of the windows (tests pass their own).
 */
export function rateLimiter(prisma: PrismaClient, limits: RateLimits, now: () => number = Date.now): RequestHandler {
  return async (req, res, next) => {
    const time = now();
    const windowStart = new Date(Math.floor(time / WINDOW_MS) * WINDOW_MS);
    const client = clientKey(req.ip);
    const network = networkKey(req.ip);
    const counters: [key: string, limit: number][] = [
      ["global", limits.global],
      [`client:${client}`, limits.client],
    ];
    if (network !== undefined) counters.push([`net48:${network}`, limits.network]);
    for (const route of ROUTE_COUNTERS) {
      if (req.method === route.method && req.path === route.path) counters.push([`${route.name}:${client}`, limits[route.name]]);
    }

    // One round trip for every counter; each value is a bound parameter.
    const values = Prisma.join(counters.map(([key]) => Prisma.sql`(${key}, ${windowStart}, 1)`));
    const rows = await prisma.$queryRaw<{ key: string; count: number }[]>`
      INSERT INTO "RateLimitCounter" ("key", "windowStart", "count") VALUES ${values}
      ON CONFLICT ("key", "windowStart") DO UPDATE SET "count" = "RateLimitCounter"."count" + 1
      RETURNING "key", "count"`;
    const over = counters.find(([key, limit]) => (rows.find((row) => row.key === key)?.count ?? 0) > limit);
    if (over === undefined) return next();
    res.set("Retry-After", String(Math.ceil((windowStart.getTime() + WINDOW_MS - time) / 1000)));
    next(new ApiError("RATE_LIMITED", `Too many requests to ${SCOPES[over[0].split(":")[0] ?? ""] ?? "the API"}: retry after the time in Retry-After`));
  };
}
