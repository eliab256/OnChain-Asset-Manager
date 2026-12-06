// Environment of the API, read once at startup. Variables are documented in apps/api/api.md §2.
import { isSupportedChainId, supportedChainIds, type SupportedChainId } from "@oam/abi";
import { ConfigError, checkUrl, isSet, maskUrl, readPositiveInt, readUrl, urlSecrets } from "@oam/node-utils";

export { ConfigError };

export type Config = {
  /** Port of the HTTP server. */
  port: number;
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
};

export const DEFAULT_PORT = 3001;
export const DEFAULT_FRONTEND_ORIGIN = "http://localhost:5173";
/** Highest TCP port. */
const MAX_PORT = 65_535;
/** RPC_URL_<chainId>: the variable name carries the chain id. */
const RPC_URL_VARIABLE = /^RPC_URL_(.*)$/;

/**
 * Reads and validates the configuration from an environment object.
 * Collects every problem before throwing, so a fresh setup is fixed in one pass.
 * @param env Usually process.env, after dotenv has loaded apps/api/.env.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];

  let port = readPositiveInt(env, "PORT", DEFAULT_PORT, problems);
  if (port !== undefined && port > MAX_PORT) {
    problems.push(`PORT=${port} must be at most ${MAX_PORT}`);
    port = undefined;
  }
  const databaseUrl = readUrl(env, "DATABASE_URL", ["postgresql:", "postgres:"], problems);
  const frontendOrigin = readOrigin(env, "FRONTEND_ORIGIN", DEFAULT_FRONTEND_ORIGIN, problems);
  const rpcUrls = readRpcUrls(env, problems);
  const trustProxy = readNonNegativeInt(env, "TRUST_PROXY", 0, problems);

  if (problems.length > 0 || port === undefined || databaseUrl === undefined || frontendOrigin === undefined || trustProxy === undefined) {
    throw new ConfigError("API", problems);
  }
  return { port, databaseUrl, frontendOrigin, rpcUrls, trustProxy };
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
function readOrigin(env: NodeJS.ProcessEnv, name: string, fallback: string, problems: string[]): string | undefined {
  const value = env[name];
  if (!isSet(value)) return fallback;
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
    databaseUrl: maskUrl(config.databaseUrl, "database"),
    frontendOrigin: config.frontendOrigin,
    rpcUrls: rpcUrls.length === 0 ? "none" : rpcUrls.join(", "),
    trustProxy: config.trustProxy,
  };
}

/** Every secret carried by the configured URLs, to register with logger.redact at startup. */
export function configSecrets(config: Config): string[] {
  return [...[...config.rpcUrls.values()].flatMap((url) => urlSecrets(url)), ...urlSecrets(config.databaseUrl, "database")];
}
