// Test database URL for the integration tests (api.md §5). The guard (name ending in "_test", not DATABASE_URL) is
// assertTestDatabaseUrl of @oam/node-utils, the same as the indexer's.
import { fileURLToPath } from "node:url";
import { assertTestDatabaseUrl } from "@oam/node-utils";
import { config as loadDotenv } from "dotenv";

/** Loads apps/api/.env (without overriding variables already set) and returns the checked test URL. */
export function testDatabaseUrl(): string {
  loadDotenv({ path: fileURLToPath(new URL("../../.env", import.meta.url)), quiet: true });
  return assertTestDatabaseUrl(process.env["TEST_DATABASE_URL"], process.env["DATABASE_URL"], "apps/api/.env");
}
