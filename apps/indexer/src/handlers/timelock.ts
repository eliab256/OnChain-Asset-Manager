// Handlers of the TimelockController and of Upgraded on the three UUPS proxies (roadmap step 16; db.md, "Operazioni del
// Timelock", "`Upgraded` e operazione del Timelock"). The Timelock handlers change current state (one operation row per
// id, reused after a cancel), so they write only on a block written for the first time (blockIsNew). They call the same
// functions the rebuild after a reorg replays (repositories/timelock.ts), in the same order: CallScheduled, then the
// CallSalt that OZ emits after the calls of a schedule, then CallExecuted or Cancelled.
import { ContractKind, TimelockOpStatus } from "@oam/db";
import { BaseError, decodeFunctionData, parseAbi } from "viem";
import { readContractAt } from "../chain/reads.js";
import type { ChainLog, DecodedLog } from "../chain/logs.js";
import { errorMessage } from "@oam/node-utils";
import { logContext, recordIndexerError, type IndexerErrorKind } from "../repositories/errors.js";
import { holdersOf } from "../repositories/notifications.js";
import { closeOperation, insertProxyUpgrade, isFirstUpgrade, scheduleCall, setMinDelay, setOperationSalt, timelockAddress } from "../repositories/timelock.js";
import { notifyFromLog } from "./common.js";
import type { Handler, HandlerContext } from "./types.js";

const KINDS = [ContractKind.TIMELOCK];
/** The UUPS proxies of the protocol: their Upgraded events. */
const PROXY_KINDS = [ContractKind.SWAP_MANAGER, ContractKind.PRICE_FEED_MANAGER, ContractKind.ROUTER];
const upgraderAbi = parseAbi(["function getUpgrader() view returns (address)"]);
const upgradeAbi = parseAbi(["function upgradeToAndCall(address newImplementation, bytes data)"]);
/** Selector of upgradeToAndCall(address,bytes). */
const UPGRADE_SELECTOR = "0x4f1ef286";

const at = (block: { number: bigint; timestamp: Date }, txHash: string) => ({ blockNumber: block.number, txHash, timestamp: block.timestamp });

/**
 * UPGRADE_SCHEDULED to the holders of every Index when the scheduled call is upgradeToAndCall on one of the three
 * proxies (db.md, "Notifications"): an upgrade changes the code behind every Index, and the delay is the time to leave.
 * Calldata that does not decode (an upgradeToAndCall with a broken payload) gives no notification: the call would revert.
 */
async function notifyUpgradeScheduled(context: HandlerContext<"CallScheduled">): Promise<void> {
  const { db, chainId, block, log } = context;
  const { id, target, data, delay } = log.args;
  if (!data.toLowerCase().startsWith(UPGRADE_SELECTOR)) return;
  const proxy = await db.contract.findFirst({ where: { chainId, address: target.toLowerCase(), kind: { in: PROXY_KINDS } }, select: { address: true } });
  if (proxy === null) return;
  let newImplementation: string;
  try {
    [newImplementation] = decodeFunctionData({ abi: upgradeAbi, data }).args;
  } catch {
    return;
  }
  await notifyFromLog(context, await holdersOf(db, chainId, "all"), null, {
    type: "UPGRADE_SCHEDULED",
    proxy: proxy.address,
    newImplementation: newImplementation.toLowerCase(),
    operationId: id.toLowerCase(),
    readyAt: Math.floor(block.timestamp.getTime() / 1000) + Number(delay),
  });
}

/** CallScheduled: the operation (new, or a new cycle of a cancelled id) and the call at its index; an upgrade also notifies. */
export const callScheduled: Handler<"CallScheduled"> = {
  kinds: KINDS,
  async handle(context) {
    const { db, chainId, block, log, blockIsNew } = context;
    if (!blockIsNew) return undefined;
    const { id, index, target, value, data, predecessor, delay } = log.args;
    await scheduleCall(db, { chainId, timelock: log.address, operationId: id, callIndex: Number(index), target, value, data, predecessor, delay }, at(block, log.txHash));
    await notifyUpgradeScheduled(context);
    return undefined;
  },
};

/** CallSalt: the salt of the cycle just scheduled. */
export const callSalt: Handler<"CallSalt"> = {
  kinds: KINDS,
  async handle({ db, chainId, log, blockIsNew }) {
    if (!blockIsNew) return undefined;
    await setOperationSalt(db, chainId, log.address, log.args.id, log.args.salt);
    return undefined;
  },
};

/** CallExecuted: the operation is EXECUTED (execute is atomic: every call of it emits one, or the tx reverts). */
export const callExecuted: Handler<"CallExecuted"> = {
  kinds: KINDS,
  async handle({ db, chainId, block, log, blockIsNew }) {
    if (!blockIsNew) return undefined;
    await closeOperation(db, chainId, log.address, log.args.id, TimelockOpStatus.EXECUTED, at(block, log.txHash));
    return undefined;
  },
};

/** Cancelled: the operation is CANCELLED; its id may be scheduled again, and the same row then starts a new cycle. */
export const cancelled: Handler<"Cancelled"> = {
  kinds: KINDS,
  async handle({ db, chainId, block, log, blockIsNew }) {
    if (!blockIsNew) return undefined;
    await closeOperation(db, chainId, log.address, log.args.id, TimelockOpStatus.CANCELLED, at(block, log.txHash));
    return undefined;
  },
};

/** MinDelayChange: the Timelock's minDelay, from its constructor on. */
export const minDelayChange: Handler<"MinDelayChange"> = {
  kinds: KINDS,
  async handle({ db, chainId, block, log, blockIsNew }) {
    if (!blockIsNew) return undefined;
    await setMinDelay(db, chainId, log.address, log.args.newDuration, block.number);
    return undefined;
  },
};

type CallExecutedLog = Extract<DecodedLog, { eventName: "CallExecuted" }>;

/** The first CallExecuted after the Upgraded in the tx whose target is the proxy: its operation did the upgrade. */
function pairedExecution(txLogs: readonly ChainLog[], proxy: string, logIndex: number): CallExecutedLog | undefined {
  return txLogs.find(
    (log): log is CallExecutedLog => log.kind === "decoded" && log.eventName === "CallExecuted" && log.logIndex > logIndex && log.args.target.toLowerCase() === proxy.toLowerCase(),
  );
}

/**
 * Upgraded: a ProxyUpgrade with the operation of the paired CallExecuted (positional, so a batch that upgrades two
 * proxies gives each its call). The first Upgraded of a proxy is its creation in the IndexManager's constructor: no
 * CallExecuted, no check. After that an Upgraded without CallExecuted should not exist (only the Timelock may upgrade):
 * it is stored with a null operation and an IndexerError row. After the creation getUpgrader() is read at the block;
 * another upgrader than the Timelock of the deploy, or a read that fails, writes an IndexerError row too.
 */
export const upgraded: Handler<"Upgraded"> = {
  kinds: PROXY_KINDS,
  async handle({ db, chainId, client, block, log, txLogs }) {
    const first = await isFirstUpgrade(db, chainId, log.address, block.number, log.logIndex);
    const execution = pairedExecution(txLogs, log.address, log.logIndex);
    const inserted = await insertProxyUpgrade(db, {
      chainId,
      proxy: log.address,
      implementation: log.args.implementation,
      logIndex: log.logIndex,
      timelockOperationId: execution?.args.id ?? null,
      ...at(block, log.txHash),
    });
    if (!inserted || first) return undefined;
    const problem = (kind: IndexerErrorKind, message: string) =>
      recordIndexerError(db, { chainId, blockNumber: block.number, kind, context: logContext(log, log.address), message });
    if (execution === undefined) await problem("upgradeWithoutTimelock", "Upgraded of a proxy with no CallExecuted of the Timelock for it in the tx: only the Timelock may upgrade");
    const expected = await timelockAddress(db, chainId);
    try {
      const upgrader = await readContractAt(client, { address: log.address, abi: upgraderAbi, functionName: "getUpgrader", blockNumber: block.number });
      if (expected !== null && upgrader.toLowerCase() !== expected) await problem("upgraderChanged", `getUpgrader() is ${upgrader}, not the Timelock ${expected}`);
    } catch (error) {
      await problem("upgraderRead", `getUpgrader() failed: ${error instanceof BaseError ? error.shortMessage : errorMessage(error)}`);
    }
    return undefined;
  },
};
