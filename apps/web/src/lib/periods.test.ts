import { describe, expect, it } from "vitest";
import { PERIODS, isPeriod } from "./periods";

describe("isPeriod", () => {
  it("accepts only the listed periods", () => {
    for (const p of PERIODS) expect(isPeriod(p)).toBe(true);
    for (const value of ["1d", "7D", "", null, undefined, 7]) expect(isPeriod(value), String(value)).toBe(false);
  });
});
