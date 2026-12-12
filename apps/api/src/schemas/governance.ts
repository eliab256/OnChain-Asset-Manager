// Output schemas of admin and governance (api.md §7, table "Admin and governance"; roadmap step 8).
import { z } from "zod";
import { eventFields } from "../http/events.js";
import { addressOut, blockNumberString, IndexActionName, intString, isoDate, txHashOut, uintString } from "../http/schemas.js";
import { decodedError } from "./history.js";

const bytes32 = z.string().regex(/^0x[0-9a-f]{64}$/);
const contractName = z.string().nullable().meta({ description: "Name of the protocol contract at that address; null for another address" });
const roleName = z.string().nullable().meta({ description: "Name of the role (ASSET_MANAGER_ROLE…); null for a role the API does not know" });

export const RoleMember = z
  .object({
    contract: addressOut,
    contractName,
    role: bytes32.meta({ description: "bytes32 role id" }),
    roleName,
    account: addressOut,
    grantedBy: addressOut,
    grantedBlock: blockNumberString,
    grantedTxHash: txHashOut,
  })
  .meta({ id: "RoleMember" });

export const RoleEvent = z
  .object({
    event: z.enum(["GRANTED", "REVOKED"]),
    contract: addressOut,
    contractName,
    role: bytes32,
    roleName,
    account: addressOut,
    sender: addressOut.meta({ description: "Who granted or revoked it" }),
    ...eventFields,
  })
  .meta({ id: "RoleEvent" });

/**
 * A decoded argument: a string (every integer, as a decimal string, and addresses), a boolean, or an array or object of
 * them (tuples, structs).
 * Not z.json(): its recursion becomes an anonymous __schemaN component in the OpenAPI document. Nested values are left
 * open, which is what a front-end that prints them needs.
 */
const JsonValue = z
  .union([z.string(), z.boolean(), z.null(), z.array(z.unknown()), z.record(z.string(), z.unknown())])
  .meta({ id: "JsonValue", description: "A decoded argument: integers as decimal strings, tuples as arrays" });

/** A decoded call: function and arguments, with bigint arguments as decimal strings. */
export const DecodedCall = z
  .object({
    contract: z.string().meta({ description: "IndexManager, PriceFeedManager, SwapManager, Router, MultiSigWallet, TimelockController or ERC20" }),
    functionName: z.string(),
    args: z.array(JsonValue).meta({ description: "Arguments in ABI order; integers as decimal strings" }),
  })
  .nullable()
  .meta({ id: "DecodedCall", description: "Null when the calldata matches no known ABI" });

export const MultisigInfo = z
  .object({
    address: addressOut,
    owners: z.array(addressOut),
    requiredConfirmations: z.number().int(),
    transactionCount: z.number().int(),
    pendingCount: z.number().int().meta({ description: "Transactions not executed" }),
    balanceWei: uintString("ETH balance of the MultiSig, wei, read over RPC (the only field not from the DB)"),
  })
  .meta({ id: "MultisigInfo" });

export const MultisigTransaction = z
  .object({
    txId: uintString("Id of the transaction in the MultiSig"),
    status: z.enum(["pending", "ready", "executed"]).meta({ description: "ready: active confirmations >= threshold and not executed" }),
    proposer: addressOut,
    target: addressOut,
    value: uintString("wei"),
    data: z.string().meta({ description: "Calldata, hex" }),
    decoded: DecodedCall,
    confirmations: z.number().int().meta({ description: "Active on-chain confirmations" }),
    validSignatures: z.number().int().meta({ description: "Off-chain EIP-712 confirmations still valid (step 13 of the roadmap collects them)" }),
    fundable: z.boolean().nullable().meta({ description: "value <= ETH balance of the MultiSig; null without an RPC for the chain" }),
    executor: addressOut.nullable(),
    executedBlock: blockNumberString.nullable(),
    executedTxHash: txHashOut.nullable(),
    executedAt: isoDate.nullable(),
    ...eventFields,
  })
  .meta({ id: "MultisigTransaction" });

export const MultisigTransactionDetail = MultisigTransaction.extend({
  owners: z.array(z.object({ owner: addressOut, confirmed: z.boolean() })).meta({ description: "Every owner and whether their on-chain confirmation is active now" }),
  history: z
    .array(z.object({ event: z.enum(["CONFIRMED", "REVOKED", "EXECUTED"]), account: addressOut, ...eventFields }))
    .meta({ description: "Confirmations, revocations and the execution, oldest first" }),
}).meta({ id: "MultisigTransactionDetail" });

export const MultisigSignature = z
  .object({
    signer: addressOut.meta({ description: "Owner who signed the confirmation" }),
    signature: z.string().regex(/^0x[0-9a-f]{130}$/).meta({ description: "65-byte EIP-712 signature, v = 27 or 28 and low s: ready for confirmTransactionWithSig" }),
    nonce: uintString("getConfirmNonce(txId, signer) the signature was made with"),
    digest: bytes32.meta({ description: "EIP-712 digest the signature recovers signer on (getConfirmDigest at the block it was checked)" }),
    submittedAt: isoDate.meta({ description: "First signature of this signer for this transaction" }),
    updatedAt: isoDate.meta({ description: "Last replacement" }),
  })
  .meta({ id: "MultisigSignature" });

export const TimelockOperation = z
  .object({
    operationId: bytes32,
    status: z.enum(["SCHEDULED", "EXECUTED", "CANCELLED"]),
    ready: z.boolean().meta({ description: "SCHEDULED and readyAt reached (time of the last indexed block)" }),
    blockedByPredecessor: z.boolean().meta({ description: "The predecessor is not zero and not executed: the operation cannot run yet" }),
    predecessor: bytes32,
    salt: bytes32.nullable(),
    delay: uintString("Seconds"),
    readyAt: isoDate,
    calls: z.array(z.object({ callIndex: z.number().int(), target: addressOut, value: uintString("wei"), data: z.string(), decoded: DecodedCall })),
    scheduledBlock: blockNumberString,
    scheduledTxHash: txHashOut,
    scheduledAt: isoDate,
    closedBlock: blockNumberString.nullable(),
    closedTxHash: txHashOut.nullable(),
    closedAt: isoDate.nullable(),
  })
  .meta({ id: "TimelockOperation" });

export const ProxyUpgrade = z
  .object({
    proxy: addressOut,
    proxyName: contractName,
    implementation: addressOut,
    sameAsPrevious: z.boolean().meta({ description: "Re-upgrade to the implementation already in place: not a change" }),
    timelockOperationId: bytes32.nullable().meta({ description: "Timelock operation that ran it; null for the proxy creation" }),
    ...eventFields,
  })
  .meta({ id: "ProxyUpgrade" });

export const PriceFeedInfo = z
  .object({
    asset: addressOut,
    symbol: z.string().nullable(),
    feed: addressOut.meta({ description: "Chainlink proxy" }),
    maxDelay: z.number().int().meta({ description: "Seconds after which the price is stale" }),
    decimals: z.number().int().nullable(),
    lastRoundId: uintString("Latest round seen").nullable(),
    lastAnswer: intString("Latest answer, feed decimals").nullable(),
    lastUpdatedAt: isoDate.nullable(),
    registeredBlock: blockNumberString,
    updatedBlock: blockNumberString,
  })
  .meta({ id: "PriceFeedInfo" });

export const PriceFeedProposal = z
  .object({
    asset: addressOut,
    feed: addressOut,
    maxDelay: z.number().int(),
    executableAt: isoDate,
    expiresAt: isoDate,
    status: z.enum(["PENDING", "EXECUTED", "CANCELLED", "EXPIRED"]),
    overwritten: z.boolean(),
    ...eventFields,
  })
  .meta({ id: "PriceFeedProposal" });

export const PriceFeedEvent = z
  .object({
    event: z.enum(["REGISTERED", "UPDATED", "PROPOSED", "CANCELLED"]),
    asset: addressOut,
    feed: addressOut.nullable().meta({ description: "The feed registered, set, proposed or cancelled" }),
    previousFeed: addressOut.nullable().meta({ description: "UPDATED only: the feed replaced" }),
    maxDelay: z.number().int().nullable(),
    overwritten: z.boolean().nullable().meta({ description: "CANCELLED only: replaced by a new proposal in the same transaction" }),
    ...eventFields,
  })
  .meta({ id: "PriceFeedEvent" });

export const IndexAction = z
  .object({
    index: addressOut,
    caller: addressOut,
    action: IndexActionName,
    success: z.boolean(),
    reasonData: z.string().nullable(),
    error: decodedError,
    ...eventFields,
  })
  .meta({ id: "IndexAction" });

export const ProtocolContracts = z
  .object({
    chainId: z.number().int(),
    startBlock: blockNumberString.meta({ description: "Deployment block: the indexer starts here" }),
    contracts: z.array(z.object({ name: z.string(), address: addressOut })),
  })
  .meta({ id: "ProtocolContracts" });
