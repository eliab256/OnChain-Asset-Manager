// Handlers of the MultiSigWallet events (roadmap step 15; db.md, "Evento → tabella", "Firme del MultiSig"). The proposal
// rows are inserted with skipDuplicates; confirmations, revokes and executions change current state (and the status of
// the API's signatures), so those handlers write only on a block written for the first time (blockIsNew).
import { multiSigWalletAbi } from "@oam/abi";
import { ContractKind, SignatureStatus } from "@oam/db";
import { readContractAt } from "../chain/reads.js";
import { logContext, recordIndexerError } from "../repositories/errors.js";
import {
  archiveSignatures,
  confirmMultisigTransaction,
  executeMultisigTransaction,
  insertMultisigTransaction,
  insertMultisigWallet,
  invalidateSignaturesOf,
  multisigTransactionExists,
  multisigWalletExists,
  revokeMultisigConfirmation,
  setSignatureStatus,
  validSignatureOf,
} from "../repositories/multisig.js";
import { closeMultisigNotifications } from "../repositories/notifications.js";
import { notifyFromLog } from "./common.js";
import type { Handler, HandlerContext } from "./types.js";

const KINDS = [ContractKind.MULTISIG_WALLET];

type TxContext =
  | HandlerContext<"TransactionSubmitted">
  | HandlerContext<"TransactionConfirmed">
  | HandlerContext<"ConfirmationRevoked">
  | HandlerContext<"TransactionExecuted">;

/**
 * The proposal (or, for TransactionSubmitted, the wallet) must exist: a foreign key would make the block fail. Without
 * it an event was missed: an IndexerError row, and the event is skipped.
 */
async function requireRow(context: TxContext, exists: boolean, what: string): Promise<boolean> {
  if (exists) return true;
  const { db, chainId, block, log } = context;
  await recordIndexerError(db, {
    chainId,
    blockNumber: block.number,
    kind: what === "Wallet" ? "unknownMultisigWallet" : "unknownMultisigTransaction",
    context: logContext(log, log.address, "txId", log.args.txId),
    message: `${log.eventName} but the ${what} is not in the DB: an earlier event is missing`,
  });
  return false;
}

/**
 * MULTISIG_TO_SIGN (TransactionSubmitted) or MULTISIG_READY (the TransactionConfirmed that brings the count to the
 * threshold) to every owner of the wallet, the proposer included: submitTransaction does not confirm.
 */
async function notifyOwners(
  context: HandlerContext<"TransactionSubmitted"> | HandlerContext<"TransactionConfirmed">,
  type: "MULTISIG_TO_SIGN" | "MULTISIG_READY",
): Promise<void> {
  const { db, chainId, log } = context;
  const wallet = await db.multisigWallet.findUnique({ where: { chainId_address: { chainId, address: log.address.toLowerCase() } }, select: { owners: true, requiredConfirmations: true } });
  const proposal = await db.multisigTransaction.findUnique({
    where: { chainId_wallet_txId: { chainId, wallet: log.address.toLowerCase(), txId: log.args.txId.toString() } },
    select: { target: true, confirmations: true },
  });
  if (wallet === null || proposal === null) return;
  await notifyFromLog(context, wallet.owners, null, {
    type,
    multisig: log.address.toLowerCase(),
    txId: log.args.txId.toString(),
    target: proposal.target,
    confirmations: proposal.confirmations,
    required: wallet.requiredConfirmations,
  });
}

/** True when the proposal, not executed, has now exactly the wallet's required confirmations. */
async function reachesThreshold(context: HandlerContext<"TransactionConfirmed">): Promise<boolean> {
  const { db, chainId, log } = context;
  const wallet = await db.multisigWallet.findUnique({ where: { chainId_address: { chainId, address: log.address.toLowerCase() } }, select: { requiredConfirmations: true } });
  const proposal = await db.multisigTransaction.findUnique({
    where: { chainId_wallet_txId: { chainId, wallet: log.address.toLowerCase(), txId: log.args.txId.toString() } },
    select: { confirmations: true, executed: true },
  });
  return wallet !== null && proposal !== null && !proposal.executed && proposal.confirmations === wallet.requiredConfirmations;
}

/** MultiSigInitialized (constructor): the wallet with its owners and threshold. */
export const multiSigInitialized: Handler<"MultiSigInitialized"> = {
  kinds: KINDS,
  async handle({ db, chainId, block, log }) {
    await insertMultisigWallet(db, chainId, log.address, log.args.owners, Number(log.args.requiredConfirmations), block.number);
    return undefined;
  },
};

/** TransactionSubmitted: a proposal with target, value and calldata, no confirmation yet. */
export const transactionSubmitted: Handler<"TransactionSubmitted"> = {
  kinds: KINDS,
  async handle(context) {
    const { db, chainId, block, log } = context;
    if (!(await requireRow(context, await multisigWalletExists(db, chainId, log.address), "Wallet"))) return undefined;
    const { txId, proposer, target, value, data } = log.args;
    await insertMultisigTransaction(db, { chainId, wallet: log.address, txId, proposer, target, value, data, blockNumber: block.number, txHash: log.txHash, logIndex: log.logIndex, timestamp: block.timestamp });
    await notifyOwners(context, "MULTISIG_TO_SIGN");
    return undefined;
  },
};

/**
 * TransactionConfirmed: the owner's confirmation is active and the count follows. The event is the same for
 * confirmTransaction and confirmTransactionWithSig; if the owner has a VALID signature stored by the API, the nonce read
 * at the block tells them apart: grown past the signature's nonce, the signature was used (USED, with this tx); equal,
 * the owner confirmed directly and the signature is no longer needed (INVALIDATED). The read works through a multicall
 * or a relayer too, where the tx input would say nothing.
 */
export const transactionConfirmed: Handler<"TransactionConfirmed"> = {
  kinds: KINDS,
  async handle(context) {
    const { db, chainId, client, block, log, blockIsNew } = context;
    if (!blockIsNew) return undefined;
    const { txId, owner } = log.args;
    if (!(await requireRow(context, await multisigTransactionExists(db, chainId, log.address, txId), "Transaction"))) return undefined;
    await confirmMultisigTransaction(db, chainId, log.address, txId, owner, { blockNumber: block.number, txHash: log.txHash });
    await closeMultisigNotifications(db, chainId, log.address, txId);
    // Exactly at the threshold: a confirmation after a revoke that brings the count back to it notifies again, with its own key.
    if (await reachesThreshold(context)) await notifyOwners(context, "MULTISIG_READY");
    const signature = await validSignatureOf(db, chainId, log.address, txId, owner);
    if (signature === null) return undefined;
    const nonce = await readContractAt(client, { address: log.address, abi: multiSigWalletAbi, functionName: "getConfirmNonce", args: [txId, owner], blockNumber: block.number });
    if (nonce > signature.nonce) await setSignatureStatus(db, signature.id, SignatureStatus.USED, log.txHash);
    else await setSignatureStatus(db, signature.id, SignatureStatus.INVALIDATED, null);
    return undefined;
  },
};

/** ConfirmationRevoked: the confirmation is no longer active, the count follows, and the owner's VALID signatures on the proposal are INVALIDATED. */
export const confirmationRevoked: Handler<"ConfirmationRevoked"> = {
  kinds: KINDS,
  async handle(context) {
    const { db, chainId, block, log, blockIsNew } = context;
    if (!blockIsNew) return undefined;
    const { txId, owner } = log.args;
    if (!(await requireRow(context, await multisigTransactionExists(db, chainId, log.address, txId), "Transaction"))) return undefined;
    await revokeMultisigConfirmation(db, chainId, log.address, txId, owner, { blockNumber: block.number, txHash: log.txHash });
    await invalidateSignaturesOf(db, chainId, log.address, txId, owner);
    return undefined;
  },
};

/** TransactionExecuted: the proposal is executed, and the signatures still VALID on it are ARCHIVED. */
export const transactionExecuted: Handler<"TransactionExecuted"> = {
  kinds: KINDS,
  async handle(context) {
    const { db, chainId, block, log, blockIsNew } = context;
    if (!blockIsNew) return undefined;
    const { txId, executor } = log.args;
    if (!(await requireRow(context, await multisigTransactionExists(db, chainId, log.address, txId), "Transaction"))) return undefined;
    await executeMultisigTransaction(db, chainId, log.address, txId, executor, { blockNumber: block.number, txHash: log.txHash, timestamp: block.timestamp });
    await archiveSignatures(db, chainId, log.address, txId);
    await closeMultisigNotifications(db, chainId, log.address, txId);
    return undefined;
  },
};
