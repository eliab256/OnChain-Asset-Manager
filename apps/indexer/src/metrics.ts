// Metrics of the indexer (roadmap step 18; Fase 4, punto 7): lag from the head, blocks and events per second, errors by
// kind, printed at a fixed interval and written to IndexerStatus for getIndexerStatus (the API reads no RPC).
//
// - Metrics: counters in memory, moved by processRange after every committed block and by the catch-up runner on a
//   transient RPC failure. Only committed blocks count: a block that fails is not processed.
// - reportOnce: one tick. Reads the head over HTTP and the checkpoint, counts the IndexerError rows since the last tick
//   by kind (by id, not createdAt: Postgres now() is the start of the transaction, so a long block would write a row
//   "in the past"; the indexer is the only writer and writes in order, so ids grow with commits), logs one "metrics" line
//   and upserts IndexerStatus.
// - startMetricsReporter: runs a tick every intervalMs, one at a time. A tick that fails logs a warning and never
//   stops the indexer.
import type { PrismaClient } from "@oam/db";
import type { PublicClient } from "viem";
import { errorFields, logger } from "@oam/node-utils";
import { getCheckpoint } from "./repositories/checkpoint.js";

/** Counters since the process started. */
export class Metrics {
  blocks = 0;
  events = 0;
  /** Catch-up rounds that failed on a transient RPC error and were retried. */
  transientFailures = 0;

  /** A block committed, with the logs of the protocol it carried (decoded or not). */
  recordBlock(events: number): void {
    this.blocks++;
    this.events += events;
  }

  recordTransientFailure(): void {
    this.transientFailures++;
  }
}

/** What a tick remembers of the previous one. */
export type ReporterState = { at: number; blocks: number; events: number; transientFailures: number; lastErrorId: bigint };

/** Per second over `ms`; 0 when no time has passed. Rounded to two decimals for the log. */
export function perSecond(count: number, ms: number): number {
  return ms <= 0 ? 0 : Math.round((count * 1000 * 100) / ms) / 100;
}

/**
 * Blocks between the head and the checkpoint: 0 when the indexer is at the head or a provider behind reports a head
 * below the checkpoint; the head itself (counted from block 0) when nothing is indexed yet.
 */
export function lagOf(head: bigint, checkpoint: bigint | null): bigint {
  if (checkpoint === null) return head;
  return head > checkpoint ? head - checkpoint : 0n;
}

export type ReporterDeps = {
  prisma: PrismaClient;
  /** HTTP client: the head is read with eth_blockNumber, never from a cache. */
  client: Pick<PublicClient, "getBlockNumber">;
  chainId: number;
  metrics: Metrics;
  /** The clock in ms; tests pass a fake one. */
  now?: () => number;
};

export type MetricsReport = {
  head: bigint | null;
  checkpoint: bigint | null;
  lagBlocks: bigint | null;
  blocksPerSecond: number;
  eventsPerSecond: number;
  /** IndexerError rows of this chain since the previous tick, by kind. */
  errors: Record<string, number>;
  transientFailures: number;
};

/** The state a reporter starts from: now, the counters as they are, and the errors already in the DB left out. */
export async function initialState(deps: ReporterDeps): Promise<ReporterState> {
  const now = deps.now ?? Date.now;
  const last = await deps.prisma.indexerError.aggregate({ where: { chainId: deps.chainId }, _max: { id: true } });
  const { blocks, events, transientFailures } = deps.metrics;
  return { at: now(), blocks, events, transientFailures, lastErrorId: last._max.id ?? 0n };
}

/**
 * One tick: the report since `state`, logged as "metrics" and written to IndexerStatus (when the head was read).
 * @returns The report and the state for the next tick.
 */
export async function reportOnce(deps: ReporterDeps, state: ReporterState): Promise<{ report: MetricsReport; state: ReporterState }> {
  const { prisma, client, chainId, metrics } = deps;
  const now = (deps.now ?? Date.now)();
  const elapsed = now - state.at;

  let head: bigint | null = null;
  try {
    head = await client.getBlockNumber({ cacheTime: 0 });
  } catch (error) {
    logger.warn("metrics: head not read, IndexerStatus left as it was", { chainId, ...errorFields(error) });
  }
  const checkpoint = (await getCheckpoint(prisma, chainId))?.blockNumber ?? null;

  const groups = await prisma.indexerError.groupBy({ by: ["kind"], where: { chainId, id: { gt: state.lastErrorId } }, _count: { _all: true }, _max: { id: true } });
  const errors: Record<string, number> = {};
  let lastErrorId = state.lastErrorId;
  for (const group of [...groups].sort((a, b) => a.kind.localeCompare(b.kind))) {
    errors[group.kind] = group._count._all;
    if (group._max.id !== null && group._max.id > lastErrorId) lastErrorId = group._max.id;
  }

  const report: MetricsReport = {
    head,
    checkpoint,
    lagBlocks: head === null ? null : lagOf(head, checkpoint),
    blocksPerSecond: perSecond(metrics.blocks - state.blocks, elapsed),
    eventsPerSecond: perSecond(metrics.events - state.events, elapsed),
    errors,
    transientFailures: metrics.transientFailures - state.transientFailures,
  };

  if (head !== null && report.lagBlocks !== null) {
    const values = {
      headBlockNumber: head,
      headCheckedAt: new Date(now),
      lagBlocks: report.lagBlocks,
      blocksPerSecond: report.blocksPerSecond,
      eventsPerSecond: report.eventsPerSecond,
    };
    await prisma.indexerStatus.upsert({ where: { chainId }, create: { chainId, ...values }, update: values });
  }
  logger.info("metrics", {
    chainId,
    head,
    checkpoint,
    lagBlocks: report.lagBlocks,
    blocksPerSecond: report.blocksPerSecond,
    eventsPerSecond: report.eventsPerSecond,
    errors: report.errors,
    transientFailures: report.transientFailures,
    intervalMs: elapsed,
  });
  return { report, state: { at: now, blocks: metrics.blocks, events: metrics.events, transientFailures: metrics.transientFailures, lastErrorId } };
}

export type MetricsReporter = {
  /** Stops the timer and waits for the tick in progress, if any. */
  stop: () => Promise<void>;
};

/**
 * Runs reportOnce every `intervalMs`, the next tick scheduled only after the previous one ended (no two at once).
 * A failed tick (the DB unreachable) logs a warning and the next one tries again.
 */
export function startMetricsReporter(deps: ReporterDeps & { intervalMs: number }): MetricsReporter {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let state: ReporterState | undefined;

  async function tick(): Promise<void> {
    try {
      state ??= await initialState(deps);
      state = (await reportOnce(deps, state)).state;
    } catch (error) {
      logger.warn("metrics tick failed, trying again at the next interval", { chainId: deps.chainId, ...errorFields(error) });
    }
  }
  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      running = tick().finally(() => {
        running = undefined;
        schedule();
      });
    }, deps.intervalMs);
  }

  // The starting point now, so the first tick measures from the start of the process.
  running = initialState(deps)
    .then((initial) => {
      state = initial;
    })
    .catch((error: unknown) => logger.warn("metrics: initial state not read, the first tick reads it", { chainId: deps.chainId, ...errorFields(error) }))
    .finally(() => {
      running = undefined;
      schedule();
    });

  return {
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await running;
    },
  };
}
