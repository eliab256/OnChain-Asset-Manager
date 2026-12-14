import { describe, expect, it } from "vitest";
import { indexerHealth } from "./indexerHealth";
import type { Schemas } from "./schema.generated";

const NOW = Date.parse("2026-12-14T12:00:00Z");

function status(head: Schemas["IndexerStatus"]["head"]): Schemas["IndexerStatus"] {
  return { checkpoint: null, head, errorCounts: [], recentErrors: [] };
}
const head = (lagBlocks: string, checkedAt: string) => ({ blockNumber: "100", checkedAt, lagBlocks, blocksPerSecond: 1, eventsPerSecond: 1 });

describe("indexerHealth", () => {
  it("is ok before the first report", () => {
    expect(indexerHealth(status(null), NOW)).toEqual({ state: "ok" });
  });

  it("is ok when close to the head", () => {
    expect(indexerHealth(status(head("4", "2026-12-14T11:59:30Z")), NOW)).toEqual({ state: "ok" });
  });

  it("warns from 5 blocks behind", () => {
    expect(indexerHealth(status(head("5", "2026-12-14T11:59:30Z")), NOW)).toEqual({ state: "behind", lagBlocks: 5n });
  });

  it("reports a stopped indexer after three missed reports, before the lag", () => {
    const result = indexerHealth(status(head("50", "2026-12-14T11:56:00Z")), NOW);
    expect(result).toEqual({ state: "stopped", since: new Date("2026-12-14T11:56:00Z") });
  });
});
