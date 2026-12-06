// Readiness of the database. Services receive the Prisma client and already validated parameters, never Express types.
import type { PrismaClient } from "@oam/db";

/** Time limit of the database probe: a load balancer probe must get an answer even when Postgres hangs. */
export const DB_CHECK_TIMEOUT_MS = 2_000;

export type DatabaseCheck = { status: "ok" } | { status: "unreachable"; error: unknown } | { status: "timeout" };

/**
 * Runs `SELECT 1` with a time limit. Never throws: a failure is a result, logged by the route.
 * @param prisma The client of the API.
 * @param timeoutMs After this, the check answers `timeout` (the query itself is left to finish or fail on its own).
 */
export async function checkDatabase(prisma: PrismaClient, timeoutMs: number = DB_CHECK_TIMEOUT_MS): Promise<DatabaseCheck> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<DatabaseCheck>((resolve) => {
    timer = setTimeout(() => resolve({ status: "timeout" }), timeoutMs);
  });
  const query = prisma.$queryRaw`SELECT 1`.then(
    (): DatabaseCheck => ({ status: "ok" }),
    (error: unknown): DatabaseCheck => ({ status: "unreachable", error }),
  );
  try {
    return await Promise.race([query, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
