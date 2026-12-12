// Helpers shared by the handlers: location and caller of the Index events (indexContract.ts, weights.ts), and the
// notifications every handler writes (notifyFromLog, usdcOf).
import { isSupportedChainId, protocolAddresses } from "@oam/abi";
import type { NotificationPayload } from "@oam/db";
import type { Db } from "../repositories/db.js";
import { logContext, recordIndexerError } from "../repositories/errors.js";
import type { EventLocation } from "../repositories/events.js";
import { insertNotifications, logDedupKey } from "../repositories/notifications.js";
import { pairedAction } from "./pairing.js";
import type { EventName, HandlerContext } from "./types.js";

/** Where the event was emitted, as the event tables store it. */
export function locationOf<E extends EventName>(context: HandlerContext<E>): EventLocation {
  const { chainId, block, log } = context;
  return { chainId, indexAddress: log.address, blockNumber: block.number, txHash: log.txHash, logIndex: log.logIndex, timestamp: block.timestamp };
}

/**
 * The caller of an Index event, from the paired IndexActionTriggered (handlers/pairing.ts). Without one it writes an
 * IndexerError row and returns null: the row is still written, with the gap visible.
 */
export async function callerOf<E extends EventName>(context: HandlerContext<E>): Promise<string | null> {
  const { db, chainId, block, log, txLogs } = context;
  const paired = pairedAction(txLogs, log.address, log.logIndex);
  if (paired !== undefined) return paired.caller;
  await recordIndexerError(db, {
    chainId,
    blockNumber: block.number,
    kind: "unpairedIndexEvent",
    context: logContext(log, log.address),
    message: `${log.eventName} of ${log.address} has no IndexActionTriggered of the same Index after it in the transaction: caller left null`,
  });
  return null;
}

/** What a notification needs from the handler's context: plain fields, so any handler can pass its own. */
type NotifyContext = {
  db: Db;
  chainId: number;
  block: { number: bigint };
  log: { txHash: string; logIndex: number };
  blockIsNew: boolean;
};

/**
 * Writes a notification caused by the handler's log, keyed by it (db.md, "Notifications"), to `recipients`. Only on a
 * block written for the first time: processed again, the holders read now would be those at the end of the block, and
 * a holder who joined after this log would get a row with a key the first pass never wrote.
 */
export async function notifyFromLog(
  context: NotifyContext,
  recipients: readonly string[],
  indexAddress: string | null,
  payload: NotificationPayload,
): Promise<void> {
  const { db, chainId, block, log, blockIsNew } = context;
  if (!blockIsNew) return;
  await insertNotifications(db, { chainId, recipients, indexAddress, payload, dedupKey: logDedupKey(log.txHash, log.logIndex), blockNumber: block.number, txHash: log.txHash });
}

/** USDC of the deployment (config.usdc of deployments/<chainId>.json), lowercase; null on a chain @oam/abi does not know. */
export function usdcOf(chainId: number): string | null {
  return isSupportedChainId(chainId) ? protocolAddresses[chainId].usdc.toLowerCase() : null;
}
