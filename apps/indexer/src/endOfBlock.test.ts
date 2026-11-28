import { describe, expect, it } from "vitest";
import { toUsd18 } from "./endOfBlock.js";

describe("toUsd18", () => {
  it("scales an 8-decimals Chainlink answer to 18 decimals, as PriceFeedManager.getPrice does", () => {
    expect(toUsd18(3_000_00000000n, 8)).toBe(3_000n * 10n ** 18n);
  });

  it("leaves an 18-decimals answer as it is and cuts the digits of one with more decimals", () => {
    expect(toUsd18(5n * 10n ** 18n, 18)).toBe(5n * 10n ** 18n);
    expect(toUsd18(123_456n * 10n ** 18n, 20)).toBe(1_234n * 10n ** 18n + 56n * 10n ** 16n);
  });
});
