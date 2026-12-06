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
};

/** Builds the application without listening: src/index.ts starts it, the tests call it on an ephemeral port. */
export function createApp(deps: AppDeps): Express {
  const app = express();
  // No "X-Powered-By: Express": it only tells a scanner which framework to try.
  app.disable("x-powered-by");
  app.use(healthRouter(deps));
  return app;
}
