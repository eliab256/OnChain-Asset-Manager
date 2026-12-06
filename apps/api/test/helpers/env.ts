// Test database URL and anvil of the API's integration tests (api.md §5): the shared harness of @oam/test-utils bound
// to apps/api/.env. The guard (name ending in "_test", not DATABASE_URL) is the same as the indexer's.
import { fileURLToPath } from "node:url";
import { testDatabaseUrl as sharedTestDatabaseUrl, testRpcUrl as sharedTestRpcUrl } from "@oam/test-utils";

export const API_ENV_FILE = fileURLToPath(new URL("../../.env", import.meta.url));

/** Loads apps/api/.env (without overriding variables already set) and returns the checked test URL. */
export function testDatabaseUrl(): string {
  return sharedTestDatabaseUrl(API_ENV_FILE, "apps/api/.env");
}

/** TEST_RPC_URL from apps/api/.env, or anvil's default port. */
export function testRpcUrl(): string {
  return sharedTestRpcUrl(API_ENV_FILE);
}
