// Notification: one row per recipient wallet, written by the handler of the event that causes it, in the transaction
// of the block (db.md, "Notifications"). Unique on (chainId, recipient, type, dedupKey): a block processed again writes
// nothing new, so the handlers call insertNotifications without checking whether their event row was new.
import type { NotificationPayload, NotificationType } from "@oam/db";
import type { Db } from "./db.js";

export type NotificationInput = {
  chainId: number;
  /** Wallets to notify; duplicates and case are normalised here. */
  recipients: readonly string[];
  /** The Index the notification is about; null when it covers several (a feed, an upgrade) or none (the MultiSig). */
  indexAddress: string | null;
  payload: NotificationPayload;
  /** "<txHash>:<logIndex>" of the source log, "stale:<feed>:<lastUpdatedAt>" for PRICE_FEED_STALE. */
  dedupKey: string;
  blockNumber: bigint;
  /** Null for PRICE_FEED_STALE, which has no log. */
  txHash: string | null;
};

/** The dedupKey of a notification caused by a log. */
export const logDedupKey = (txHash: string, logIndex: number): string => `${txHash.toLowerCase()}:${logIndex}`;

/**
 * Inserts one notification per recipient, skipping those already stored.
 * @returns The number of rows inserted.
 */
export async function insertNotifications(db: Db, input: NotificationInput): Promise<number> {
  const recipients = [...new Set(input.recipients.map((address) => address.toLowerCase()))];
  if (recipients.length === 0) return 0;
  const type: NotificationType = input.payload.type;
  const { count } = await db.notification.createMany({
    data: recipients.map((recipient) => ({
      chainId: input.chainId,
      recipient,
      type,
      indexAddress: input.indexAddress?.toLowerCase() ?? null,
      payload: input.payload,
      dedupKey: input.dedupKey,
      blockNumber: input.blockNumber,
      txHash: input.txHash?.toLowerCase() ?? null,
    })),
    skipDuplicates: true,
  });
  return count;
}

/**
 * The holders of the given Indexes, or of every Index of the chain with "all": the wallets with Position.balance > 0
 * now, in the transaction of the block, so at the point of the log being applied (db.md, "Notifications", "Holders").
 * @returns Distinct wallets, lowercase, sorted.
 */
export async function holdersOf(db: Db, chainId: number, indexes: readonly string[] | "all"): Promise<string[]> {
  if (indexes !== "all" && indexes.length === 0) return [];
  const rows = await db.position.findMany({
    where: {
      chainId,
      balance: { gt: 0 },
      ...(indexes === "all" ? {} : { indexAddress: { in: indexes.map((address) => address.toLowerCase()) } }),
    },
    select: { user: true },
    distinct: ["user"],
    orderBy: { user: "asc" },
  });
  return rows.map((row) => row.user);
}

/**
 * The holders touched by a price feed of `asset` (PRICE_FEED_PROPOSED, PRICE_FEED_STALE): those of the Indexes with the
 * asset as asset0 or asset1, or of every Index when the asset is USDC, whose price every mint and redeem reads but which
 * is never asset0 or asset1 (db.md, "Notifications", "USDC feed").
 * @param usdc USDC of the deployment (config.usdc of deployments/<chainId>.json), null on a chain without one.
 */
export async function holdersOfAsset(db: Db, chainId: number, asset: string, usdc: string | null): Promise<string[]> {
  const address = asset.toLowerCase();
  if (usdc !== null && address === usdc.toLowerCase()) return holdersOf(db, chainId, "all");
  const indexes = await db.index.findMany({ where: { chainId, OR: [{ asset0: address }, { asset1: address }] }, select: { address: true } });
  return holdersOf(db, chainId, indexes.map((row) => row.address));
}

const MULTISIG_TYPES = ["MULTISIG_TO_SIGN", "MULTISIG_READY"] as const satisfies readonly NotificationType[];

/** The notifications of one MultiSig proposal, found by the multisig and txId of their payload. */
const ofProposal = (chainId: number, wallet: string, txId: bigint) => ({
  chainId,
  AND: [{ payload: { path: ["multisig"], equals: wallet.toLowerCase() } }, { payload: { path: ["txId"], equals: txId.toString() } }],
});

/**
 * Closes (read = true) the MultiSig notifications that the state of the proposal makes useless (db.md, "Notifications",
 * "Closing the MultiSig notifications"): once executed, every MULTISIG_TO_SIGN and MULTISIG_READY of it; before,
 * the MULTISIG_TO_SIGN of the owners with an active confirmation. readAt stays null: it is the time a person read the
 * notification (the API sets it), and null with read = true marks a row closed by the indexer, which a rollback may
 * open again (reopenMultisigNotifications). Only rows still unread are touched.
 */
export async function closeMultisigNotifications(db: Db, chainId: number, wallet: string, txId: bigint): Promise<number> {
  const proposal = await db.multisigTransaction.findUnique({
    where: { chainId_wallet_txId: { chainId, wallet: wallet.toLowerCase(), txId: txId.toString() } },
    select: { executed: true },
  });
  if (proposal === null) return 0;
  if (proposal.executed) {
    const { count } = await db.notification.updateMany({ where: { ...ofProposal(chainId, wallet, txId), type: { in: [...MULTISIG_TYPES] }, read: false }, data: { read: true } });
    return count;
  }
  const confirmed = await db.multisigConfirmation.findMany({
    where: { chainId, wallet: wallet.toLowerCase(), txId: txId.toString(), active: true },
    select: { owner: true },
  });
  if (confirmed.length === 0) return 0;
  const { count } = await db.notification.updateMany({
    where: { ...ofProposal(chainId, wallet, txId), type: "MULTISIG_TO_SIGN", recipient: { in: confirmed.map((row) => row.owner) }, read: false },
    data: { read: true },
  });
  return count;
}

/**
 * After a rollback: the MultiSig notifications closed by the indexer (read = true, readAt null) open again, and every
 * proposal left closes them again from its state after the rollback. A row read by a person (readAt set) stays read.
 * @returns The rows open again once the proposals left closed theirs, for the rollback's summary.
 */
export async function reopenMultisigNotifications(db: Db, chainId: number): Promise<number> {
  const { count } = await db.notification.updateMany({ where: { chainId, type: { in: [...MULTISIG_TYPES] }, read: true, readAt: null }, data: { read: false } });
  if (count === 0) return 0;
  const proposals = await db.multisigTransaction.findMany({ where: { chainId }, select: { wallet: true, txId: true } });
  let closed = 0;
  for (const proposal of proposals) closed += await closeMultisigNotifications(db, chainId, proposal.wallet, BigInt(proposal.txId.toFixed()));
  return count - closed;
}
