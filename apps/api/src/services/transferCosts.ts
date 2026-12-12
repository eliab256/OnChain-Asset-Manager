// declareTransferCost (api.md §10; db.md, "Costo delle posizioni"): the purchase price of shares received from another
// person, declared with the session of the recipient or of its group. It changes only the PositionCost of the
// recipient's group: the metrics of the Index never read it.
import { lockPersonalCosts, recomputeCostsOfUsers, walletGroupOf, type PrismaClient } from "@oam/db";
import { buildDeclareTransferCostTypedData } from "@oam/sdk";
import { verifyTypedData, zeroAddress, type Address, type Hex } from "viem";
import { ApiError } from "../http/problem.js";

export type TransferCostDeclarationInput = {
  index: Address;
  txHash: Hex;
  recipient: Address;
  /** USD, 18 decimals, per whole share. */
  pricePerShareUsd: bigint;
  signature?: Hex | undefined;
};

/**
 * Saves the declared price of a transfer and recomputes the recipient's group in that Index, in one transaction under
 * the chain's cost lock. A new declaration for the same (tx, Index, recipient) replaces the old one, signature included:
 * a signature of the old price would not match the new one.
 * @param sessionAddress The session's wallet, lowercase.
 * @throws ApiError NOT_IN_GROUP (recipient outside the session's group), TRANSFER_NOT_FOUND (no transfer from another
 *   person to the recipient in that tx and Index), INVALID_SIGNATURE.
 */
export async function declareTransferCost(prisma: PrismaClient, chainId: number, sessionAddress: string, input: TransferCostDeclarationInput, now: Date) {
  if (input.signature !== undefined) await checkDeclarationSignature(chainId, input);
  return prisma.$transaction(async (tx) => {
    await lockPersonalCosts(tx, [chainId]);
    const group = await walletGroupOf(tx, sessionAddress);
    if (!group.includes(input.recipient)) throw new ApiError("NOT_IN_GROUP", `${input.recipient} is not a wallet of the session's group`);

    // From another person: not a self-transfer for the recipient's group (TransferCost is written by that group), not a
    // mint (from zero) and not a transfer to itself. The declaration then covers every such Transfer of the tx.
    const transfer = await tx.shareTransfer.findFirst({
      where: {
        chainId,
        txHash: input.txHash,
        indexAddress: input.index,
        to: input.recipient,
        from: { notIn: [zeroAddress, input.recipient] },
        cost: { is: { selfTransfer: false } },
      },
      select: { id: true },
    });
    if (transfer === null) {
      throw new ApiError("TRANSFER_NOT_FOUND", `No transfer of ${input.index} shares from another person to ${input.recipient} in ${input.txHash}`);
    }

    const key = { chainId, txHash: input.txHash, indexAddress: input.index, recipient: input.recipient };
    const values = { pricePerShareUsd: input.pricePerShareUsd.toString(), signature: input.signature ?? null, updatedAt: now };
    const row = await tx.transferCostDeclaration.upsert({
      where: { chainId_txHash_indexAddress_recipient: key },
      create: { ...key, ...values, declaredAt: now },
      update: values,
    });
    await recomputeCostsOfUsers(tx, chainId, input.index, [input.recipient]);
    return {
      index: row.indexAddress,
      txHash: row.txHash,
      recipient: row.recipient,
      pricePerShareUsd: row.pricePerShareUsd,
      signed: row.signature !== null,
      declaredAt: row.declaredAt,
      updatedAt: row.updatedAt,
    };
  });
}

/**
 * The optional DeclareTransferCost signature must be the recipient's (EOA, ECDSA recovery: api.md §10), on this chain.
 * @throws ApiError INVALID_SIGNATURE.
 */
async function checkDeclarationSignature(chainId: number, input: TransferCostDeclarationInput): Promise<void> {
  if (input.index === zeroAddress || input.recipient === zeroAddress || input.signature === undefined) {
    throw new ApiError("INVALID_SIGNATURE", "The signature does not match the declaration");
  }
  const typedData = buildDeclareTransferCostTypedData({ chainId, index: input.index, txHash: input.txHash, recipient: input.recipient, pricePerShareUsd: input.pricePerShareUsd });
  let valid: boolean;
  try {
    valid = await verifyTypedData({ ...typedData, address: input.recipient, signature: input.signature });
  } catch {
    valid = false;
  }
  if (!valid) throw new ApiError("INVALID_SIGNATURE", `The signature is not ${input.recipient}'s signature of this DeclareTransferCost message`);
}
