// Entry point of the API (api.md §4): configuration, RPC checks, HTTP server until SIGINT / SIGTERM. A stop marks the
// instance as not ready, stops accepting connections, waits for the requests in progress (at most SHUTDOWN_GRACE_MS),
// then closes Prisma. Nothing lives in the process between two requests, so any instance can be stopped at any time.
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { supportedChainIds } from "@oam/abi";
import { createPrismaClient } from "@oam/db";
import { errorFields, logger } from "@oam/node-utils";
import { config as loadDotenv } from "dotenv";
import { createApp } from "./app.js";
import { checkChainClients, createChainClients } from "./chain.js";
import { configSecrets, describeConfig, loadConfig } from "./config.js";
import { cleanupExpired } from "./services/cleanup.js";
import { UpdatesHub } from "./updates/hub.js";
import { startBlockListener } from "./updates/listener.js";

/** Longest wait for the requests in progress after a stop; past it the remaining connections are closed. */
const SHUTDOWN_GRACE_MS = 10_000;
/** Exit code of a forced stop (second signal), the shell's convention for SIGINT. */
const FORCED_EXIT_CODE = 130;

/** Starts listening on `host`:`port`; rejects on EADDRINUSE and the like instead of crashing the process later. */
function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/**
 * Stops accepting connections and resolves once every open one is closed. Idle keep-alive connections are closed at
 * once by server.close; the busy ones get `graceMs` to finish their request, then are cut.
 */
function close(server: Server, graceMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      logger.warn("shutdown grace expired: closing the remaining connections", { graceMs });
      server.closeAllConnections();
    }, graceMs);
    server.close((error) => {
      clearTimeout(timer);
      if (error !== undefined) reject(error);
      else resolve();
    });
  });
}

/** Resolves when `signal` aborts. */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function main(): Promise<void> {
  loadDotenv({ path: fileURLToPath(new URL("../.env", import.meta.url)), quiet: true });
  const config = loadConfig(process.env);
  logger.redact(configSecrets(config));
  logger.info("configuration loaded", describeConfig(config));

  // The first signal asks for a clean stop; a second one, while waiting for it, exits at once.
  const stop = new AbortController();
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stop.signal.aborted) {
      logger.warn("second signal: exiting without waiting for the requests in progress", { signal });
      process.exit(FORCED_EXIT_CODE);
    }
    logger.info("stop requested: finishing the requests in progress", { signal });
    stop.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const prisma = createPrismaClient(config.databaseUrl);
  try {
    const chains = createChainClients(config.rpcUrls);
    for (const check of await checkChainClients(chains, config.rpcUrls)) {
      if (check.status === "ok") logger.info("rpc checked", { chainId: check.chainId });
      else logger.warn("rpc unreachable at startup: its on-chain endpoints answer 503 until it is back", { chainId: check.chainId, ...errorFields(check.error) });
    }
    const missing = describeMissingRpc(config.rpcUrls);
    if (missing !== undefined) logger.info("chains without RPC: their on-chain endpoints answer 503", { chainIds: missing });

    // The SSE streams and the LISTEN connection that feeds them (api.md §12).
    const updates = new UpdatesHub(prisma, config.streamLimits);
    const listener = startBlockListener(config.databaseUrl, (notice) => updates.notify(notice), (listening) => updates.setListening(listening));
    const server = createServer(
      createApp({ prisma, chains, frontendOrigin: config.frontendOrigin, shutdown: stop.signal, trustProxy: config.trustProxy, rateLimits: config.rateLimits, updates }),
    );
    await listen(server, config.port, config.host);
    logger.info("listening", { host: config.host, port: config.port });

    // Cleanup of expired rows, at start and then every cleanupIntervalMs. A failure is logged and retried next time:
    // the rows only wait a little longer.
    let cleaning: Promise<void> | undefined;
    const cleanup = (): void => {
      if (cleaning !== undefined) return;
      cleaning = cleanupExpired(prisma, new Date())
        .then((result) => {
          if (result.nonces + result.sessions + result.rateLimitWindows > 0) logger.info("cleanup", result);
        })
        .catch((error: unknown) => logger.warn("cleanup failed", errorFields(error)))
        .finally(() => {
          cleaning = undefined;
        });
    };
    cleanup();
    const cleanupTimer = setInterval(cleanup, config.cleanupIntervalMs);

    await aborted(stop.signal);
    clearInterval(cleanupTimer);
    await cleaning;
    // The streams never end on their own: closed first, so server.close waits only for the other requests.
    await listener.stop();
    updates.closeAll();
    await close(server, SHUTDOWN_GRACE_MS);
    logger.info("api stopped cleanly");
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    // A failure while closing must not hide the error that stopped the process.
    await prisma.$disconnect().catch((error: unknown) => logger.warn("prisma disconnect failed", errorFields(error)));
  }
}

/** The supported chains with no RPC_URL_<chainId>, as a comma-separated list, or undefined when every chain has one. */
function describeMissingRpc(rpcUrls: ReadonlyMap<number, string>): string | undefined {
  const missing = supportedChainIds.filter((chainId) => !rpcUrls.has(chainId));
  return missing.length === 0 ? undefined : missing.join(", ");
}

main().catch((error: unknown) => {
  logger.error("api stopped", errorFields(error));
  process.exitCode = 1;
});
