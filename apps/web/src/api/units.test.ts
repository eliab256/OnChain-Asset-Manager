import { describe, expect, it } from "vitest";
import { sharesToNumber, toBigInt, usdToNumber, usdcToNumber, weightToFraction } from "./units";

describe("units", () => {
  it("keeps big integers exact as bigint", () => {
    expect(toBigInt("123456789012345678901234567890")).toBe(123456789012345678901234567890n);
  });

  it("rejects anything that isn't an integer string", () => {
    expect(() => toBigInt("1.5")).toThrow();
    expect(() => toBigInt("")).toThrow();
    expect(() => toBigInt("0x10")).toThrow();
  });

  it("converts each unit of the API", () => {
    expect(usdToNumber("1500000000000000000000")).toBe(1500);
    expect(usdcToNumber("2500000")).toBe(2.5);
    expect(sharesToNumber("1000000000000000000")).toBe(1);
    expect(weightToFraction("600000")).toBe(0.6);
  });
});
