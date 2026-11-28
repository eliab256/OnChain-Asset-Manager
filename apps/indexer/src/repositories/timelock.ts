// The Timelock tables (db.md, "Operazioni del Timelock", "`Upgraded` e operazione del Timelock", "Reorg" point 3;
// roadmap step 16): TimelockOperation with its TimelockCall rows, TimelockConfig (minDelay), and ProxyUpgrade.
// The functions that apply an event are the same for the handlers and for the rebuild after a reorg, which replays the
// events left in RawEvent in chain order: one implementation, so a replay and a rollback cannot disagree.
import { TimelockOpStatus } from "@oam/db";
import type { Db } from "./db.js";

const ZERO_SALT = `0x${"0".repeat(64)}`;

/** Where an event sits: what every write of this file records. */
export type EventAt = { blockNumber: bigint; txHash: string; timestamp: Date };

export type ScheduledCall = {
  chainId: number;
  timelock: string;
  operationId: string;
  callIndex: number;
  target: string;
  /** Wei. */
  value: bigint;
  data: string;
  predecessor: string;
  /** Seconds. */
  delay: bigint;
};

const opKey = (chainId: number, timelock: string, operationId: string) => ({ chainId, timelock: timelock.toLowerCase(), operationId: operationId.toLowerCase() });

/**
 * CallScheduled (one per call of the operation). The first call of a schedule creates the operation, or, on an id
 * already there (it can only be CANCELLED: OZ refuses to schedule a pending or done id), starts a new cycle on the same
 * row: delay, readyAt and scheduled* new, salt null until the CallSalt of the same tx, status SCHEDULED, closed* null.
 * The calls are the same in every cycle (the id hashes them), so a call already stored is left as it is.
 */
export async function scheduleCall(db: Db, call: ScheduledCall, at: EventAt): Promise<void> {
  const key = opKey(call.chainId, call.timelock, call.operationId);
  const existing = await db.timelockOperation.findUnique({ where: { chainId_timelock_operationId: key }, select: { scheduledTxHash: true } });
  const cycle = {
    predecessor: call.predecessor.toLowerCase(),
    salt: null,
    delay: call.delay,
    readyAt: new Date(at.timestamp.getTime() + Number(call.delay) * 1000),
    status: TimelockOpStatus.SCHEDULED,
    scheduledBlock: at.blockNumber,
    scheduledTxHash: at.txHash.toLowerCase(),
    scheduledAt: at.timestamp,
    closedBlock: null,
    closedTxHash: null,
    closedAt: null,
  };
  if (existing === null) await db.timelockOperation.create({ data: { ...key, ...cycle } });
  else if (existing.scheduledTxHash !== at.txHash.toLowerCase()) await db.timelockOperation.update({ where: { chainId_timelock_operationId: key }, data: cycle });
  await db.timelockCall.createMany({
    data: [{ ...key, callIndex: call.callIndex, target: call.target.toLowerCase(), value: call.value.toString(), data: call.data.toLowerCase() }],
    skipDuplicates: true,
  });
}

/** CallSalt: the salt of the current cycle (emitted after the CallScheduled of the same schedule; only when not zero). */
export async function setOperationSalt(db: Db, chainId: number, timelock: string, operationId: string, salt: string): Promise<void> {
  await db.timelockOperation.updateMany({ where: opKey(chainId, timelock, operationId), data: { salt: salt.toLowerCase() === ZERO_SALT ? null : salt.toLowerCase() } });
}

/** CallExecuted (one per call; atomic, so the operation is executed with its first one) or Cancelled: the cycle closes. */
export async function closeOperation(db: Db, chainId: number, timelock: string, operationId: string, status: typeof TimelockOpStatus.EXECUTED | typeof TimelockOpStatus.CANCELLED, at: EventAt): Promise<boolean> {
  const { count } = await db.timelockOperation.updateMany({
    where: opKey(chainId, timelock, operationId),
    data: { status, closedBlock: at.blockNumber, closedTxHash: at.txHash.toLowerCase(), closedAt: at.timestamp },
  });
  return count === 1;
}

/** MinDelayChange: the Timelock's minDelay (the constructor emits the first one). */
export async function setMinDelay(db: Db, chainId: number, timelock: string, minDelay: bigint, blockNumber: bigint): Promise<void> {
  const key = { chainId, address: timelock.toLowerCase() };
  await db.timelockConfig.upsert({ where: { chainId_address: key }, create: { ...key, minDelay, updatedBlock: blockNumber }, update: { minDelay, updatedBlock: blockNumber } });
}

export type ProxyUpgradeInput = EventAt & { chainId: number; proxy: string; implementation: string; logIndex: number; timelockOperationId: string | null };

/** Upgraded: a ProxyUpgrade row. @returns true if inserted. */
export async function insertProxyUpgrade(db: Db, input: ProxyUpgradeInput): Promise<boolean> {
  const { count } = await db.proxyUpgrade.createMany({
    data: [
      {
        chainId: input.chainId,
        proxy: input.proxy.toLowerCase(),
        implementation: input.implementation.toLowerCase(),
        timelockOperationId: input.timelockOperationId?.toLowerCase() ?? null,
        blockNumber: input.blockNumber,
        txHash: input.txHash.toLowerCase(),
        logIndex: input.logIndex,
        timestamp: input.timestamp,
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}

/** True when the proxy has no ProxyUpgrade before this one: the Upgraded of its creation, which no CallExecuted pairs. */
export async function isFirstUpgrade(db: Db, chainId: number, proxy: string, blockNumber: bigint, logIndex: number): Promise<boolean> {
  const earlier = await db.proxyUpgrade.count({
    where: { chainId, proxy: proxy.toLowerCase(), OR: [{ blockNumber: { lt: blockNumber } }, { blockNumber, logIndex: { lt: logIndex } }] },
  });
  return earlier === 0;
}

/** The Timelock of the chain (the fixed contract of kind TIMELOCK), the only allowed upgrader of the proxies. */
export async function timelockAddress(db: Db, chainId: number): Promise<string | null> {
  const row = await db.contract.findFirst({ where: { chainId, kind: "TIMELOCK" }, select: { address: true } });
  return row?.address ?? null;
}

const TIMELOCK_EVENTS = ["CallScheduled", "CallSalt", "CallExecuted", "Cancelled"];

/** The operation ids with Timelock events after `blockNumber`: read before RawEvent is cut, they are what a rollback rebuilds. */
export async function operationsTouchedAfter(db: Db, chainId: number, blockNumber: bigint): Promise<{ timelock: string; operationId: string }[]> {
  const events = await db.rawEvent.findMany({ where: { chainId, eventName: { in: TIMELOCK_EVENTS }, blockNumber: { gt: blockNumber } }, select: { address: true, args: true } });
  const ids = new Map<string, { timelock: string; operationId: string }>();
  for (const event of events) {
    const id = (event.args as { id: string }).id;
    ids.set(`${event.address}:${id}`, { timelock: event.address, operationId: id });
  }
  return [...ids.values()];
}

/**
 * Rollback (db.md, "Reorg", point 3), after RawEvent was cut at the common block: every touched operation is rebuilt by
 * replaying its events left in RawEvent (it goes if no CallScheduled is left), TimelockConfig is rebuilt from the
 * MinDelayChange left, and ProxyUpgrade is an event table (cut by the caller).
 */
export async function rebuildTimelock(db: Db, chainId: number, touched: readonly { timelock: string; operationId: string }[]): Promise<{ operations: number }> {
  for (const { timelock, operationId } of touched) {
    await db.timelockOperation.deleteMany({ where: opKey(chainId, timelock, operationId) });
    const events = await db.rawEvent.findMany({
      where: { chainId, address: timelock, eventName: { in: TIMELOCK_EVENTS }, args: { path: ["id"], equals: operationId } },
      orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
      select: { eventName: true, blockNumber: true, txHash: true, timestamp: true, args: true },
    });
    for (const event of events) {
      const at = { blockNumber: event.blockNumber, txHash: event.txHash, timestamp: event.timestamp };
      const args = event.args as Record<string, string>;
      if (event.eventName === "CallScheduled") {
        await scheduleCall(
          db,
          {
            chainId,
            timelock,
            operationId,
            callIndex: Number(args.index),
            target: args.target ?? "",
            value: BigInt(args.value ?? "0"),
            data: args.data ?? "0x",
            predecessor: args.predecessor ?? ZERO_SALT,
            delay: BigInt(args.delay ?? "0"),
          },
          at,
        );
      } else if (event.eventName === "CallSalt") await setOperationSalt(db, chainId, timelock, operationId, args.salt ?? ZERO_SALT);
      else await closeOperation(db, chainId, timelock, operationId, event.eventName === "CallExecuted" ? TimelockOpStatus.EXECUTED : TimelockOpStatus.CANCELLED, at);
    }
  }

  await db.timelockConfig.deleteMany({ where: { chainId } });
  const delays = await db.rawEvent.findMany({ where: { chainId, eventName: "MinDelayChange" }, orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }], select: { address: true, blockNumber: true, args: true } });
  for (const event of delays) await setMinDelay(db, chainId, event.address, BigInt((event.args as { newDuration: string }).newDuration), event.blockNumber);
  return { operations: touched.length };
}
