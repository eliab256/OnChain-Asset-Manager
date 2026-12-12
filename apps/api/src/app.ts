// The Express application, built from its dependencies (api.md §3). Everything with I/O (Prisma, viem) comes from
// outside, so the tests pass their own and src/index.ts is the only place that opens connections.
import type { PrismaClient } from "@oam/db";
import express, { type Express } from "express";
import type { ChainClients } from "./chain.js";
import { cors } from "./http/cors.js";
import { errorHandler, notFound } from "./http/errorHandler.js";
import { DEFAULT_RATE_LIMITS, rateLimiter, routeLimiter, type RateLimits } from "./http/rateLimit.js";
import { buildRouters, type RouteDefinition } from "./http/route.js";
import { sessionLoader } from "./http/session.js";
import { buildOpenApiDocument } from "./openapi.js";
import { healthRouter } from "./routes/health.js";
import { apiRoutes } from "./routes/index.js";
import type { UpdatesHub } from "./updates/hub.js";
import { updatesRouter } from "./updates/route.js";

/**
 * Largest JSON body accepted. The biggest write is verifySiwe with a smart-wallet signature: an ASCII message of 4096
 * characters and a signature of 12,000 stay under it (api.md §8).
 */
export const MAX_BODY_BYTES = 16 * 1024;

export type AppDeps = {
  /** Client of the database written by the indexer. */
  prisma: PrismaClient;
  /** viem clients of the chains with an RPC_URL_<chainId>; used from step 8 of the roadmap on. */
  chains: ChainClients;
  /** The only browser origin allowed by CORS (FRONTEND_ORIGIN). */
  frontendOrigin: string;
  /** Aborted when the process starts shutting down: /readyz answers 503 from then on. */
  shutdown?: AbortSignal;
  /** Time limit of the database probe of /readyz (default DB_CHECK_TIMEOUT_MS). Tests shorten it. */
  dbCheckTimeoutMs?: number;
  /** Trusted reverse proxies in front of the API (TRUST_PROXY, default 0): only then req.ip reads X-Forwarded-For. */
  trustProxy?: number;
  /** The /v1 routes (default apiRoutes). Tests pass their own to exercise the route builder. */
  routes?: readonly RouteDefinition[];
  /** Requests per minute (RATE_LIMIT_*; default DEFAULT_RATE_LIMITS). */
  rateLimits?: RateLimits;
  /** Clock of the rate-limit windows and of the sessions (tests pass their own). */
  now?: () => Date;
  /** The SSE streams of GET /v1/{chainId}/updates (api.md §12). Without it the route answers 503. */
  updates?: UpdatesHub;
  /** Interval of the SSE heartbeat (default HEARTBEAT_MS); tests shorten it. */
  heartbeatMs?: number;
  /** Longest life of an SSE stream (default STREAM_MAX_AGE_MS); tests shorten it. */
  streamMaxAgeMs?: number;
};

/** Builds the application without listening: src/index.ts starts it, the tests call it on an ephemeral port. */
export function createApp(deps: AppDeps): Express {
  const app = express();
  // No "X-Powered-By: Express": it only tells a scanner which framework to try.
  app.disable("x-powered-by");
  // Without proxies X-Forwarded-For is ignored: anyone can send it, and the rate limit counts by req.ip.
  app.set("trust proxy", deps.trustProxy ?? 0);
  // Headers of every answer (api.md §7, "Cache" and "Headers"). no-store: the data change at every block and a
  // reorg can take them back, and a stale "ready" from /readyz would keep a dead instance in rotation. nosniff and
  // default-src 'none': an error answer quotes the client's input (the path of a 404), and nothing the API sends is
  // ever meant to be run or rendered as a page.
  app.use((_req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    });
    next();
  });
  app.use(cors(deps.frontendOrigin));
  app.use(express.json({ limit: MAX_BODY_BYTES }));
  app.use(healthRouter(deps));

  const routes = deps.routes ?? apiRoutes;
  // The OpenAPI document of these very routes, built once (it does not change while the process runs). Before the
  // routers: under /v1/:chainId "openapi.json" would be read as a chain id.
  const openApi = buildOpenApiDocument(routes);
  const now = deps.now ?? (() => new Date());
  // Every /v1 request: counted by the rate limit first (a request over the limit costs one SQL statement and nothing
  // else), then its session cookie, if any, is looked up.
  const rateLimits = deps.rateLimits ?? DEFAULT_RATE_LIMITS;
  const clock = () => now().getTime();
  app.use("/v1", rateLimiter(deps.prisma, rateLimits, clock), sessionLoader(deps.prisma, now));
  app.get("/v1/openapi.json", (_req, res) => {
    res.json(openApi);
  });
  const routers = buildRouters(routes, { prisma: deps.prisma, chains: deps.chains, frontendOrigin: deps.frontendOrigin, now, limitRoute: routeLimiter(deps.prisma, rateLimits, clock) });
  app.use("/v1", routers.global);
  // Before the chain's JSON routes: /updates is a stream, not a route of the builder (api.md §12).
  app.use("/v1/:chainId", updatesRouter(deps.updates, deps.heartbeatMs, deps.streamMaxAgeMs));
  app.use("/v1/:chainId", routers.chain);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
