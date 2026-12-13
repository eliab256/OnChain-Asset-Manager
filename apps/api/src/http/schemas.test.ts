import { Prisma } from "@oam/db";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { addressIn, blockNumberString, intString, isoDate, MAX_LIST_VALUES, queryList, uintString } from "./schemas.js";

describe("output scalars", () => {
  const wei = uintString("Shares, 18 decimals");

  it("writes a bigint and a Decimal as decimal strings, never in exponent notation", () => {
    expect(wei.parse(2n ** 200n)).toBe((2n ** 200n).toString());
    // Decimal.toString() gives "1e+24" here: a million tokens in wei.
    expect(wei.parse(new Prisma.Decimal("1000000000000000000000000"))).toBe("1000000000000000000000000");
    expect(wei.parse(new Prisma.Decimal(0))).toBe("0");
  });

  it("refuses a JS number for an amount, and a negative amount where only unsigned ones exist", () => {
    expect(wei.safeParse(1).success).toBe(false);
    expect(wei.safeParse(-1n).success).toBe(false);
    expect(intString("PnL, USD 18 decimals").parse(-15n)).toBe("-15");
  });

  it("writes block numbers as strings and dates as ISO 8601 in UTC", () => {
    expect(blockNumberString.parse(26_178_000n)).toBe("26178000");
    expect(isoDate.parse(new Date(Date.UTC(2026, 11, 6, 12)))).toBe("2026-12-06T12:00:00.000Z");
  });
});

describe("addressIn", () => {
  it("accepts lowercase and a valid checksum, and normalizes to lowercase", () => {
    expect(addressIn.parse("0x5fbdb2315678afecb367f032d93f642f64180aa3")).toBe("0x5fbdb2315678afecb367f032d93f642f64180aa3");
    expect(addressIn.parse("0x5FbDB2315678afecb367f032d93F642f64180aa3")).toBe("0x5fbdb2315678afecb367f032d93f642f64180aa3");
  });

  it.each([["0x5FBDB2315678afecb367f032d93F642f64180aa3"], ["0x123"], ["5fbdb2315678afecb367f032d93f642f64180aa3"], [""]])("refuses %s", (value) => {
    expect(addressIn.safeParse(value).success).toBe(false);
  });
});

describe("queryList", () => {
  const list = z.object({ asset: queryList(z.string()) });

  it("gives an array for one occurrence, for several, and undefined when absent", () => {
    expect(list.parse({ asset: "a" }).asset).toEqual(["a"]);
    expect(list.parse({ asset: ["a", "b"] }).asset).toEqual(["a", "b"]);
    expect(list.parse({}).asset).toBeUndefined();
  });

  it(`refuses more than ${MAX_LIST_VALUES} values`, () => {
    expect(list.safeParse({ asset: Array.from({ length: MAX_LIST_VALUES }, String) }).success).toBe(true);
    expect(list.safeParse({ asset: Array.from({ length: MAX_LIST_VALUES + 1 }, String) }).success).toBe(false);
  });
});
