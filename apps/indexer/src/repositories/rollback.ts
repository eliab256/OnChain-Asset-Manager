// Rollback of a reorg (db.md, "Reorg", points 2-5): everything the indexer wrote after the last common block goes,
// the current-state tables are recomputed for what the deleted rows touched, and the checkpoint goes back to the
// common block. The caller runs it inside one database transaction: stopped halfway, it would leave a checkpoint on
// a deleted block or rows of cancelled blocks behind a checkpoint already moved back.
// IndexerError is never deleted (point 6). Today the event tables are Trade, ShareTransfer, Rebalance, IndexActionLog,
// WeightProposal, FeeCollection, PricePoint, NavSnapshot and PriceFeedProposal, and the current-state tables Index,
// Position, Allowance and PriceFeed; every later step of the roadmap adds its own tables here. The two proposal tables
// are both: rows proposed after the common block go, rows closed after it open again.
import { zeroAddress } from "viem";
import { recomputeAllowancesAfter } from "./allowances.js";
import { rollbackPriceFeeds, type FeedConfig } from "./priceFeeds.js";
import { rollbackMultisig, type SignatureToCheck } from "./multisig.js";
import { rebuildRoleMembers } from "./roles.js";
import { operationsTouchedAfter, rebuildTimelock } from "./timelock.js";
import { reopenPriceFeedProposalsAfter, reopenWeightProposalsAfter } from "./proposals.js";
import type { StoredBlock } from "./blocks.js";
import { setCheckpoint } from "./checkpoint.js";
import type { Db } from "./db.js";
import { lockPersonalCosts, recomputeCostsOfUsers } from "@oam/db";
import { recomputeIndexState } from "./state.js";
import { reopenMultisigNotifications } from "./notifications.js";

/** What a rollback removed and recomputed: for the log line and the tests. */
export type RollbackSummary = {
  blocks: number;
  rawEvents: number;
  trades: number;
  shareTransfers: number;
  rebalances: number;
  indexActionLogs: number;
  weightProposals: number;
  feeCollections: number;
  /** Proposals closed after the common block and open again, and EXPIRED ones back to PENDING. */
  weightProposalsReopened: number;
  pricePoints: number;
  navSnapshots: number;
  priceFeedProposals: number;
  priceFeedProposalsReopened: number;
  /** PriceFeed rows registered after the common block (deleted) and pointed back at their old feed (restored). */
  priceFeedsDeleted: number;
  priceFeedsRestored: number;
  /** RoleMember rows of the chain after the rebuild from the role events left. */
  roleMembers: number;
  multisigTransactions: number;
  multisigUnexecuted: number;
  /** MultisigConfirmation rows after the rebuild, and signatures back to VALID. */
  multisigConfirmations: number;
  multisigSignaturesRestored: number;
  proxyUpgrades: number;
  notifications: number;
  /** MultiSig notifications closed by a cancelled confirmation or execution, unread again. */
  multisigNotificationsReopened: number;
  /** Timelock operations with events after the common block, rebuilt from the events left. */
  timelockOperations: number;
  /** Index rows created after the common block, deleted with their children (cascade). */
  indexes: number;
  /** Contract rows with startBlock after the common block: the Index discovered in the cancelled blocks. */
  contracts: number;
  /** Token rows no Index of the chain refers to any more. */
  tokens: number;
  /** Index rows that survived and were recomputed. */
  recomputedIndexes: number;
  /** Allowance rows updated after the common block: rewritten with the value at it, or deleted (no Approval left). */
  allowancesRewritten: number;
  allowancesDeleted: number;
};

/**
 * Index → users that the rows after `blockNumber` touch: whose state must be recomputed once they are gone.
 * Read before the delete. The zero address (mint and burn) is not a user.
 */
async function touchedAfter(db: Db, chainId: number, blockNumber: bigint): Promise<Map<string, Set<string>>> {
  const where = { chainId, blockNumber: { gt: blockNumber } };
  const [trades, transfers, rebalances, actions, fees] = await Promise.all([
    db.trade.findMany({ where, select: { indexAddress: true, user: true }, distinct: ["indexAddress", "user"] }),
    db.shareTransfer.findMany({ where, select: { indexAddress: true, from: true, to: true }, distinct: ["indexAddress", "from", "to"] }),
    db.rebalance.findMany({ where, select: { indexAddress: true }, distinct: ["indexAddress"] }),
    // An INITIALIZE trigger gives the initializer: its Index is recomputed even when nothing else of it changed.
    db.indexActionLog.findMany({ where, select: { indexAddress: true }, distinct: ["indexAddress"] }),
    db.feeCollection.findMany({ where, select: { indexAddress: true }, distinct: ["indexAddress"] }),
  ]);
  const touched = new Map<string, Set<string>>();
  const add = (index: string, user: string) => {
    if (user === zeroAddress) return;
    const users = touched.get(index) ?? new Set<string>();
    users.add(user);
    touched.set(index, users);
  };
  for (const row of [...rebalances, ...actions, ...fees]) if (!touched.has(row.indexAddress)) touched.set(row.indexAddress, new Set());
  for (const row of trades) add(row.indexAddress, row.user);
  for (const row of transfers) {
    // An Index touched only by a mint or burn of the zero address still needs its supply recomputed.
    if (!touched.has(row.indexAddress)) touched.set(row.indexAddress, new Set());
    add(row.indexAddress, row.from);
    add(row.indexAddress, row.to);
  }
  return touched;
}

/**
 * Deletes everything after `common` and recomputes what is left (db.md, "Reorg", points 2, 3 and 5).
 * Must run inside a transaction: it writes in many tables and must be all or nothing.
 * @param common The last block that the stored chain and the node agree on; it becomes the checkpoint.
 * @param allowancesAtCommon allowance(owner, spender) at `common` for every row of allowancesUpdatedAfter, by allowanceId:
 *   read over RPC before the transaction (no RPC call inside it, db.md "Reorg", point 1).
 * @param feedsAtCommon The feed each changed PriceFeed had at `common` (feedConfigsAt), with decimals read over RPC.
 * @param signatures The signatures to re-check (signaturesToCheckAfter) and getConfirmNonce at `common` by signature id.
 */
export async function rollbackAfter(
  db: Db,
  chainId: number,
  common: StoredBlock,
  allowancesAtCommon: ReadonlyMap<string, bigint> = new Map(),
  feedsAtCommon: readonly FeedConfig[] = [],
  signatures: { toCheck: readonly SignatureToCheck[]; nonces: ReadonlyMap<bigint, bigint> } = { toCheck: [], nonces: new Map() },
): Promise<RollbackSummary> {
  // First statement: the deletes below lock TransferCost rows, and the recompute takes this lock at the end. Taken late,
  // an API write holding it and waiting on one of those rows would deadlock with us (db.md, "Costo delle posizioni").
  await lockPersonalCosts(db, [chainId]);
  const after = { chainId, blockNumber: { gt: common.number } };
  const touched = await touchedAfter(db, chainId, common.number);
  // Read now: the ids come from the Timelock events after the common block, which the cut of RawEvent removes.
  const timelockOperations = await operationsTouchedAfter(db, chainId, common.number);

  const trades = await db.trade.deleteMany({ where: after });
  const shareTransfers = await db.shareTransfer.deleteMany({ where: after });
  // First, with the other event tables: everything below that reads RawEvent (weights, allowances, roles, feeds)
  // must see only the events up to the common block.
  const rawEvents = await db.rawEvent.deleteMany({ where: after });
  const rebalances = await db.rebalance.deleteMany({ where: after });
  const indexActionLogs = await db.indexActionLog.deleteMany({ where: after });
  const weightProposals = await db.weightProposal.deleteMany({ where: after });
  const feeCollections = await db.feeCollection.deleteMany({ where: after });
  // The proposals that survive but were closed (or expired) in a cancelled block: open again. Their Index recomputes its weights.
  const reopened = await reopenWeightProposalsAfter(db, chainId, common);
  for (const index of reopened.indexes) if (!touched.has(index)) touched.set(index, new Set());
  const pricePoints = await db.pricePoint.deleteMany({ where: after });
  const navSnapshots = await db.navSnapshot.deleteMany({ where: after });
  const priceFeedProposals = await db.priceFeedProposal.deleteMany({ where: after });
  const priceFeedProposalsReopened = await reopenPriceFeedProposalsAfter(db, chainId, common);
  // After PricePoint: last* goes back to the last round left of each feed.
  const priceFeeds = await rollbackPriceFeeds(db, chainId, common.number, feedsAtCommon);
  // After RawEvent was cut: the role events left are those up to the common block.
  const roleMembers = await rebuildRoleMembers(db, chainId);
  const multisig = await rollbackMultisig(db, chainId, common, signatures.toCheck, signatures.nonces);
  const proxyUpgrades = await db.proxyUpgrade.deleteMany({ where: after });
  // PRICE_FEED_STALE carries the block in which the feed was first seen stale, so it goes with the others.
  const notifications = await db.notification.deleteMany({ where: after });
  // After the MultiSig rollback and the delete: the closures made by cancelled confirmations and executions undone.
  const multisigNotificationsReopened = await reopenMultisigNotifications(db, chainId);
  const timelock = await rebuildTimelock(db, chainId, timelockOperations);
  const blocks = await db.block.deleteMany({ where: { chainId, number: { gt: common.number } } });
  // The Index created in a cancelled block, and with it (cascade) every row that refers to it.
  const indexes = await db.index.deleteMany({ where: { chainId, createdBlock: { gt: common.number } } });
  // Left in Contract, the getLogs filter would keep listening to a contract born in a block that no longer exists.
  const contracts = await db.contract.deleteMany({ where: { chainId, startBlock: { gt: common.number } } });
  // Token rows exist only because an IndexCreated named the asset: a replay would not write those of a deleted Index.
  const assets = await db.index.findMany({ where: { chainId }, select: { asset0: true, asset1: true } });
  const kept = [...new Set(assets.flatMap((row) => [row.asset0, row.asset1]))];
  const tokens = await db.token.deleteMany({ where: { chainId, address: { notIn: kept } } });

  let recomputedIndexes = 0;
  for (const [index, users] of touched) {
    if (!(await recomputeIndexState(db, chainId, index, [...users]))) continue;
    recomputedIndexes++;
    // The personal cost of the groups of the touched users (db.md, "Costo delle posizioni": recomputed after a reorg).
    // TransferCost rows of deleted transfers went with them (cascade), PositionCost rows with deleted positions.
    await recomputeCostsOfUsers(db, chainId, index, users);
  }
  // After the cut of RawEvent and ShareTransfer: the last Approval and Transfer left are those up to the common block.
  const allowances = await recomputeAllowancesAfter(db, chainId, common.number, allowancesAtCommon);

  await setCheckpoint(db, chainId, { blockNumber: common.number, blockHash: common.hash });
  return {
    blocks: blocks.count,
    rawEvents: rawEvents.count,
    trades: trades.count,
    shareTransfers: shareTransfers.count,
    rebalances: rebalances.count,
    indexActionLogs: indexActionLogs.count,
    weightProposals: weightProposals.count,
    feeCollections: feeCollections.count,
    weightProposalsReopened: reopened.reopened + reopened.unexpired,
    pricePoints: pricePoints.count,
    navSnapshots: navSnapshots.count,
    priceFeedProposals: priceFeedProposals.count,
    priceFeedProposalsReopened,
    priceFeedsDeleted: priceFeeds.deleted,
    priceFeedsRestored: priceFeeds.restored,
    roleMembers,
    multisigTransactions: multisig.transactions,
    multisigUnexecuted: multisig.unexecuted,
    multisigConfirmations: multisig.confirmations,
    multisigSignaturesRestored: multisig.signaturesRestored,
    proxyUpgrades: proxyUpgrades.count,
    notifications: notifications.count,
    multisigNotificationsReopened,
    timelockOperations: timelock.operations,
    indexes: indexes.count,
    contracts: contracts.count,
    tokens: tokens.count,
    recomputedIndexes,
    allowancesRewritten: allowances.rewritten,
    allowancesDeleted: allowances.deleted,
  };
}
