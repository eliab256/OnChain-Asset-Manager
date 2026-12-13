// Database helpers of the API's integration tests: one client per file and an empty oam_test before each test.
import type { PrismaClient } from "@oam/db";
import { useTestDatabase as sharedUseTestDatabase } from "@oam/test-utils/hooks";
import { testDatabaseUrl } from "./env.js";

export { resetDatabase } from "@oam/test-utils";

export function useTestDatabase(): () => PrismaClient {
  return sharedUseTestDatabase(testDatabaseUrl);
}
