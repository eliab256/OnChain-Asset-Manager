// Environment of the API, read once at startup. Variables are documented in apps/api/api.md §2.
import { ANVIL_CHAIN_ID, isSupportedChainId, MAINNET_FORK_CHAIN_ID, supportedChainIds, type SupportedChainId } from "@oam/abi";
import { isIP } from "node:net";
import { DEFAULT_RATE_LIMITS, type RateLimits } from "./http/rateLimit.js";
import { DEFAULT_STREAM_LIMITS, type StreamLimits } from "./updates/hub.js";
import { ConfigError, checkUrl, isSet, maskUrl, readPositiveInt, readUrl, urlSecrets } from "@oam/node-utils";

export { ConfigError };

export type Config = {
  /** Port of the HTTP server. */
  port: number;
  /**
   * Interface the server listens on. Default 127.0.0.1: only this machine (the Vite proxy, the load balancer of phase
   * 10 with network_mode: host) reaches the API, so the probes stay internal and TRUST_PROXY cannot be bypassed by
   * connecting to an instance directly. 0.0.0.0 only when something in front of it (a container network) needs it.
   */
  host: string;
  /** Interval of the cleanup of expired nonces, sessions and rate-limit windows, in milliseconds (default 5 minutes). */
  cleanupIntervalMs: number;
  /** Requests per minute of the rate limit (api.md §8): RATE_LIMIT_GLOBAL, _CLIENT, _NETWORK, _NONCE, _VERIFY, _COST_WRITE and _MULTISIG_SIGNATURE. */
  rateLimits: RateLimits;
  /** Postgres connection string: the database the indexer writes. */
  databaseUrl: string;
  /** The only browser origin allowed to call the API (CORS from step 2 of the roadmap, Origin check of the writes). */
  frontendOrigin: string;
  /**
   * HTTP RPC of each chain, from RPC_URL_<chainId>, in ascending chain id. A supported chain without an entry still
   * gets every answer read from the DB; only the endpoints that must check something on chain answer 503 for it.
   */
  rpcUrls: ReadonlyMap<SupportedChainId, string>;
  /**
   * Number of reverse proxies in front of the API whose X-Forwarded-For is trusted (Express "trust proxy").
   * 0 = none: the client IP is the address of the TCP connection, and a forged header changes nothing.
   */
  trustProxy: number;
  /** Open SSE streams per instance (api.md §12): SSE_MAX_PER_CLIENT and SSE_MAX_CONNECTIONS. */
  streamLimits: StreamLimits;
};

export const DEFAULT_PORT = 3001;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
/** Default of FRONTEND_ORIGIN, only while every supported chain is a dev chain (see loadConfig). */
export const DEFAULT_FRONTEND_ORIGIN = "http://localhost:5173";
/** Chains of local development: anvil and the mainnet fork. */
export const DEV_CHAIN_IDS: readonly number[] = [ANVIL_CHAIN_ID, MAINNET_FORK_CHAIN_ID];
/** Highest TCP port. */
const MAX_PORT = 65_535;
/** RPC_URL_<chainId>: the variable name carries the chain id. */
const RPC_URL_VARIABLE = /^RPC_URL_(.*)$/;

/**
 * Reads and validates the configuration from an environment object.
 * Collects every problem before throwing, so a fresh setup is fixed in one pass.
 * @param env Usually process.env, after dotenv has loaded apps/api/.env.
 * @param chainIds The chains the API serves (default supportedChainIds). FRONTEND_ORIGIN has a default only when all
 *   of them are dev chains: a deploy that forgets it must not hand the CORS of a public API to a localhost page.
 */
export function loadConfig(env: NodeJS.ProcessEnv, chainIds: readonly number[] = supportedChainIds): Config {
  const problems: string[] = [];

  let port = readPositiveInt(env, "PORT", DEFAULT_PORT, problems);
  if (port !== undefined && port > MAX_PORT) {
    problems.push(`PORT=${port} must be at most ${MAX_PORT}`);
    port = undefined;
  }
  const host = readHost(env, "HOST", problems);
  const databaseUrl = readUrl(env, "DATABASE_URL", ["postgresql:", "postgres:"], problems);
  const devOnly = chainIds.every((chainId) => DEV_CHAIN_IDS.includes(chainId));
  const frontendOrigin = readOrigin(env, "FRONTEND_ORIGIN", devOnly ? DEFAULT_FRONTEND_ORIGIN : undefined, problems);
  const rpcUrls = readRpcUrls(env, problems);
  const trustProxy = readNonNegativeInt(env, "TRUST_PROXY", 0, problems);
  const rateGlobal = readPositiveInt(env, "RATE_LIMIT_GLOBAL", DEFAULT_RATE_LIMITS.global, problems);
  const rateClient = readPositiveInt(env, "RATE_LIMIT_CLIENT", DEFAULT_RATE_LIMITS.client, problems);
  const rateNonce = readPositiveInt(env, "RATE_LIMIT_NONCE", DEFAULT_RATE_LIMITS.nonce, problems);
  const cleanupIntervalMs = readPositiveInt(env, "CLEANUP_INTERVAL_MS", DEFAULT_CLEANUP_INTERVAL_MS, problems);
  const rateNetwork = readPositiveInt(env, "RATE_LIMIT_NETWORK", DEFAULT_RATE_LIMITS.network, problems);
  const rateVerify = readPositiveInt(env, "RATE_LIMIT_VERIFY", DEFAULT_RATE_LIMITS.verify, problems);
  const rateCostWrite = readPositiveInt(env, "RATE_LIMIT_COST_WRITE", DEFAULT_RATE_LIMITS.costWrite, problems);
  const rateMultisig = readPositiveInt(env, "RATE_LIMIT_MULTISIG_SIGNATURE", DEFAULT_RATE_LIMITS.multisigSignature, problems);
  const ssePerClient = readPositiveInt(env, "SSE_MAX_PER_CLIENT", DEFAULT_STREAM_LIMITS.perClient, problems);
  const sseTotal = readPositiveInt(env, "SSE_MAX_CONNECTIONS", DEFAULT_STREAM_LIMITS.total, problems);

  if (problems.length > 0 || port === undefined || host === undefined || databaseUrl === undefined || frontendOrigin === undefined || trustProxy === undefined || rateGlobal === undefined || rateClient === undefined || rateNonce === undefined || rateNetwork === undefined || rateVerify === undefined || rateCostWrite === undefined || rateMultisig === undefined || ssePerClient === undefined || sseTotal === undefined || cleanupIntervalMs === undefined) {
    throw new ConfigError("API", problems);
  }
  return { port, host, databaseUrl, frontendOrigin, rpcUrls, trustProxy, cleanupIntervalMs, rateLimits: { global: rateGlobal, client: rateClient, network: rateNetwork, nonce: rateNonce, verify: rateVerify, costWrite: rateCostWrite, multisigSignature: rateMultisig }, streamLimits: { perClient: ssePerClient, total: sseTotal } };
}

/** Reads the listening interface: an IPv4 or IPv6 address, or localhost. Unset or blank gives DEFAULT_HOST. */
function readHost(env: NodeJS.ProcessEnv, name: string, problems: string[]): string | undefined {
  const value = env[name];
  if (!isSet(value)) return DEFAULT_HOST;
  const host = value.trim();
  if (host !== "localhost" && isIP(host) === 0) {
    problems.push(`${name}=${host} must be an IP address (127.0.0.1, 0.0.0.0, ::1…) or localhost`);
    return undefined;
  }
  return host;
}

/** Reads an optional integer >= 0; unset or blank gives `fallback`. */
function readNonNegativeInt(env: NodeJS.ProcessEnv, name: string, fallback: number, problems: string[]): number | undefined {
  const value = env[name];
  if (!isSet(value)) return fallback;
  if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(Number(value))) {
    problems.push(`${name}=${value} must be an integer >= 0`);
    return undefined;
  }
  return Number(value);
}

/**
 * Reads an origin: http or https, host and optional port, nothing after. A trailing slash is accepted and dropped,
 * because the browser's Origin header never has one and the comparison with it is exact.
 */
function readOrigin(env: NodeJS.ProcessEnv, name: string, fallback: string | undefined, problems: string[]): string | undefined {
  const value = env[name];
  if (!isSet(value)) {
    if (fallback === undefined) problems.push(`${name} is missing (required when a supported chain is not a dev chain)`);
    return fallback;
  }
  const raw = value.trim();
  if (checkUrl(raw, name, ["http:", "https:"], problems) === undefined) return undefined;
  const url = new URL(raw);
  if (url.origin !== raw.replace(/\/$/, "")) {
    problems.push(`${name}=${raw} must be an origin only (scheme, host and port, no path, query or credentials)`);
    return undefined;
  }
  return url.origin;
}

/**
 * Reads every RPC_URL_<chainId> of the environment. The chain id must have a deployments/<chainId>.json; a blank
 * value counts as not set, as everywhere else in the configuration.
 */
function readRpcUrls(env: NodeJS.ProcessEnv, problems: string[]): ReadonlyMap<SupportedChainId, string> {
  const found: [SupportedChainId, string][] = [];
  for (const name of Object.keys(env).sort()) {
    const suffix = RPC_URL_VARIABLE.exec(name)?.[1];
    if (suffix === undefined || !isSet(env[name])) continue;
    if (!/^\d+$/.test(suffix)) {
      problems.push(`${name}: the part after RPC_URL_ must be a chain id`);
      continue;
    }
    const chainId = Number(suffix);
    if (!isSupportedChainId(chainId)) {
      problems.push(`${name} names chain ${chainId}, which has no deployments/${chainId}.json (supported: ${supportedChainIds.join(", ")})`);
      continue;
    }
    const url = readUrl(env, name, ["http:", "https:"], problems);
    if (url !== undefined) found.push([chainId, url]);
  }
  return new Map(found.sort(([a], [b]) => a - b));
}

/**
 * The configuration as it can be logged: only protocol and host of each RPC URL, because providers put the API key
 * in the path or in the query string, and only the password of the database URL is masked.
 */
export function describeConfig(config: Config): Record<string, string | number> {
  const rpcUrls = [...config.rpcUrls].map(([chainId, url]) => `${chainId}=${maskUrl(url)}`);
  return {
    port: config.port,
    host: config.host,
    databaseUrl: maskUrl(config.databaseUrl, "database"),
    frontendOrigin: config.frontendOrigin,
    rpcUrls: rpcUrls.length === 0 ? "none" : rpcUrls.join(", "),
    trustProxy: config.trustProxy,
    rateLimits: Object.entries(config.rateLimits).map(([name, limit]) => `${name} ${limit}`).join(", ") + " per minute",
    sseStreams: `${config.streamLimits.perClient} per client, ${config.streamLimits.total} in all`,
  };
}

/** Every secret carried by the configured URLs, to register with logger.redact at startup. */
export function configSecrets(config: Config): string[] {
  return [...[...config.rpcUrls.values()].flatMap((url) => urlSecrets(url)), ...urlSecrets(config.databaseUrl, "database")];
}
