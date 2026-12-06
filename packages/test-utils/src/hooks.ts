// Vitest hooks of the integration tests, in their own entry (@oam/test-utils/hooks): vitest can be imported only inside
// test files, never in a globalSetup, which imports the main entry.
import { createPrismaClient, type PrismaClient } from "@oam/db";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { resetDatabase } from "./database.js";

/**
 * Registers the usual hooks of an integration file: one client for the file, an empty database before each test
 * (before, not after: a failed test leaves its rows to inspect), disconnect at the end.
 * @param url Gives the checked test URL (testDatabaseUrl bound to the service's .env).
 * @returns A getter for the client, valid inside tests and hooks.
 */
export function useTestDatabase(url: () => string): () => PrismaClient {
  let prisma: PrismaClient | undefined;
  beforeAll(() => {
    prisma = createPrismaClient(url());
  });
  beforeEach(async () => {
    await resetDatabase(get());
  });
  afterAll(async () => {
    await prisma?.$disconnect();
  });
  function get(): PrismaClient {
    if (prisma === undefined) throw new Error("useTestDatabase: the client exists only inside tests and hooks");
    return prisma;
  }
  return get;
}
