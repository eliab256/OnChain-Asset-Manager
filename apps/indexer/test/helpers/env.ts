// Test database URL of the indexer's integration tests (indexer.md §3, "Test d'integrazione"): testDatabaseUrl of
// @oam/test-utils bound to apps/indexer/.env. The guard (name ending in "_test", not DATABASE_URL) is shared.
import { fileURLToPath } from "node:url";
import { testDatabaseUrl as sharedTestDatabaseUrl } from "@oam/test-utils";

export const INDEXER_ENV_FILE = fileURLToPath(new URL("../../.env", import.meta.url));

/** Loads apps/indexer/.env (without overriding variables already set) and returns the checked test URL. */
export function testDatabaseUrl(): string {
  return sharedTestDatabaseUrl(INDEXER_ENV_FILE, "apps/indexer/.env");
}
