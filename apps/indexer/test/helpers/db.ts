// Database helpers of the indexer's integration tests: the shared harness of @oam/test-utils bound to apps/indexer/.env.
import { createPrismaClient, type PrismaClient } from "@oam/db";
import { useTestDatabase as sharedUseTestDatabase } from "@oam/test-utils/hooks";
import { testDatabaseUrl } from "./env.js";

export { resetDatabase } from "@oam/test-utils";

/** Creates a Prisma client on TEST_DATABASE_URL (checked: the name must end in "_test"). */
export function createTestPrisma(): PrismaClient {
  return createPrismaClient(testDatabaseUrl());
}

/** One client per file, an empty database before each test, disconnect at the end (see @oam/test-utils). */
export function useTestDatabase(): () => PrismaClient {
  return sharedUseTestDatabase(testDatabaseUrl);
}
