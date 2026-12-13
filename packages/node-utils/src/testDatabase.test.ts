import { describe, expect, it } from "vitest";
import { assertTestDatabaseUrl, TestDatabaseUrlError } from "./testDatabase.js";

describe("assertTestDatabaseUrl", () => {
  const dev = "postgresql://oam:oam@localhost:5434/oam";

  it("accepts a postgres database whose name ends in _test", () => {
    const url = "postgresql://oam:oam@localhost:5434/oam_test";
    expect(assertTestDatabaseUrl(url, dev)).toBe(url);
    expect(assertTestDatabaseUrl("postgres://u:p@db:5432/x_test?schema=public")).toBe("postgres://u:p@db:5432/x_test?schema=public");
  });

  it.each([
    ["missing", undefined],
    ["empty", "  "],
    ["not a URL", "oam_test"],
    ["wrong protocol", "mysql://oam:oam@localhost:5434/oam_test"],
    ["the development database", dev],
    ["a name that only contains _test", "postgresql://oam:oam@localhost:5434/oam_test_copy"],
    ["no database name", "postgresql://oam:oam@localhost:5434"],
  ])("rejects %s", (_label, url) => {
    expect(() => assertTestDatabaseUrl(url, dev)).toThrow(TestDatabaseUrlError);
  });

  it("rejects the same database as DATABASE_URL, even when its name ends in _test", () => {
    const url = "postgresql://oam:oam@localhost:5434/oam_test";
    expect(() => assertTestDatabaseUrl(url, "postgresql://other:pw@localhost:5434/oam_test")).toThrow(/same database/);
  });

  it("names the .env file of the caller in the hint", () => {
    expect(() => assertTestDatabaseUrl(undefined, dev, "apps/api/.env")).toThrow("Set TEST_DATABASE_URL in apps/api/.env");
  });
});
