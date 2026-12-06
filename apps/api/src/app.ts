// The Express application, built from its dependencies (api.md §3). Everything with I/O (Prisma, viem) comes from
// outside, so the tests pass their own and src/index.ts is the only place that opens connections.
import type { PrismaClient } from "@oam/db";
import express, { type Express } from "express";
import type { ChainClients } from "./chain.js";
import { healthRouter } from "./routes/health.js";

export type AppDeps = {
  /** Client of the database written by the indexer. */
  prisma: PrismaClient;
  /** viem clients of the chains with an RPC_URL_<chainId>; used from step 8 of the roadmap on. */
  chains: ChainClients;
  /** Aborted when the process starts shutting down: /readyz answers 503 from then on. */
  shutdown?: AbortSignal;
  /** Time limit of the database probe of /readyz (default DB_CHECK_TIMEOUT_MS). Tests shorten it. */
  dbCheckTimeoutMs?: number;
  /** Trusted reverse proxies in front of the API (TRUST_PROXY, default 0): only then req.ip reads X-Forwarded-For. */
  trustProxy?: number;
};

/** Builds the application without listening: src/index.ts starts it, the tests call it on an ephemeral port. */
export function createApp(deps: AppDeps): Express {
  const app = express();
  // No "X-Powered-By: Express": it only tells a scanner which framework to try.
  app.disable("x-powered-by");
  // Without proxies X-Forwarded-For is ignored: anyone can send it, and the rate limit counts by req.ip.
  app.set("trust proxy", deps.trustProxy ?? 0);
  // No answer is cached by a browser or a proxy (api.md §7, "Cache"): the data change at every block and a reorg
  // can take them back, and a stale "ready" from /readyz would keep a dead instance in rotation.
  app.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  app.use(healthRouter(deps));
  return app;
}
