// Readers of environment variables for the loadConfig of each service. Every reader pushes its problem into a
// shared list instead of throwing, so a service reports every problem of a fresh setup at once (ConfigError).

/** Thrown by a service's loadConfig when the environment is incomplete or malformed; lists every problem at once. */
export class ConfigError extends Error {
  /**
   * @param service Name of the service in the message ("indexer", "API").
   * @param problems One line per problem, in the order they were found.
   */
  constructor(
    readonly service: string,
    readonly problems: readonly string[],
  ) {
    super(`Invalid ${service} configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/** Whether a variable has a value: unset, empty and blank all count as not set. */
export function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}

/**
 * Reads a required URL with one of the given protocols ("http:", "postgresql:"…).
 * @returns The trimmed URL, or undefined after pushing the problem.
 */
export function readUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  protocols: readonly string[],
  problems: string[],
): string | undefined {
  const value = env[name];
  if (!isSet(value)) {
    problems.push(`${name} is missing`);
    return undefined;
  }
  return checkUrl(value.trim(), name, protocols, problems);
}

/**
 * Validates one URL; `label` names it in the problem (the variable, or the variable and the position in a list).
 * @returns The URL unchanged, or undefined after pushing the problem.
 */
export function checkUrl(value: string, label: string, protocols: readonly string[], problems: string[]): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    problems.push(`${label} is not a valid URL`);
    return undefined;
  }
  if (!protocols.includes(url.protocol)) {
    problems.push(`${label} must start with ${protocols.map((p) => `${p}//`).join(" or ")}`);
    return undefined;
  }
  return value;
}

/**
 * Reads an optional comma-separated list of URLs. Empty items (a trailing comma) are skipped; a repeated
 * URL is a problem, because the same provider twice in a fallback list only doubles the wait when it is down.
 * @returns The URLs in order; empty when the variable is not set.
 */
export function readUrlList(env: NodeJS.ProcessEnv, name: string, protocols: readonly string[], problems: string[]): string[] {
  const value = env[name];
  if (!isSet(value)) return [];
  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  const urls: string[] = [];
  items.forEach((item, position) => {
    const url = checkUrl(item, `${name}[${position}]`, protocols, problems);
    if (url === undefined) return;
    if (urls.includes(url)) problems.push(`${name}[${position}] repeats an earlier URL of the list`);
    else urls.push(url);
  });
  return urls;
}

/**
 * Reads a positive safe integer. Unset or blank gives `fallback`; with no fallback the variable is required.
 * @returns The number, or undefined after pushing the problem.
 */
export function readPositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number | undefined,
  problems: string[],
): number | undefined {
  const value = env[name];
  if (!isSet(value)) {
    if (fallback === undefined) problems.push(`${name} is missing`);
    return fallback;
  }
  if (!/^\d+$/.test(value.trim()) || Number(value) <= 0 || !Number.isSafeInteger(Number(value))) {
    problems.push(`${name}=${value} must be a positive integer`);
    return undefined;
  }
  return Number(value);
}

/** Reads an optional "true" / "false" (case and spaces ignored); unset or empty gives `fallback`. */
export function readBoolean(env: NodeJS.ProcessEnv, name: string, fallback: boolean, problems: string[]): boolean | undefined {
  const value = env[name];
  if (!isSet(value)) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  problems.push(`${name}=${value} must be true or false`);
  return undefined;
}
