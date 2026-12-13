// WeightProposal: one row per WeightsUpdateProposed, closed by WeightsUpdated (EXECUTED) or WeightsUpdateCancelled
// (CANCELLED), or marked EXPIRED by the end of the block that passes expiresAt (db.md, "Expired proposals" and "Proposte
// sovrascritte"; roadmap step 11). At most one row per Index is open (PENDING or EXPIRED): the contract keeps one
// pending update. PriceFeedProposal (step 12) follows the same rules per asset, without closedBy (the schema has none).
import { ProposalStatus } from "@oam/db";
import type { StoredBlock } from "./blocks.js";
import type { Db } from "./db.js";
import type { EventLocation } from "./events.js";

/** WEIGHT_UPDATE_EXECUTION_WINDOW of contracts/src/ContractCodeConstants.sol: not in the event, so it lives here too. */
export const WEIGHT_UPDATE_EXECUTION_WINDOW_SECONDS = 3n * 24n * 60n * 60n;

const OPEN = [ProposalStatus.PENDING, ProposalStatus.EXPIRED];

export type WeightProposalInput = EventLocation & {
  oldWeight0: number;
  oldWeight1: number;
  newWeight0: number;
  newWeight1: number;
  /** Unix seconds, from the event. */
  executableAt: bigint;
  proposer: string | null;
};

const seconds = (value: bigint) => new Date(Number(value) * 1000);

/** Inserts a PENDING WeightProposal, skipping it when the same log is already stored. @returns true if inserted. */
export async function insertWeightProposal(db: Db, input: WeightProposalInput): Promise<boolean> {
  const { count } = await db.weightProposal.createMany({
    data: [
      {
        chainId: input.chainId,
        indexAddress: input.indexAddress.toLowerCase(),
        blockNumber: input.blockNumber,
        txHash: input.txHash.toLowerCase(),
        logIndex: input.logIndex,
        timestamp: input.timestamp,
        oldWeight0: input.oldWeight0,
        oldWeight1: input.oldWeight1,
        newWeight0: input.newWeight0,
        newWeight1: input.newWeight1,
        executableAt: seconds(input.executableAt),
        expiresAt: seconds(input.executableAt + WEIGHT_UPDATE_EXECUTION_WINDOW_SECONDS),
        status: ProposalStatus.PENDING,
        proposer: input.proposer?.toLowerCase() ?? null,
      },
    ],
    skipDuplicates: true,
  });
  return count === 1;
}

/** The open proposals of an Index (PENDING or EXPIRED), oldest first: one at most, unless an event was missed. */
export async function openWeightProposals(db: Db, chainId: number, indexAddress: string): Promise<{ id: bigint }[]> {
  return db.weightProposal.findMany({
    where: { chainId, indexAddress: indexAddress.toLowerCase(), status: { in: OPEN } },
    orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
    select: { id: true },
  });
}

export type ProposalClose = {
  status: typeof ProposalStatus.EXECUTED | typeof ProposalStatus.CANCELLED;
  closedBy: string | null;
  blockNumber: bigint;
  txHash: string;
  timestamp: Date;
  overwritten: boolean;
};

/** Closes a proposal: EXECUTED or CANCELLED with the closing transaction. */
export async function closeWeightProposal(db: Db, id: bigint, close: ProposalClose): Promise<void> {
  await db.weightProposal.update({
    where: { id },
    data: {
      status: close.status,
      closedBy: close.closedBy?.toLowerCase() ?? null,
      closedBlock: close.blockNumber,
      closedTxHash: close.txHash.toLowerCase(),
      closedAt: close.timestamp,
      overwritten: close.overwritten,
    },
  });
}

/**
 * End of block: the PENDING proposals of the chain whose expiresAt is before the block's timestamp become EXPIRED
 * (the contract refuses to execute when block.timestamp > executableAt + window). The block's timestamp, never the
 * server's clock, so a block processed again gives the same result.
 * @returns How many rows expired.
 */
export async function expireWeightProposals(db: Db, chainId: number, blockTimestamp: Date): Promise<number> {
  const { count } = await db.weightProposal.updateMany({
    where: { chainId, status: ProposalStatus.PENDING, expiresAt: { lt: blockTimestamp } },
    data: { status: ProposalStatus.EXPIRED },
  });
  return count;
}

/**
 * Rollback (db.md, "Reorg", point 2): after the rows proposed past `common` are deleted, the proposals closed past it
 * open again, PENDING or EXPIRED by their expiresAt against the common block's timestamp; the EXPIRED ones whose
 * expiresAt is not before that timestamp go back to PENDING (a later block expires them again).
 * @returns The Index addresses whose proposals changed, to recompute their weights.
 */
export async function reopenWeightProposalsAfter(db: Db, chainId: number, common: StoredBlock): Promise<{ reopened: number; unexpired: number; indexes: string[] }> {
  const closed = await db.weightProposal.findMany({ where: { chainId, closedBlock: { gt: common.number } }, select: { indexAddress: true } });
  const reset = { closedBy: null, closedBlock: null, closedTxHash: null, closedAt: null, overwritten: false };
  const expired = await db.weightProposal.updateMany({
    where: { chainId, closedBlock: { gt: common.number }, expiresAt: { lt: common.timestamp } },
    data: { ...reset, status: ProposalStatus.EXPIRED },
  });
  const pending = await db.weightProposal.updateMany({ where: { chainId, closedBlock: { gt: common.number } }, data: { ...reset, status: ProposalStatus.PENDING } });
  const unexpired = await db.weightProposal.updateMany({
    where: { chainId, status: ProposalStatus.EXPIRED, expiresAt: { gte: common.timestamp } },
    data: { status: ProposalStatus.PENDING },
  });
  return { reopened: expired.count + pending.count, unexpired: unexpired.count, indexes: [...new Set(closed.map((row) => row.indexAddress))] };
}

/** PRICE_FEED_UPDATE_EXECUTION_WINDOW of contracts/src/ContractCodeConstants.sol: not in the event, so it lives here too. */
export const PRICE_FEED_UPDATE_EXECUTION_WINDOW_SECONDS = 3n * 24n * 60n * 60n;

export type PriceFeedProposalInput = {
  chainId: number;
  asset: string;
  feed: string;
  maxDelay: number;
  /** Unix seconds, from the event. */
  executableAt: bigint;
  blockNumber: bigint;
  txHash: string;
  logIndex: number;
  timestamp: Date;
};

/** Inserts a PENDING PriceFeedProposal, skipping it when the same log is already stored. @returns true if inserted. */
export async function insertPriceFeedProposal(db: Db, input: PriceFeedProposalInput): Promise<boolean> {
  const { count } = await db.priceFeedProposal.createMany({
    data: [
      {
        chainId: input.chainId,
        asset: input.asset.toLowerCase(),
        feed: input.feed.toLowerCase(),
        maxDelay: input.maxDelay,
        executableAt: seconds(input.executableAt),
        expiresAt: seconds(input.executableAt + PRICE_FEED_UPDATE_EXECUTION_WINDOW_SECONDS),
        status: ProposalStatus.PENDING,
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

/** The open proposals of an asset (PENDING or EXPIRED), oldest first: one at most, unless an event was missed. */
export async function openPriceFeedProposals(db: Db, chainId: number, asset: string): Promise<{ id: bigint }[]> {
  return db.priceFeedProposal.findMany({
    where: { chainId, asset: asset.toLowerCase(), status: { in: OPEN } },
    orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
    select: { id: true },
  });
}

/** Closes a feed proposal: EXECUTED or CANCELLED with the closing transaction. */
export async function closePriceFeedProposal(db: Db, id: bigint, close: Omit<ProposalClose, "closedBy">): Promise<void> {
  await db.priceFeedProposal.update({
    where: { id },
    data: { status: close.status, closedBlock: close.blockNumber, closedTxHash: close.txHash.toLowerCase(), closedAt: close.timestamp, overwritten: close.overwritten },
  });
}

/** End of block, as expireWeightProposals: PENDING feed proposals past expiresAt at the block's timestamp become EXPIRED. */
export async function expirePriceFeedProposals(db: Db, chainId: number, blockTimestamp: Date): Promise<number> {
  const { count } = await db.priceFeedProposal.updateMany({
    where: { chainId, status: ProposalStatus.PENDING, expiresAt: { lt: blockTimestamp } },
    data: { status: ProposalStatus.EXPIRED },
  });
  return count;
}

/** Rollback, as reopenWeightProposalsAfter, for the feed proposals. @returns How many rows changed. */
export async function reopenPriceFeedProposalsAfter(db: Db, chainId: number, common: StoredBlock): Promise<number> {
  const reset = { closedBlock: null, closedTxHash: null, closedAt: null, overwritten: false };
  const expired = await db.priceFeedProposal.updateMany({
    where: { chainId, closedBlock: { gt: common.number }, expiresAt: { lt: common.timestamp } },
    data: { ...reset, status: ProposalStatus.EXPIRED },
  });
  const pending = await db.priceFeedProposal.updateMany({ where: { chainId, closedBlock: { gt: common.number } }, data: { ...reset, status: ProposalStatus.PENDING } });
  const unexpired = await db.priceFeedProposal.updateMany({
    where: { chainId, status: ProposalStatus.EXPIRED, expiresAt: { gte: common.timestamp } },
    data: { status: ProposalStatus.PENDING },
  });
  return expired.count + pending.count + unexpired.count;
}
