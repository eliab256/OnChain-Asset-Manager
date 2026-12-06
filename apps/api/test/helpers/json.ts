// Checks on the JSON of the answers, shared by the tests of every route.

/**
 * Paths of every JSON number in a parsed answer, with array positions as "[]" (data.[].logIndex). api.md §7: amounts,
 * block numbers and anything in base units are strings; only small integers (chainId, logIndex, weights in 1e6) may
 * be numbers. A test compares this list with the number fields the route is allowed to have.
 */
export function numberPaths(json: unknown, path = ""): string[] {
  if (typeof json === "number") return [path];
  if (Array.isArray(json)) return [...new Set(json.flatMap((item) => numberPaths(item, `${path}.[]`)))];
  if (json !== null && typeof json === "object") {
    return Object.entries(json as Record<string, unknown>).flatMap(([key, value]) => numberPaths(value, path === "" ? key : `${path}.${key}`));
  }
  return [];
}
