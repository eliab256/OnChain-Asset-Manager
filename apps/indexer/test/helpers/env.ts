// Test database URL for the integration tests (indexer.md §3, "Test d'integrazione").
// The guard itself (name ending in "_test", not DATABASE_URL) is assertTestDatabaseUrl of @oam/node-utils,
// shared with the API harness.
import { fileURLToPath } from "node:url";
import { assertTestDatabaseUrl } from "@oam/node-utils";
import { config as loadDotenv } from "dotenv";

/** Loads apps/indexer/.env (without overriding variables already set) and returns the checked test URL. */
export function testDatabaseUrl(): string {
  loadDotenv({ path: fileURLToPath(new URL("../../.env", import.meta.url)), quiet: true });
  return assertTestDatabaseUrl(process.env["TEST_DATABASE_URL"], process.env["DATABASE_URL"], "apps/indexer/.env");
}
