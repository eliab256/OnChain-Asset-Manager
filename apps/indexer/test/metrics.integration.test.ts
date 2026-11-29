// Step 18 of localHelpers/indexer-roadmap.md: the metrics reporter (src/metrics.ts) on Postgres, with a fake head and a
// fake clock, and the counters of processRange after a real backfill on anvil (skipped without the anvil of the tests).
import { protocolAddresses } from "@oam/abi";
import type { PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { handlers } from "../src/handlers/index.js";
import { initialState, Metrics, reportOnce, startMetricsReporter, type ReporterDeps } from "../src/metrics.js";
import { setCheckpoint } from "../src/repositories/checkpoint.js";
import { recordIndexerError } from "../src/repositories/errors.js";
import { backfill } from "../src/runner.js";
import { ANVIL_CHAIN_ID, probeAnvil } from "./helpers/anvil.js";
import { useTestDatabase } from "./helpers/db.js";

const CHAIN = 31337;
const HASH = `0x${"ab".repeat(32)}`;

describe("metrics reporter", () => {
  const db = useTestDatabase();
  /** Deps with a head that answers `head` (or throws when null) and a clock at `clock.now`. */
  function deps(metrics: Metrics, head: { value: bigint | null }, clock: { now: number }): ReporterDeps {
    const client = {
      getBlockNumber: () => (head.value === null ? Promise.reject(new Error("node down")) : Promise.resolve(head.value)),
    } as Pick<PublicClient, "getBlockNumber">;
    return { prisma: db(), client, chainId: CHAIN, metrics, now: () => clock.now };
  }

  it("writes IndexerStatus with the head, the lag from the checkpoint and the rates of the interval", async () => {
    const metrics = new Metrics();
    const head = { value: 120n };
    const clock = { now: 1_000_000 };
    const d = deps(metrics, head, clock);
    const state = await initialState(d);
    await setCheckpoint(db(), CHAIN, { blockNumber: 100n, blockHash: HASH });
    for (let i = 0; i < 20; i++) metrics.recordBlock(2);
    clock.now += 10_000;

    const { report } = await reportOnce(d, state);
    expect(report).toMatchObject({ head: 120n, checkpoint: 100n, lagBlocks: 20n, blocksPerSecond: 2, eventsPerSecond: 4 });
    expect(await db().indexerStatus.findUniqueOrThrow({ where: { chainId: CHAIN } })).toMatchObject({
      headBlockNumber: 120n,
      headCheckedAt: new Date(clock.now),
      lagBlocks: 20n,
      blocksPerSecond: 2,
      eventsPerSecond: 4,
    });
  });

  it("counts the errors by kind of the interval only, the ones before the start left out", async () => {
    const metrics = new Metrics();
    const clock = { now: 1_000_000 };
    const d = deps(metrics, { value: 10n }, clock);
    await recordIndexerError(db(), { chainId: CHAIN, blockNumber: 1n, kind: "priceRead", message: "before the start" });
    let state = await initialState(d);

    await recordIndexerError(db(), { chainId: CHAIN, blockNumber: 2n, kind: "priceRead", message: "a" });
    await recordIndexerError(db(), { chainId: CHAIN, blockNumber: 2n, kind: "reserveMismatch", message: "b" });
    await recordIndexerError(db(), { chainId: CHAIN, blockNumber: 3n, kind: "priceRead", message: "c" });
    // Another chain is not counted.
    await recordIndexerError(db(), { chainId: 31338, blockNumber: 3n, kind: "priceRead", message: "other chain" });
    clock.now += 1_000;
    const first = await reportOnce(d, state);
    expect(first.report.errors).toEqual({ priceRead: 2, reserveMismatch: 1 });
    state = first.state;

    await recordIndexerError(db(), { chainId: CHAIN, blockNumber: 4n, kind: "navSkipped", message: "d" });
    clock.now += 1_000;
    expect((await reportOnce(d, state)).report.errors).toEqual({ navSkipped: 1 });
  });

  it("keeps going when the head cannot be read: no IndexerStatus written, the rest reported", async () => {
    const metrics = new Metrics();
    const clock = { now: 1_000_000 };
    const d = deps(metrics, { value: null }, clock);
    const state = await initialState(d);
    metrics.recordTransientFailure();
    clock.now += 1_000;
    const { report } = await reportOnce(d, state);
    expect(report).toMatchObject({ head: null, lagBlocks: null, transientFailures: 1 });
    expect(await db().indexerStatus.count()).toBe(0);
  });

  it("runs a tick at every interval until stopped, and none after", async () => {
    let reads = 0;
    const client = {
      getBlockNumber: () => {
        reads++;
        return Promise.resolve(50n);
      },
    } as Pick<PublicClient, "getBlockNumber">;
    const reporter = startMetricsReporter({ prisma: db(), client, chainId: CHAIN, metrics: new Metrics(), intervalMs: 20 });
    const deadline = Date.now() + 5_000;
    while (reads < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    await reporter.stop();
    expect(reads).toBeGreaterThanOrEqual(3);
    expect((await db().indexerStatus.findUniqueOrThrow({ where: { chainId: CHAIN } })).headBlockNumber).toBe(50n);
    const atStop = reads;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reads).toBe(atStop);
  });
});

const probe = await probeAnvil();

describe.skipIf(probe.client === undefined)(`metrics after a backfill against anvil${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();

  it("counts every block and every stored log of the backfill, and reports no lag once at the head", async () => {
    const client = probe.client as PublicClient;
    const metrics = new Metrics();
    const fixed = protocolAddresses[ANVIL_CHAIN_ID];
    const result = await backfill({ prisma: db(), client, chainId: ANVIL_CHAIN_ID, handlers, batchSize: 2000, metrics }, fixed);
    expect(metrics.blocks).toBe(result.range.blocksProcessed);
    expect(metrics.events).toBe(await db().rawEvent.count({ where: { chainId: ANVIL_CHAIN_ID } }));

    const d: ReporterDeps = { prisma: db(), client, chainId: ANVIL_CHAIN_ID, metrics };
    const { report } = await reportOnce(d, { at: Date.now() - 1_000, blocks: 0, events: 0, transientFailures: 0, lastErrorId: 0n });
    expect(report.checkpoint).toBe(result.head);
    expect(report.lagBlocks).toBe((report.head ?? 0n) - (result.head ?? 0n));
    expect((await db().indexerStatus.findUniqueOrThrow({ where: { chainId: ANVIL_CHAIN_ID } })).headBlockNumber).toBe(report.head);
  });
});
