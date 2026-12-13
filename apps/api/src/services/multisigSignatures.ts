// Off-chain confirmations of the MultiSig (api.md §11; roadmap step 13; db.md, "MultiSig signatures"). Anyone may send
// a signature: the filter is the signature itself, recovered by ECDSA (the owners are EOAs only). Checks that cost
// nothing come first, the chain last: getConfirmNonce and getConfirmDigest are read at the indexer's checkpoint, so the
// signature's status stays coherent with what the indexer has seen, and the row is written under the chain's lock
// shared with the indexer, after a check of the events indexed meanwhile.
import type { SupportedChainId } from "@oam/abi";
import { lockPersonalCosts, type Prisma, type PrismaClient } from "@oam/db";
import { MultiSigCalls, normalizeConfirmSignature } from "@oam/sdk";
import { BaseError, ContractFunctionRevertedError, recoverAddress, type Address, type Hex } from "viem";
import type { ChainClient } from "../chain.js";
import { ApiError } from "../http/problem.js";
import { blockReadCache, checkpointOf } from "./blockReadCache.js";
import { describeTransactions, multisigOf } from "./governance.js";

const TX_EVENTS = ["TransactionConfirmed", "ConfirmationRevoked", "TransactionExecuted"];

const SIGNATURE_FIELDS = { signer: true, signature: true, nonce: true, digest: true, submittedAt: true, updatedAt: true } as const;

/** The proposal `txId` of the chain's MultiSig, or 404 MULTISIG_TX_NOT_FOUND. */
async function proposalOf(prisma: PrismaClient, chainId: SupportedChainId, txId: bigint) {
  const multisig = await multisigOf(prisma, chainId);
  const proposal = await prisma.multisigTransaction.findUnique({
    where: { chainId_wallet_txId: { chainId, wallet: multisig.address, txId: txId.toString() } },
    select: { executed: true },
  });
  if (proposal === null) throw new ApiError("MULTISIG_TX_NOT_FOUND", `No MultiSig transaction ${txId} on chain ${chainId}`);
  return { multisig, proposal };
}

const lowerOf = (value: unknown): string => (typeof value === "string" ? value.toLowerCase() : "");

/**
 * Under the chain's lock: the events of the proposal indexed after `checkedBlock` must not make the signature useless
 * or stale. A checkpoint that went back below it (a reorg) answers 503, to send again.
 */
async function checkIndexedMeanwhile(tx: Prisma.TransactionClient, chainId: number, wallet: string, txId: bigint, signer: string, checkedBlock: bigint): Promise<void> {
  const checkpoint = await tx.checkpoint.findUnique({ where: { chainId }, select: { lastBlockNumber: true } });
  const now = checkpoint?.lastBlockNumber ?? null;
  if (now === null || now < checkedBlock) throw new ApiError("RPC_UNAVAILABLE", "The chain reorganized while the signature was checked: send it again");
  if (now === checkedBlock) return;
  const events = await tx.rawEvent.findMany({
    where: { chainId, address: wallet, eventName: { in: TX_EVENTS }, blockNumber: { gt: checkedBlock }, args: { path: ["txId"], equals: txId.toString() } },
    select: { eventName: true, args: true },
  });
  if (events.some((event) => event.eventName === "TransactionExecuted")) throw new ApiError("MULTISIG_TX_EXECUTED", `MultiSig transaction ${txId} was executed`);
  const ofSigner = events.filter((event) => lowerOf((event.args as Record<string, unknown> | null)?.["owner"]) === signer);
  if (ofSigner.length === 0) return;
  const active = await tx.multisigConfirmation.findFirst({ where: { chainId, wallet, txId: txId.toString(), owner: signer, active: true }, select: { owner: true } });
  if (active !== null) throw new ApiError("ALREADY_CONFIRMED", `${signer} has already confirmed MultiSig transaction ${txId}`);
  throw new ApiError("INVALID_SIGNATURE", `${signer} revoked a confirmation of MultiSig transaction ${txId} meanwhile: the nonce changed, sign again`);
}

/**
 * Checks and stores an owner's EIP-712 confirmation (docs/apis.md, submitMultisigSignature). One per (txId, signer): a new
 * one replaces the old. Closes the signer's MULTISIG_TO_SIGN of the proposal in the same transaction.
 * @param signer Lowercase.
 * @throws ApiError INVALID_SIGNATURE, MULTISIG_TX_NOT_FOUND, MULTISIG_TX_EXECUTED, ALREADY_CONFIRMED, RPC_UNAVAILABLE.
 */
export async function submitMultisigSignature(prisma: PrismaClient, client: ChainClient | undefined, chainId: SupportedChainId, txId: bigint, signer: string, rawSignature: Hex, now: Date) {
  // 1. The form of the signature, as ECDSA.recover of the contract wants it (v 27 / 28, low s).
  let signature: Hex;
  try {
    signature = normalizeConfirmSignature(rawSignature).toLowerCase() as Hex;
  } catch {
    throw new ApiError("INVALID_SIGNATURE", "The signature is not one the MultiSig accepts (v must be 27 or 28, s in the lower half of the curve order)");
  }

  // 2. The DB: proposal, owner, confirmation. Nothing here costs an RPC call.
  const checkpoint = await checkpointOf(prisma, chainId);
  const { multisig, proposal } = await proposalOf(prisma, chainId, txId);
  if (proposal.executed) throw new ApiError("MULTISIG_TX_EXECUTED", `MultiSig transaction ${txId} was executed`);
  if (!multisig.owners.includes(signer)) throw new ApiError("INVALID_SIGNATURE", `${signer} is not an owner of the MultiSig`);
  const confirmed = await prisma.multisigConfirmation.findFirst({ where: { chainId, wallet: multisig.address, txId: txId.toString(), owner: signer, active: true }, select: { owner: true } });
  if (confirmed !== null) throw new ApiError("ALREADY_CONFIRMED", `${signer} has already confirmed MultiSig transaction ${txId}`);
  if (checkpoint === null) throw new ApiError("MULTISIG_TX_NOT_FOUND", `No MultiSig transaction ${txId} on chain ${chainId}`);
  const checkedBlock = checkpoint.number;

  // 3. The chain, last: the nonce and the digest the contract has at the indexer's checkpoint.
  if (client === undefined) throw new ApiError("RPC_UNAVAILABLE", `No RPC for chain ${chainId}: the signature cannot be checked`);
  const params = { multiSig: multisig.address as Address, txId };
  let nonce: bigint;
  let digest: Hex;
  try {
    // Cached per block (api.md §11): a forged signature with a real owner costs the two reads once per block.
    [nonce, digest] = await blockReadCache.get(chainId, checkpoint, `confirm:${multisig.address}:${txId}:${signer}`, () =>
      Promise.all([
        client.readContract({ ...MultiSigCalls.confirmNonceRead({ ...params, owner: signer as Address }), blockNumber: checkedBlock }),
        client.readContract({ ...MultiSigCalls.confirmDigestRead({ ...params, signer: signer as Address }), blockNumber: checkedBlock }),
      ]),
    );
  } catch (error) {
    // A revert is not an RPC down: the proposal of the DB does not exist on chain at that block, so DB and chain
    // disagree. A plain Error answers 500 with the cause in the log.
    if (error instanceof BaseError && error.walk((e) => e instanceof ContractFunctionRevertedError) !== null) {
      throw new Error(`MultiSig transaction ${txId}: the contract reverted at block ${checkedBlock}, the DB and the chain disagree`, { cause: error });
    }
    throw new ApiError("RPC_UNAVAILABLE", `The RPC did not answer, or no longer has the state of block ${checkedBlock}: the signature cannot be checked`);
  }
  let recovered: string;
  try {
    recovered = (await recoverAddress({ hash: digest, signature })).toLowerCase();
  } catch {
    recovered = "";
  }
  if (recovered !== signer) {
    throw new ApiError(
      "INVALID_SIGNATURE",
      `The signature is not ${signer}'s confirmation of MultiSig transaction ${txId} with nonce ${nonce} (block ${checkedBlock}); after a revoke, send it again once the indexer has seen it`,
    );
  }

  // 4. The write, under the lock the indexer takes for each block.
  return prisma.$transaction(async (tx) => {
    await lockPersonalCosts(tx, [chainId]);
    await checkIndexedMeanwhile(tx, chainId, multisig.address, txId, signer, checkedBlock);
    const key = { chainId, wallet: multisig.address, txId: txId.toString(), signer };
    const values = { signature, nonce: nonce.toString(), digest: digest.toLowerCase(), status: "VALID" as const, usedTxHash: null };
    const row = await tx.multisigSignature.upsert({
      where: { chainId_wallet_txId_signer: key },
      create: { ...key, ...values, submittedAt: now },
      update: values,
      select: SIGNATURE_FIELDS,
    });
    await tx.notification.updateMany({
      where: {
        chainId,
        type: "MULTISIG_TO_SIGN",
        recipient: signer,
        read: false,
        AND: [{ payload: { path: ["multisig"], equals: multisig.address } }, { payload: { path: ["txId"], equals: txId.toString() } }],
      },
      data: { read: true, readAt: now },
    });
    return row;
  });
}

/** The VALID signatures of a proposal, by signer (docs/apis.md, getMultisigSignatures). */
export async function getMultisigSignatures(prisma: PrismaClient, chainId: SupportedChainId, txId: bigint) {
  const { multisig } = await proposalOf(prisma, chainId, txId);
  return prisma.multisigSignature.findMany({
    where: { chainId, wallet: multisig.address, txId: txId.toString(), status: "VALID" },
    orderBy: { signer: "asc" },
    select: SIGNATURE_FIELDS,
  });
}

/**
 * The proposals not executed that `owner` has neither confirmed (active confirmation) nor signed (VALID signature),
 * newest first (docs/apis.md, getPendingMultisigSignatures). An address that is not an owner has none.
 * @param owner Lowercase.
 */
export async function getPendingMultisigSignatures(prisma: PrismaClient, client: ChainClient | undefined, chainId: SupportedChainId, owner: string) {
  const multisig = await multisigOf(prisma, chainId);
  if (!multisig.owners.includes(owner)) return [];
  const of = { chainId, wallet: multisig.address };
  const [confirmed, signed] = await Promise.all([
    prisma.multisigConfirmation.findMany({ where: { ...of, owner, active: true }, select: { txId: true } }),
    prisma.multisigSignature.findMany({ where: { ...of, signer: owner, status: "VALID" }, select: { txId: true } }),
  ]);
  const done = [...confirmed, ...signed].map((row) => row.txId);
  const rows = await prisma.multisigTransaction.findMany({
    where: { ...of, executed: false, ...(done.length === 0 ? {} : { txId: { notIn: done } }) },
    orderBy: { txId: "desc" },
  });
  return describeTransactions(prisma, client, chainId, rows, multisig.requiredConfirmations ?? Number.MAX_SAFE_INTEGER, multisig.address);
}
