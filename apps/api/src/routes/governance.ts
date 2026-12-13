// Routes of admin and governance (api.md §7, table "Admin and governance"; roadmap step 8). Public: they show chain data.
import { z } from "zod";
import { eventCursorKey, eventKeyOf } from "../http/events.js";
import { listRoute, resourceRoute } from "../http/route.js";
import { addressIn, addressOut, eoaSignatureIn, IndexActionName, uintString } from "../http/schemas.js";
import {
  IndexAction,
  MultisigInfo,
  MultisigSignature,
  MultisigTransaction,
  MultisigTransactionDetail,
  PriceFeedEvent,
  PriceFeedInfo,
  PriceFeedProposal,
  ProtocolContracts,
  ProxyUpgrade,
  RoleEvent,
  RoleMember,
  TimelockOperation,
} from "../schemas/governance.js";
import {
  getIndexActionsLog,
  getMultisigInfo,
  getMultisigTransaction,
  getMultisigTransactions,
  getPriceFeedHistory,
  getPriceFeedProposals,
  getPriceFeeds,
  getProtocolContracts,
  getRoleHistory,
  getRoles,
  getTimelockInfo,
  getTimelockOperations,
  getUpgradeHistory,
} from "../services/governance.js";
import { getMultisigSignatures, getPendingMultisigSignatures, submitMultisigSignature } from "../services/multisigSignatures.js";

const txIdParam = z.string().regex(/^\d+$/).transform(BigInt).meta({ description: "Id of the MultiSig transaction" });
const bytes32In = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((value) => value.toLowerCase()).meta({ description: "bytes32, hex" });
const booleanQuery = z.enum(["true", "false"]).transform((value) => value === "true");

export const getRolesRoute = resourceRoute({
  operationId: "getRoles",
  summary: "Current members of every role of the IndexManager and of the TimelockController",
  method: "get",
  path: "/roles",
  scope: "chain",
  access: "public",
  response: z.array(RoleMember),
  handler: (_input, ctx) => getRoles(ctx.prisma, ctx.chainId),
});

export const getRoleHistoryRoute = listRoute({
  operationId: "getRoleHistory",
  summary: "Grants and revocations of the roles, with who made them, newest first",
  method: "get",
  path: "/roles/history",
  scope: "chain",
  access: "public",
  query: { role: bytes32In.optional().meta({ description: "Only this role (bytes32 id)" }), account: addressIn.optional().meta({ description: "Only this account" }) },
  item: RoleEvent,
  cursorKey: eventCursorKey,
  keyOf: eventKeyOf,
  handler: ({ query }, page, ctx) => getRoleHistory(ctx.prisma, ctx.chainId, query, page.take, page.after),
});

export const getMultisigInfoRoute = resourceRoute({
  operationId: "getMultisigInfo",
  summary: "Owners, threshold, number of transactions and ETH balance of the MultiSig (503 RPC_UNAVAILABLE without an RPC)",
  method: "get",
  path: "/multisig",
  scope: "chain",
  access: "public",
  response: MultisigInfo,
  handler: (_input, ctx) => getMultisigInfo(ctx.prisma, ctx.chains.get(ctx.chainId), ctx.chainId),
});

export const getMultisigTransactionsRoute = listRoute({
  operationId: "getMultisigTransactions",
  summary: "Transactions of the MultiSig with status, confirmations, valid off-chain signatures and decoded calldata, newest first",
  method: "get",
  path: "/multisig/transactions",
  scope: "chain",
  access: "public",
  query: { status: z.enum(["pending", "ready", "executed"]).optional() },
  item: MultisigTransaction,
  cursorKey: z.object({ id: z.string().regex(/^\d+$/) }).transform((key) => BigInt(key.id)),
  keyOf: (row) => ({ id: typeof row.txId === "bigint" ? row.txId.toString() : row.txId.toFixed() }),
  handler: ({ query }, page, ctx) => getMultisigTransactions(ctx.prisma, ctx.chains.get(ctx.chainId), ctx.chainId, query.status, page.take, page.after),
});

export const getMultisigTransactionRoute = resourceRoute({
  operationId: "getMultisigTransaction",
  summary: "One MultiSig transaction, with the confirmation of each owner and the history of confirmations and revocations",
  method: "get",
  path: "/multisig/transactions/:txId",
  scope: "chain",
  access: "public",
  params: { txId: txIdParam },
  response: MultisigTransactionDetail,
  handler: ({ params }, ctx) => getMultisigTransaction(ctx.prisma, ctx.chains.get(ctx.chainId), ctx.chainId, params.txId),
});

export const getMultisigSignaturesRoute = resourceRoute({
  operationId: "getMultisigSignatures",
  summary: "Off-chain EIP-712 confirmations of a MultiSig transaction still valid, by signer: check digest and nonce before using them",
  method: "get",
  path: "/multisig/transactions/:txId/signatures",
  scope: "chain",
  access: "public",
  params: { txId: txIdParam },
  response: z.array(MultisigSignature),
  handler: ({ params }, ctx) => getMultisigSignatures(ctx.prisma, ctx.chainId, params.txId),
});

export const submitMultisigSignatureRoute = resourceRoute({
  operationId: "submitMultisigSignature",
  summary: "Stores an owner's EIP-712 confirmation of a MultiSig transaction, checked against the chain; a new one replaces the old (10 per minute per client)",
  method: "post",
  path: "/multisig/transactions/:txId/signatures",
  scope: "chain",
  // The signature is the proof: no session, no cookie, so no Origin check (api.md §11).
  access: "signature",
  rateLimit: "multisigSignature",
  params: { txId: txIdParam },
  body: {
    signer: addressIn.meta({ description: "The owner who signed" }),
    signature: eoaSignatureIn.meta({ description: "The owner's EIP-712 Confirm signature (buildConfirmTypedData of @oam/sdk); v 0 / 1 is accepted and stored as 27 / 28" }),
  },
  response: MultisigSignature,
  handler: ({ params, body }, ctx) => submitMultisigSignature(ctx.prisma, ctx.chains.get(ctx.chainId), ctx.chainId, params.txId, body.signer, body.signature, ctx.now),
});

export const getPendingMultisigSignaturesRoute = resourceRoute({
  operationId: "getPendingMultisigSignatures",
  summary: "MultiSig transactions not executed that an owner has neither confirmed nor signed, newest first; empty for an address that is not an owner",
  method: "get",
  path: "/multisig/owners/:owner/pending",
  scope: "chain",
  access: "public",
  params: { owner: addressIn.meta({ description: "An owner of the MultiSig" }) },
  response: z.array(MultisigTransaction),
  handler: ({ params }, ctx) => getPendingMultisigSignatures(ctx.prisma, ctx.chains.get(ctx.chainId), ctx.chainId, params.owner),
});

export const getTimelockOperationsRoute = listRoute({
  operationId: "getTimelockOperations",
  summary: "Operations of the TimelockController (upgrades): scheduled, ready, executed, cancelled. meta.timelock has the current minDelay",
  method: "get",
  path: "/timelock/operations",
  scope: "chain",
  access: "public",
  query: { status: z.enum(["SCHEDULED", "EXECUTED", "CANCELLED"]).optional() },
  item: TimelockOperation,
  cursorKey: z
    .object({ b: z.string().regex(/^\d+$/), id: z.string().regex(/^0x[0-9a-f]{64}$/) })
    .transform((key) => ({ scheduledBlock: BigInt(key.b), operationId: key.id })),
  keyOf: (row) => ({ b: row.scheduledBlock.toString(), id: row.operationId }),
  extraMeta: {
    shape: {
      timelock: z.object({ address: addressOut, minDelay: uintString("Current minimum delay, seconds").nullable() }).meta({ description: "The TimelockController and its minDelay (TimelockConfig)" }),
    },
    load: (_input, ctx) => getTimelockInfo(ctx.prisma, ctx.chainId),
  },
  handler: ({ query }, page, ctx) => getTimelockOperations(ctx.prisma, ctx.chainId, query.status, page.take, page.after),
});

export const getUpgradeHistoryRoute = listRoute({
  operationId: "getUpgradeHistory",
  summary: "Implementations of every proxy (SwapManager, PriceFeedManager, Router) with the Timelock operation of each upgrade, newest first",
  method: "get",
  path: "/upgrades",
  scope: "chain",
  access: "public",
  query: { proxy: addressIn.optional().meta({ description: "Only this proxy" }) },
  item: ProxyUpgrade,
  cursorKey: eventCursorKey,
  keyOf: eventKeyOf,
  handler: ({ query }, page, ctx) => getUpgradeHistory(ctx.prisma, ctx.chainId, query.proxy, page.take, page.after),
});

export const getPriceFeedsRoute = resourceRoute({
  operationId: "getPriceFeeds",
  summary: "The Chainlink feed of every asset with its maxDelay and latest round",
  method: "get",
  path: "/price-feeds",
  scope: "chain",
  access: "public",
  response: z.array(PriceFeedInfo),
  handler: (_input, ctx) => getPriceFeeds(ctx.prisma, ctx.chainId),
});

export const getPriceFeedProposalsRoute = resourceRoute({
  operationId: "getPriceFeedProposals",
  summary: "Open feed replacements (PENDING, or EXPIRED and still open on chain), newest first",
  method: "get",
  path: "/price-feeds/proposals",
  scope: "chain",
  access: "public",
  query: { status: z.enum(["PENDING", "EXPIRED"]).optional() },
  response: z.array(PriceFeedProposal),
  handler: ({ query }, ctx) => getPriceFeedProposals(ctx.prisma, ctx.chainId, query.status),
});

export const getPriceFeedHistoryRoute = listRoute({
  operationId: "getPriceFeedHistory",
  summary: "Registrations, replacements, proposals and cancellations of the feeds, newest first",
  method: "get",
  path: "/price-feeds/history",
  scope: "chain",
  access: "public",
  query: { asset: addressIn.optional().meta({ description: "Only this asset" }) },
  item: PriceFeedEvent,
  cursorKey: eventCursorKey,
  keyOf: eventKeyOf,
  handler: ({ query }, page, ctx) => getPriceFeedHistory(ctx.prisma, ctx.chainId, query.asset, page.take, page.after),
});

export const getIndexActionsLogRoute = listRoute({
  operationId: "getIndexActionsLog",
  summary: "Actions of the IndexManager on the Indexes, done and failed, with the revert decoded, newest first",
  method: "get",
  path: "/index-actions",
  scope: "chain",
  access: "public",
  query: {
    index: addressIn.optional().meta({ description: "Only this Index" }),
    caller: addressIn.optional().meta({ description: "Only this caller" }),
    action: IndexActionName.optional(),
    success: booleanQuery.optional().meta({ description: "true or false" }),
  },
  item: IndexAction,
  cursorKey: eventCursorKey,
  keyOf: eventKeyOf,
  handler: ({ query }, page, ctx) => getIndexActionsLog(ctx.prisma, ctx.chainId, query, page.take, page.after),
});

export const getProtocolContractsRoute = resourceRoute({
  operationId: "getProtocolContracts",
  summary: "Addresses of the protocol contracts and deployment block (deployments/<chainId>.json)",
  method: "get",
  path: "/contracts",
  scope: "chain",
  access: "public",
  response: ProtocolContracts,
  handler: (_input, ctx) => Promise.resolve(getProtocolContracts(ctx.chainId)),
});
