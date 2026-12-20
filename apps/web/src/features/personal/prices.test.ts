import { describe, expect, it } from "vitest";
import { parseUsd, pricePerShare } from "./prices";

const E18 = 10n ** 18n;

describe("parseUsd", () => {
  it("reads USD with up to 18 decimals, zero included", () => {
    expect(parseUsd("12.5")).toBe(12n * E18 + E18 / 2n);
    expect(parseUsd("12,5")).toBe(12n * E18 + E18 / 2n);
    expect(parseUsd("0")).toBe(0n);
  });

  it("refuses text, signs and too many decimals", () => {
    for (const input of ["", "abc", "-1", "1e3", "0.1234567890123456789"]) expect(parseUsd(input), input).toBeNull();
  });
});

describe("pricePerShare", () => {
  it("keeps a price per share and divides a total by the shares", () => {
    expect(pricePerShare(2n * E18, "perShare", 5n * E18)).toBe(2n * E18);
    // 10 USD for 4 shares: 2.5 USD per share
    expect(pricePerShare(10n * E18, "total", 4n * E18)).toBe(2n * E18 + E18 / 2n);
    // 1 USD for 3 shares rounds down
    expect(pricePerShare(E18, "total", 3n * E18)).toBe(333_333_333_333_333_333n);
  });

  it("refuses a total over zero shares", () => {
    expect(() => pricePerShare(E18, "total", 0n)).toThrow();
  });
});
