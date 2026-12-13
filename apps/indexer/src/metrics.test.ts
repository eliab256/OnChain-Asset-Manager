import { describe, expect, it } from "vitest";
import { lagOf, Metrics, perSecond } from "./metrics.js";

describe("metrics", () => {
  it("counts blocks, events and transient failures", () => {
    const metrics = new Metrics();
    metrics.recordBlock(3);
    metrics.recordBlock(0);
    metrics.recordTransientFailure();
    expect({ blocks: metrics.blocks, events: metrics.events, transientFailures: metrics.transientFailures }).toEqual({ blocks: 2, events: 3, transientFailures: 1 });
  });

  it("gives a rate per second over the interval, 0 when no time passed", () => {
    expect(perSecond(120, 60_000)).toBe(2);
    expect(perSecond(1, 3_000)).toBe(0.33);
    expect(perSecond(5, 0)).toBe(0);
  });

  it("measures the lag from the head, never below zero", () => {
    expect(lagOf(100n, 90n)).toBe(10n);
    expect(lagOf(100n, 100n)).toBe(0n);
    // A provider behind the checkpoint: the indexer is not late.
    expect(lagOf(95n, 100n)).toBe(0n);
    // Nothing indexed yet.
    expect(lagOf(100n, null)).toBe(100n);
  });
});
