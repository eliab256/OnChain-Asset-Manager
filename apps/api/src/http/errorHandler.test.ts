// Which errors mean "the database cannot be reached" (DB_UNAVAILABLE, 503) and which stay INTERNAL_ERROR. The shapes
// are the ones Prisma 7 with @prisma/adapter-pg throws (seen on a closed port: test/health.integration.test.ts).
import { describe, expect, it } from "vitest";
import { databaseUnavailableReason } from "./errorHandler.js";

const adapterError = (kind: string) => ({ name: "DriverAdapterError", cause: { kind } });

describe("databaseUnavailableReason", () => {
  it("finds the adapter's kind under a raw query's P2010, and prefers it to the code", () => {
    expect(databaseUnavailableReason({ code: "P2010", meta: { driverAdapterError: adapterError("DatabaseNotReachable") } })).toBe("DatabaseNotReachable");
  });

  it("recognizes a model query's P1001 and the other connection codes", () => {
    for (const code of ["P1001", "P1002", "P1017", "P2024"]) expect(databaseUnavailableReason({ code })).toBe(code);
  });

  it.each([["ConnectionClosed"], ["SocketTimeout"], ["TooManyConnections"]])("recognizes the kind %s", (kind) => {
    expect(databaseUnavailableReason({ code: "P2010", meta: { driverAdapterError: adapterError(kind) } })).toBe(kind);
  });

  it("sees through an Error that wraps it as its cause", () => {
    expect(databaseUnavailableReason(new Error("service failed", { cause: { code: "P1001" } }))).toBe("P1001");
  });

  it("leaves configuration faults and ordinary errors to INTERNAL_ERROR", () => {
    expect(databaseUnavailableReason({ code: "P2010", meta: { driverAdapterError: adapterError("AuthenticationFailed") } })).toBeUndefined();
    expect(databaseUnavailableReason({ code: "P2002" })).toBeUndefined();
    expect(databaseUnavailableReason(new Error("boom"))).toBeUndefined();
    expect(databaseUnavailableReason(null)).toBeUndefined();
  });
});
