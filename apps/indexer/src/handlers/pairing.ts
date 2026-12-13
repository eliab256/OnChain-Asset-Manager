// Positional matching of the caller (db.md, "Abbinamento del `caller`"; roadmap step 10). The IndexManager emits
// IndexActionTriggered after its call to the Index, so in a transaction the Index's event comes first: each event of an
// Index takes its caller from the first IndexActionTriggered of the same Index with a greater logIndex in the same tx.
// Positional, not by action, because a batch can name the same Index twice. The handler looks ahead in the logs of the
// transaction (HandlerContext.txLogs, already in hand) rather than writing the row and completing it later: the row is
// whole from the start, and nothing has to remember half-written rows across handlers.
import type { ChainLog, DecodedLog } from "../chain/logs.js";

/** The IndexManager's enum IndexAction (contracts/src/types.sol), in order: the event carries its uint8. */
export const INDEX_ACTIONS = ["INITIALIZE", "REBALANCE", "PROPOSE_WEIGHTS", "EXECUTE_WEIGHTS", "CANCEL_WEIGHTS", "COLLECT_FEES"] as const;
export type IndexActionName = (typeof INDEX_ACTIONS)[number];

/** The action name of the event's uint8, or undefined for a value the enum does not have. */
export function actionName(value: number): IndexActionName | undefined {
  return INDEX_ACTIONS[value];
}

type Triggered = Extract<DecodedLog, { eventName: "IndexActionTriggered" }>;

/**
 * The IndexActionTriggered paired with the event at `logIndex` emitted by `indexAddress`: the first one of the same
 * Index after it in the transaction.
 * @param txLogs Every log of the transaction, in logIndex order (HandlerContext.txLogs).
 * @returns Its caller (lowercase) and action, or undefined when the transaction has none (an Index event that did not
 *   come through the IndexManager, which today's contracts never emit).
 */
export function pairedAction(txLogs: readonly ChainLog[], indexAddress: string, logIndex: number): { caller: string; action: IndexActionName | undefined } | undefined {
  const index = indexAddress.toLowerCase();
  const triggered = txLogs.find(
    (log): log is Triggered =>
      log.kind === "decoded" && log.eventName === "IndexActionTriggered" && log.logIndex > logIndex && log.args.indexAddress.toLowerCase() === index,
  );
  if (triggered === undefined) return undefined;
  return { caller: triggered.args.caller.toLowerCase(), action: actionName(Number(triggered.args.action)) };
}
