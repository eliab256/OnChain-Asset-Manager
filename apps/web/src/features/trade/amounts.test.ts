import { describe, expect, it } from "vitest";
import { parseAmount, toDisplayNumber, toInputString } from "./amounts";

describe("parseAmount", () => {
  it("reads dot and comma decimals in base units", () => {
    expect(parseAmount("1234.5", 6)).toBe(1_234_500_000n);
    expect(parseAmount("1234,5", 6)).toBe(1_234_500_000n);
    expect(parseAmount(".5", 6)).toBe(500_000n);
    expect(parseAmount("2.", 6)).toBe(2_000_000n);
    expect(parseAmount(" 10 ", 18)).toBe(10n ** 19n);
  });

  it("refuses more decimals than the token has", () => {
    expect(parseAmount("0.1234567", 6)).toBeNull();
    expect(parseAmount("0.123456", 6)).toBe(123_456n);
  });

  it("refuses zero, signs, exponents, text and empty input", () => {
    for (const input of ["0", "0.0", "-1", "+1", "1e3", "abc", "", ".", "1.2.3", "1 000"]) {
      expect(parseAmount(input, 6), input).toBeNull();
    }
  });
});

describe("display helpers", () => {
  it("round-trips the input string", () => {
    expect(toInputString(1_234_500_000n, 6)).toBe("1234.5");
    expect(parseAmount(toInputString(123n, 18), 18)).toBe(123n);
  });

  it("gives a number for display", () => {
    expect(toDisplayNumber(2_500_000n, 6)).toBe(2.5);
  });
});
