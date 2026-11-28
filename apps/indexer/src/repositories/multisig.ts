// The MultiSig tables (db.md, "Evento → tabella", "Firme del MultiSig", "Reorg" points 2 and 4; roadmap step 15):
// MultisigWallet (one row per wallet, from MultiSigInitialized), MultisigTransaction (one per proposal), the current
// state MultisigConfirmation (one per owner and proposal), and the status of MultisigSignature, whose rows the API
// writes (off-chain signatures) and the indexer only moves between VALID, USED, INVALIDATED and ARCHIVED.
import { SignatureStatus } from "@oam/db";
import type { StoredBlock } from "./blocks.js";
import type { Db } from "./db.js";

const key = (chainId: number, wallet: string, txId: bigint) => ({ chainId, wallet: wallet.toLowerCase(), txId: txId.toString() });

/** MultiSigInitialized: the wallet with its owners and threshold. @returns true if inserted. */
export async function insertMultisigWallet(db: Db, chainId: number, wallet: string, owners: readonly string[], required: number, blockNumber: bigint): Promise<boolean> {
  const { count } = await db.multisigWallet.createMany({
    data: [{ chainId, address: wallet.toLowerCase(), owners: owners.map((o) => o.toLowerCase()), requiredConfirmations: required, createdBlock: blockNumber }],
    skipDuplicates: true,
  });
  return count === 1;
}

export async function multisigWalletExists(db: Db, chainId: number, wallet: string): Promise<boolean> {
  return (await db.multisigWallet.count({ where: { chainId, address: wallet.toLowerCase() } })) === 1;
}

export type SubmittedTransaction = {
  chainId: number;
  wallet: string;
  txId: bigint;
  proposer: string;
  target: string;
  /** Wei. */
  value: bigint;
  data: string;
  blockNumber: bigint;
  txHash: string;
  logIndex: number;
  timestamp: Date;
};

/** TransactionSubmitted: a new proposal, no confirmation yet. @returns true if inserted. */
export async function insertMultisigTransaction(db: Db, input: SubmittedTransaction): Promise<boolean> {
  const { count } = await db.multisigTransaction.createMany({
    data: [
      {
        ...key(input.chainId, input.wallet, input.txId),
        proposer: input.proposer.toLowerCase(),
        target: input.target.toLowerCase(),
        value: input.value.toString(),
        data: input.data.toLowerCase(),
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

export async function multisigTransactionExists(db: Db, chainId: number, wallet: string, txId: bigint): Promise<boolean> {
  return (await db.multisigTransaction.count({ where: key(chainId, wallet, txId) })) === 1;
}

/** MultisigTransaction.confirmations as the number of active confirmations: an absolute count, never an increment. */
async function countConfirmations(db: Db, chainId: number, wallet: string, txId: bigint): Promise<void> {
  const k = key(chainId, wallet, txId);
  const active = await db.multisigConfirmation.count({ where: { ...k, active: true } });
  await db.multisigTransaction.updateMany({ where: k, data: { confirmations: active } });
}

type At = { blockNumber: bigint; txHash: string };

/** TransactionConfirmed: the owner's confirmation is active (again, after a revoke), and the count follows. */
export async function confirmMultisigTransaction(db: Db, chainId: number, wallet: string, txId: bigint, owner: string, at: At): Promise<void> {
  const k = { ...key(chainId, wallet, txId), owner: owner.toLowerCase() };
  const values = { active: true, confirmedBlock: at.blockNumber, confirmedTxHash: at.txHash.toLowerCase(), revokedBlock: null, revokedTxHash: null };
  await db.multisigConfirmation.upsert({ where: { chainId_wallet_txId_owner: k }, create: { ...k, ...values }, update: values });
  await countConfirmations(db, chainId, wallet, txId);
}

/** ConfirmationRevoked: the owner's confirmation is no longer active, and the count follows. */
export async function revokeMultisigConfirmation(db: Db, chainId: number, wallet: string, txId: bigint, owner: string, at: At): Promise<void> {
  const k = { ...key(chainId, wallet, txId), owner: owner.toLowerCase() };
  await db.multisigConfirmation.updateMany({ where: k, data: { active: false, revokedBlock: at.blockNumber, revokedTxHash: at.txHash.toLowerCase() } });
  await countConfirmations(db, chainId, wallet, txId);
}

/** TransactionExecuted: the proposal is executed, by whom and where. */
export async function executeMultisigTransaction(db: Db, chainId: number, wallet: string, txId: bigint, executor: string, at: At & { timestamp: Date }): Promise<void> {
  await db.multisigTransaction.updateMany({
    where: key(chainId, wallet, txId),
    data: { executed: true, executor: executor.toLowerCase(), executedBlock: at.blockNumber, executedTxHash: at.txHash.toLowerCase(), executedAt: at.timestamp },
  });
}

/** The VALID signature of `signer` for a proposal, if the API stored one. */
export async function validSignatureOf(db: Db, chainId: number, wallet: string, txId: bigint, signer: string): Promise<{ id: bigint; nonce: bigint } | null> {
  const row = await db.multisigSignature.findFirst({
    where: { ...key(chainId, wallet, txId), signer: signer.toLowerCase(), status: SignatureStatus.VALID },
    select: { id: true, nonce: true },
  });
  return row === null ? null : { id: row.id, nonce: BigInt(row.nonce.toFixed()) };
}

export async function setSignatureStatus(db: Db, id: bigint, status: SignatureStatus, usedTxHash: string | null): Promise<void> {
  await db.multisigSignature.update({ where: { id }, data: { status, usedTxHash: usedTxHash?.toLowerCase() ?? null } });
}

/** ConfirmationRevoked: the owner's VALID signatures on the proposal are INVALIDATED (the revoke moved the nonce). */
export async function invalidateSignaturesOf(db: Db, chainId: number, wallet: string, txId: bigint, owner: string): Promise<void> {
  await db.multisigSignature.updateMany({ where: { ...key(chainId, wallet, txId), signer: owner.toLowerCase(), status: SignatureStatus.VALID }, data: { status: SignatureStatus.INVALIDATED } });
}

/** TransactionExecuted: the signatures still VALID on the proposal are ARCHIVED, nobody needs them any more. */
export async function archiveSignatures(db: Db, chainId: number, wallet: string, txId: bigint): Promise<void> {
  await db.multisigSignature.updateMany({ where: { ...key(chainId, wallet, txId), status: SignatureStatus.VALID }, data: { status: SignatureStatus.ARCHIVED } });
}

/** A proposal touched by the MultiSig events after a block, with the non-VALID signatures on it: what a rollback re-checks. */
export type SignatureToCheck = { id: bigint; wallet: string; txId: bigint; signer: string; nonce: bigint };

const MULTISIG_TX_EVENTS = ["TransactionSubmitted", "TransactionConfirmed", "ConfirmationRevoked", "TransactionExecuted"];

/**
 * The non-VALID signatures on the proposals that the MultiSig events after `blockNumber` touched. Read before a
 * rollback's transaction: the caller reads getConfirmNonce(txId, signer) at that block over RPC for each of them.
 */
export async function signaturesToCheckAfter(db: Db, chainId: number, blockNumber: bigint): Promise<SignatureToCheck[]> {
  const events = await db.rawEvent.findMany({ where: { chainId, eventName: { in: MULTISIG_TX_EVENTS }, blockNumber: { gt: blockNumber } }, select: { address: true, args: true } });
  const touched = new Map<string, { wallet: string; txId: bigint }>();
  for (const event of events) {
    const txId = BigInt((event.args as { txId: string }).txId);
    touched.set(`${event.address}:${txId}`, { wallet: event.address, txId });
  }
  const rows: SignatureToCheck[] = [];
  for (const { wallet, txId } of touched.values()) {
    const signatures = await db.multisigSignature.findMany({
      where: { ...key(chainId, wallet, txId), status: { not: SignatureStatus.VALID } },
      select: { id: true, signer: true, nonce: true },
    });
    for (const s of signatures) rows.push({ id: s.id, wallet, txId, signer: s.signer, nonce: BigInt(s.nonce.toFixed()) });
  }
  return rows;
}

/**
 * Rollback (db.md, "Reorg", points 2 and 4), after RawEvent was cut at `common`:
 * - MultisigWallet rows created after it go (with their children, cascade), MultisigTransaction rows submitted after it go,
 *   executions after it are undone;
 * - MultisigConfirmation is rebuilt from the TransactionConfirmed / ConfirmationRevoked left in RawEvent, and every
 *   proposal's confirmations counted again;
 * - a signature USED, INVALIDATED or ARCHIVED goes back to VALID when, at `common`, getConfirmNonce equals its nonce
 *   (`noncesAtCommon`, read over RPC before the transaction), the signer is not confirmed and the proposal is not executed.
 * @returns How many rows changed, for the rollback's summary.
 */
export async function rollbackMultisig(
  db: Db,
  chainId: number,
  common: StoredBlock,
  toCheck: readonly SignatureToCheck[],
  noncesAtCommon: ReadonlyMap<bigint, bigint>,
): Promise<{ transactions: number; unexecuted: number; confirmations: number; signaturesRestored: number }> {
  await db.multisigWallet.deleteMany({ where: { chainId, createdBlock: { gt: common.number } } });
  const transactions = await db.multisigTransaction.deleteMany({ where: { chainId, blockNumber: { gt: common.number } } });
  const unexecuted = await db.multisigTransaction.updateMany({
    where: { chainId, executedBlock: { gt: common.number } },
    data: { executed: false, executor: null, executedBlock: null, executedTxHash: null, executedAt: null },
  });

  await db.multisigConfirmation.deleteMany({ where: { chainId } });
  const events = await db.rawEvent.findMany({
    where: { chainId, eventName: { in: ["TransactionConfirmed", "ConfirmationRevoked"] } },
    orderBy: [{ blockNumber: "asc" }, { logIndex: "asc" }],
    select: { eventName: true, address: true, blockNumber: true, txHash: true, args: true },
  });
  const transactionsLeft = new Set((await db.multisigTransaction.findMany({ where: { chainId }, select: { wallet: true, txId: true } })).map((t) => `${t.wallet}:${t.txId.toFixed()}`));
  for (const event of events) {
    const args = event.args as { txId: string; owner: string };
    if (!transactionsLeft.has(`${event.address}:${args.txId}`)) continue;
    const k = { ...key(chainId, event.address, BigInt(args.txId)), owner: args.owner };
    if (event.eventName === "TransactionConfirmed") {
      const values = { active: true, confirmedBlock: event.blockNumber, confirmedTxHash: event.txHash, revokedBlock: null, revokedTxHash: null };
      await db.multisigConfirmation.upsert({ where: { chainId_wallet_txId_owner: k }, create: { ...k, ...values }, update: values });
    } else {
      await db.multisigConfirmation.updateMany({ where: k, data: { active: false, revokedBlock: event.blockNumber, revokedTxHash: event.txHash } });
    }
  }
  for (const t of await db.multisigTransaction.findMany({ where: { chainId }, select: { wallet: true, txId: true } })) {
    await countConfirmations(db, chainId, t.wallet, BigInt(t.txId.toFixed()));
  }
  const confirmations = await db.multisigConfirmation.count({ where: { chainId } });

  let signaturesRestored = 0;
  for (const s of toCheck) {
    const nonce = noncesAtCommon.get(s.id);
    if (nonce === undefined || nonce !== s.nonce) continue;
    const k = key(chainId, s.wallet, s.txId);
    const confirmed = await db.multisigConfirmation.count({ where: { ...k, owner: s.signer, active: true } });
    const executed = await db.multisigTransaction.count({ where: { ...k, executed: true } });
    if (confirmed > 0 || executed > 0) continue;
    await setSignatureStatus(db, s.id, SignatureStatus.VALID, null);
    signaturesRestored++;
  }
  return { transactions: transactions.count, unexecuted: unexecuted.count, confirmations, signaturesRestored };
}
