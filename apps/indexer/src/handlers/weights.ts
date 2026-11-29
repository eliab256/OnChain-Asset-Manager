// Handlers of the weights updates and of the fee collection of an Index (roadmap step 11; db.md, "Proposte scadute",
// "Proposte sovrascritte", "Controllo sulle fee"). A proposal is a WeightProposal row: WeightsUpdateProposed opens it,
// WeightsUpdated (EXECUTED) or WeightsUpdateCancelled (CANCELLED) closes it, and the end of the block that passes its
// expiresAt marks it EXPIRED (pipeline.ts). The rebalance tried by executeWeightUpdate gives a Rebalance row with origin
// WEIGHTS_UPDATE: IndexRebalanced (indexContract.ts), WeightsUpdateRebalanceFailed or WeightsUpdateRebalanceSkipped (here).
import { ContractKind, ProposalStatus, RebalanceOrigin, RebalanceOutcome } from "@oam/db";
import { decodeProtocolError } from "@oam/sdk";
import { insertRebalance } from "../repositories/actions.js";
import type { Db } from "../repositories/db.js";
import { logContext, recordIndexerError, type IndexerErrorKind } from "../repositories/errors.js";
import { insertFeeCollection } from "../repositories/fees.js";
import { resetAccruedFees, setIndexWeights } from "../repositories/indexes.js";
import { holdersOf } from "../repositories/notifications.js";
import { closeWeightProposal, insertWeightProposal, openWeightProposals } from "../repositories/proposals.js";
import { callerOf, locationOf, notifyFromLog } from "./common.js";
import type { EventName, Handler, HandlerContext } from "./types.js";

/** An IndexerError of this file: same block, the Index and the log's position as context. */
async function recordProblem<E extends EventName>(context: HandlerContext<E>, kind: IndexerErrorKind, message: string): Promise<void> {
  const { db, chainId, block, log } = context;
  await recordIndexerError(db, { chainId, blockNumber: block.number, kind, context: logContext(log, log.address), message });
}

/**
 * WeightsUpdateProposed: a PENDING WeightProposal with the old and new weights, executableAt from the event and
 * expiresAt = executableAt + the execution window; the proposer is the paired caller. A second open proposal of the same
 * Index means an event was missed (the contract keeps one pending update, and an overwrite closes the old one first
 * with WeightsUpdateCancelled): an IndexerError row, and the new row is written anyway.
 */
export const weightsUpdateProposed: Handler<"WeightsUpdateProposed"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, log } = context;
    const { oldAsset0Weight, oldAsset1Weight, newAsset0Weight, newAsset1Weight, executableAt } = log.args;
    const open = await openWeightProposals(db, chainId, log.address);
    const inserted = await insertWeightProposal(db, {
      ...locationOf(context),
      oldWeight0: Number(oldAsset0Weight),
      oldWeight1: Number(oldAsset1Weight),
      newWeight0: Number(newAsset0Weight),
      newWeight1: Number(newAsset1Weight),
      executableAt,
      proposer: await callerOf(context),
    });
    await notifyFromLog(context, await holdersOf(db, chainId, [log.address]), log.address, {
      type: "WEIGHTS_PROPOSED",
      oldWeight0: Number(oldAsset0Weight),
      oldWeight1: Number(oldAsset1Weight),
      newWeight0: Number(newAsset0Weight),
      newWeight1: Number(newAsset1Weight),
      executableAt: Number(executableAt),
    });
    if (inserted && open.length > 0) {
      await recordProblem(context, "twoOpenWeightProposals", `WeightsUpdateProposed while ${open.length} proposal(s) of the Index are still open: an earlier WeightsUpdated or WeightsUpdateCancelled is missing`);
    }
    return undefined;
  },
};

/** What closing a proposal needs from the event: plain fields, so the two closing handlers share it. */
type Closing = {
  db: Db;
  chainId: number;
  block: { number: bigint; timestamp: Date };
  log: { address: string; eventName: string; txHash: string; logIndex: number };
  closedBy: string | null;
};

/**
 * Closes the open proposal of the Index (the oldest, if an event was missed and there are more). The two closing
 * events have no row of their own, so their handlers write only on a block written for the first time (blockIsNew), as
 * Approval does.
 * @returns false if there was no open proposal (an IndexerError row says so).
 */
async function closeOpenProposal(
  closing: Closing,
  status: typeof ProposalStatus.EXECUTED | typeof ProposalStatus.CANCELLED,
  overwritten: boolean,
): Promise<boolean> {
  const { db, chainId, block, log, closedBy } = closing;
  const [open] = await openWeightProposals(db, chainId, log.address);
  if (open === undefined) {
    await recordIndexerError(db, {
      chainId,
      blockNumber: block.number,
      kind: "noOpenWeightProposal",
      context: logContext(log, log.address),
      message: `${log.eventName} but no open WeightProposal for the Index: its WeightsUpdateProposed is missing`,
    });
    return false;
  }
  await closeWeightProposal(db, open.id, { status, closedBy, blockNumber: block.number, txHash: log.txHash, timestamp: block.timestamp, overwritten });
  return true;
}

/**
 * WeightsUpdateCancelled: the open proposal becomes CANCELLED. overwritten is true when a WeightsUpdateProposed of the
 * same Index follows in the transaction: proposeUpdateWeights closes an executable or expired proposal this way.
 */
export const weightsUpdateCancelled: Handler<"WeightsUpdateCancelled"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, log, txLogs, blockIsNew } = context;
    if (!blockIsNew) return undefined;
    await notifyFromLog(context, await holdersOf(db, chainId, [log.address]), log.address, {
      type: "WEIGHTS_CANCELLED",
      weight0: Number(log.args.cancelledAsset0Weight),
      weight1: Number(log.args.cancelledAsset1Weight),
    });
    const overwritten = txLogs.some(
      (other) => other.kind === "decoded" && other.eventName === "WeightsUpdateProposed" && other.address === log.address && other.logIndex > log.logIndex,
    );
    await closeOpenProposal({ ...context, closedBy: await callerOf(context) }, ProposalStatus.CANCELLED, overwritten);
    return undefined;
  },
};

/** WeightsUpdated: the open proposal becomes EXECUTED, and the Index takes the new weights of the event. */
export const weightsUpdated: Handler<"WeightsUpdated"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, block, log, blockIsNew } = context;
    if (!blockIsNew) return undefined;
    await closeOpenProposal({ ...context, closedBy: await callerOf(context) }, ProposalStatus.EXECUTED, false);
    await setIndexWeights(db, chainId, log.address, Number(log.args.asset0Weight), Number(log.args.asset1Weight), block.number);
    await notifyFromLog(context, await holdersOf(db, chainId, [log.address]), log.address, {
      type: "WEIGHTS_UPDATED",
      weight0: Number(log.args.asset0Weight),
      weight1: Number(log.args.asset1Weight),
    });
    return undefined;
  },
};

/** WeightsUpdateRebalanceFailed: the rebalance inside executeWeightUpdate reverted with a custom error. Rebalance WEIGHTS_UPDATE FAILED. */
export const weightsUpdateRebalanceFailed: Handler<"WeightsUpdateRebalanceFailed"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, log } = context;
    const reasonData = log.args.reasonData.length <= 2 ? "0x" : log.args.reasonData.toLowerCase();
    await insertRebalance(db, { ...locationOf(context), origin: RebalanceOrigin.WEIGHTS_UPDATE, outcome: RebalanceOutcome.FAILED, caller: await callerOf(context), reasonData });
    await notifyFromLog(context, await holdersOf(db, chainId, [log.address]), log.address, {
      type: "REBALANCE_FAILED",
      origin: RebalanceOrigin.WEIGHTS_UPDATE,
      error: decodeProtocolError(reasonData as `0x${string}`)?.errorName ?? null,
    });
    return undefined;
  },
};

/** WeightsUpdateRebalanceSkipped: the Index was already within its threshold after the new weights. Rebalance WEIGHTS_UPDATE SKIPPED, no revert data. */
export const weightsUpdateRebalanceSkipped: Handler<"WeightsUpdateRebalanceSkipped"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db } = context;
    await insertRebalance(db, { ...locationOf(context), origin: RebalanceOrigin.WEIGHTS_UPDATE, outcome: RebalanceOutcome.SKIPPED, caller: await callerOf(context), reasonData: null });
    return undefined;
  },
};

/**
 * FeesCollected: a FeeCollection row and Index.accruedFees back to zero. The amount must equal the fees accrued since
 * the previous collection (the accruedFees before the reset): if not, an event was missed, and an IndexerError row says
 * so; the row keeps the event's amount.
 */
export const feesCollected: Handler<"FeesCollected"> = {
  kinds: [ContractKind.INDEX],
  async handle(context) {
    const { db, chainId, block, log } = context;
    const { feeCollector, feeAmount } = log.args;
    const inserted = await insertFeeCollection(db, { ...locationOf(context), feeCollector, amount: feeAmount, caller: await callerOf(context) });
    if (!inserted) return undefined;
    const accrued = await resetAccruedFees(db, chainId, log.address, block.number);
    if (accrued !== feeAmount) {
      await recordProblem(context, "feeMismatch", `FeesCollected of ${feeAmount}, but the DB had ${accrued} accrued since the previous collection: an earlier event is missing`);
    }
    return undefined;
  },
};
