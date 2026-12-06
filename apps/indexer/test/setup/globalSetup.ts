// Global setup of the integration project: runs once, before any integration file. Applies the existing migrations
// of @oam/db to TEST_DATABASE_URL (migrateTestDatabase of @oam/test-utils), creating the database if needed.
import { migrateTestDatabase } from "@oam/test-utils";
import { testDatabaseUrl } from "../helpers/env.js";

export default function setup(): void {
  migrateTestDatabase(testDatabaseUrl());
}
