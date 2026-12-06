// Database harness of the integration tests: the checked test URL, the migrations applied once by the global setup, and
// a reset that empties every table between tests. No vitest import here: the global setup imports this file, and
// vitest cannot be imported there. The vitest hooks are in hooks.ts (@oam/test-utils/hooks). Every service's tests use the same
// oam_test database, so two integration suites must never run at the same time.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { PrismaClient } from "@oam/db";
import { assertTestDatabaseUrl } from "@oam/node-utils";
import { config as loadDotenv } from "dotenv";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Loads the service's .env (without overriding variables already set) and returns the checked TEST_DATABASE_URL:
 * a postgres database whose name ends in "_test" and that is not DATABASE_URL.
 * @param envFile Absolute path of the service's .env.
 * @param label The same path as the developer writes it ("apps/api/.env"), named in the error.
 */
export function testDatabaseUrl(envFile: string, label: string): string {
  loadDotenv({ path: envFile, quiet: true });
  return assertTestDatabaseUrl(process.env["TEST_DATABASE_URL"], process.env["DATABASE_URL"], label);
}

/**
 * Applies the existing migrations of @oam/db to the test database with `prisma migrate deploy`, which also creates the
 * database when it does not exist. For the globalSetup of an integration project: once, before any file.
 */
export function migrateTestDatabase(url: string): void {
  try {
    execFileSync("npm", ["run", "migrate:deploy", "--workspace", "@oam/db", "--silent"], {
      cwd: REPO_ROOT,
      // DATABASE_URL is what prisma.config.ts reads; dotenv there does not override it.
      env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: "1" },
      stdio: "pipe",
    });
  } catch (error) {
    const output = (name: "stdout" | "stderr"): string =>
      typeof error === "object" && error !== null && name in error ? String((error as Record<string, unknown>)[name]) : "";
    throw new Error(`prisma migrate deploy failed on the test database (is Postgres up? make db)\n${output("stdout")}${output("stderr")}`, {
      cause: error,
    });
  }
}

/** Prisma's own bookkeeping table: emptying it would make migrate deploy apply the init again. */
const KEPT_TABLES = new Set(["_prisma_migrations"]);

/**
 * Empties every table of the public schema (except the migrations table) in one statement, restarting the
 * autoincrement ids so that tests see the same ids on every run.
 */
export async function resetDatabase(prisma: PrismaClient): Promise<void> {
  const rows = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
  const tables = rows.map((row) => row.tablename).filter((name) => !KEPT_TABLES.has(name));
  if (tables.length === 0) return;
  const list = tables.map((name) => `"public"."${name.replaceAll('"', '""')}"`).join(", ");
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}
