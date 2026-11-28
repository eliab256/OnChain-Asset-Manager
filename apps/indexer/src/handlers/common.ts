// Helpers shared by the handlers of the Index events (indexContract.ts, weights.ts).
import { recordIndexerError } from "../repositories/errors.js";
import type { EventLocation } from "../repositories/events.js";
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
    context: `unpairedIndexEvent ${log.txHash}:${log.logIndex}`,
    message: `${log.eventName} of ${log.address} has no IndexActionTriggered of the same Index after it in the transaction: caller left null`,
  });
  return null;
}
