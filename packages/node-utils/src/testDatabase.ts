// Guard on the database URL of the integration tests. The tests truncate every table, so the URL is accepted only
// when it names a database ending in "_test" and is not the DATABASE_URL the service writes to. Shared by the
// test harness of every service (indexer, API): one rule, so that no package can empty the development database.

export const TEST_DATABASE_SUFFIX = "_test";

/** Thrown when TEST_DATABASE_URL is missing or could point at a database that is not a test one. */
export class TestDatabaseUrlError extends Error {
  /**
   * @param message What is wrong.
   * @param envFile The .env file where TEST_DATABASE_URL belongs, named in the hint (e.g. "apps/api/.env").
   */
  constructor(message: string, envFile: string) {
    super(`${message}. Set TEST_DATABASE_URL in ${envFile} (see .env.example).`);
    this.name = "TestDatabaseUrlError";
  }
}

/**
 * Checks that a URL is safe to truncate: postgres protocol, a database name ending in "_test",
 * and a different database from `databaseUrl`.
 * @param raw The candidate TEST_DATABASE_URL.
 * @param databaseUrl The DATABASE_URL of the service, if set.
 * @param envFile The .env file named in the error hint.
 * @returns The URL, unchanged.
 */
export function assertTestDatabaseUrl(raw: string | undefined, databaseUrl?: string, envFile = "the package's .env"): string {
  const fail = (message: string): never => {
    throw new TestDatabaseUrlError(message, envFile);
  };
  if (raw === undefined || raw.trim() === "") return fail("TEST_DATABASE_URL is not set");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail("TEST_DATABASE_URL is not a valid URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    return fail("TEST_DATABASE_URL must use the postgres:// or postgresql:// protocol");
  }
  const name = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!name.endsWith(TEST_DATABASE_SUFFIX)) {
    return fail(`TEST_DATABASE_URL names the database "${name}", which does not end in "${TEST_DATABASE_SUFFIX}"`);
  }
  if (databaseUrl !== undefined && sameDatabase(url, databaseUrl)) {
    return fail("TEST_DATABASE_URL points at the same database as DATABASE_URL");
  }
  return raw;
}

function sameDatabase(a: URL, rawB: string): boolean {
  let b: URL;
  try {
    b = new URL(rawB);
  } catch {
    return false;
  }
  return a.hostname === b.hostname && (a.port || "5432") === (b.port || "5432") && a.pathname === b.pathname;
}
