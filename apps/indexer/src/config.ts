// Environment of the indexer, read once at startup. Variables are documented in apps/indexer/indexer.md §2.
import { ANVIL_CHAIN_ID, isSupportedChainId, MAINNET_FORK_CHAIN_ID, supportedChainIds, type SupportedChainId } from "@oam/abi";
import { ConfigError, isSet, maskUrl, readBoolean, readPositiveInt, readUrl, readUrlList, urlSecrets } from "@oam/node-utils";

export { ConfigError };

export type Config = {
  /** HTTP RPC of the chain: every read (blocks, logs, contract calls) goes through it. */
  rpcUrl: string;
  /**
   * Backup HTTP RPCs of the same chain, tried in this order when rpcUrl fails (indexer.md §2, "RPC di riserva").
   * Empty when RPC_FALLBACK_URLS is not set.
   */
  rpcFallbackUrls: readonly string[];
  /** WebSocket RPC of the same chain, used only to be told about new blocks. Undefined = guard timer only. */
  rpcWsUrl: string | undefined;
  /** A chain with a deployments/<chainId>.json (supportedChainIds of @oam/abi). Checked against eth_chainId at startup. */
  chainId: SupportedChainId;
  /** Postgres connection string, the same database as packages/db/.env. */
  databaseUrl: string;
  /** Blocks per getLogs call during the backfill. */
  batchSize: number;
  /**
   * Guard timer in milliseconds (indexer.md §4, "Live"): with no WebSocket announcement for this long, a catch-up
   * round runs via HTTP. Without RPC_WS_URL it fires at every interval, as a plain polling.
   */
  pollIntervalMs: number;
  /** Interval in milliseconds of the metrics reporter (metrics.ts): one "metrics" log line and IndexerStatus each time. */
  metricsIntervalMs: number;
  /**
   * Whether a reorg may roll back only down to the chain's finalized block (indexer.md §6, "Limite di finalità"):
   * a common block below it stops the indexer instead. Off by default on the dev chains, where a deep evm_revert is
   * normal; on by default on any other chain.
   */
  reorgFinalityLimit: boolean;
};

export const DEFAULT_BATCH_SIZE = 2000;
export const DEFAULT_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_METRICS_INTERVAL_MS = 60_000;
/** Chains where a deep rewind is part of development (anvil, the mainnet fork): no finality limit by default. */
export const DEV_CHAIN_IDS: readonly number[] = [ANVIL_CHAIN_ID, MAINNET_FORK_CHAIN_ID];

/**
 * Reads and validates the configuration from an environment object.
 * Collects every problem before throwing, so a fresh setup is fixed in one pass.
 * @param env Usually process.env, after dotenv has loaded apps/indexer/.env.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];

  const rpcUrl = readUrl(env, "RPC_URL", ["http:", "https:"], problems);
  const rpcFallbackUrls = readUrlList(env, "RPC_FALLBACK_URLS", ["http:", "https:"], problems);
  if (rpcUrl !== undefined && rpcFallbackUrls.includes(rpcUrl)) problems.push("RPC_FALLBACK_URLS repeats RPC_URL");
  const rpcWsUrl = isSet(env.RPC_WS_URL) ? readUrl(env, "RPC_WS_URL", ["ws:", "wss:"], problems) : undefined;
  const databaseUrl = readUrl(env, "DATABASE_URL", ["postgresql:", "postgres:"], problems);

  let chainId: SupportedChainId | undefined;
  const rawChainId = readPositiveInt(env, "CHAIN_ID", undefined, problems);
  if (rawChainId !== undefined) {
    if (isSupportedChainId(rawChainId)) chainId = rawChainId;
    else problems.push(`CHAIN_ID=${rawChainId} has no deployments/${rawChainId}.json (supported: ${supportedChainIds.join(", ")})`);
  }

  const batchSize = readPositiveInt(env, "BATCH_SIZE", DEFAULT_BATCH_SIZE, problems);
  const pollIntervalMs = readPositiveInt(env, "POLL_INTERVAL_MS", DEFAULT_POLL_INTERVAL_MS, problems);
  const metricsIntervalMs = readPositiveInt(env, "METRICS_INTERVAL_MS", DEFAULT_METRICS_INTERVAL_MS, problems);
  const reorgFinalityLimit = readBoolean(env, "REORG_FINALITY_LIMIT", chainId === undefined || !DEV_CHAIN_IDS.includes(chainId), problems);

  if (
    problems.length > 0 ||
    rpcUrl === undefined ||
    databaseUrl === undefined ||
    chainId === undefined ||
    batchSize === undefined ||
    pollIntervalMs === undefined ||
    metricsIntervalMs === undefined ||
    reorgFinalityLimit === undefined
  ) {
    throw new ConfigError("indexer", problems);
  }
  return { rpcUrl, rpcFallbackUrls, rpcWsUrl, chainId, databaseUrl, batchSize, pollIntervalMs, metricsIntervalMs, reorgFinalityLimit };
}

/**
 * The configuration as it can be logged: only protocol and host of each URL, because RPC providers put
 * the API key in the path or in the query string, and the database URL carries a password.
 */
export function describeConfig(config: Config): Record<string, string | number | boolean | null> {
  return {
    rpcUrl: maskUrl(config.rpcUrl),
    rpcFallbackUrls: config.rpcFallbackUrls.length === 0 ? null : config.rpcFallbackUrls.map((url) => maskUrl(url)).join(", "),
    rpcWsUrl: config.rpcWsUrl === undefined ? null : maskUrl(config.rpcWsUrl),
    chainId: config.chainId,
    databaseUrl: maskUrl(config.databaseUrl, "database"),
    batchSize: config.batchSize,
    pollIntervalMs: config.pollIntervalMs,
    metricsIntervalMs: config.metricsIntervalMs,
    reorgFinalityLimit: config.reorgFinalityLimit,
  };
}

/** Every secret carried by the configured URLs, to register with logger.redact at startup. */
export function configSecrets(config: Config): string[] {
  return [
    ...urlSecrets(config.rpcUrl),
    ...config.rpcFallbackUrls.flatMap((url) => urlSecrets(url)),
    ...(config.rpcWsUrl === undefined ? [] : urlSecrets(config.rpcWsUrl)),
    ...urlSecrets(config.databaseUrl, "database"),
  ];
}
