// Admin and governance data (roadmap step 8): roles, MultiSig, Timelock, upgrades, price feeds, IndexManager actions,
// contracts. Everything from the DB, except the ETH balance of the MultiSig, which no event carries.
import { protocolAddresses, type SupportedChainId } from "@oam/abi";
import type { Prisma, PrismaClient } from "@oam/db";
import { decodeProposal } from "@oam/sdk";
import { keccak256, toHex, zeroHash, type Address, type Hex } from "viem";
import type { ChainClient } from "../chain.js";
import { afterEvent, EVENT_ORDER, type EventKey } from "../http/events.js";
import { ApiError } from "../http/problem.js";
import { blockReadCache, checkpointOf } from "./blockReadCache.js";
import { getChainNow } from "./chainTime.js";
import { decodeReason } from "./history.js";

/** Names of the protocol contracts of a chain, by lowercase address. */
export function contractNames(chainId: SupportedChainId): Map<string, string> {
  const a = protocolAddresses[chainId];
  const entries: [string, Address][] = [
    ["IndexManager", a.indexManager],
    ["IndexFactory", a.indexFactory],
    ["Router", a.router],
    ["PriceFeedManager", a.priceFeedManager],
    ["SwapManager", a.swapManager],
    ["USDC", a.usdc],
    ["MultiSigWallet", a.multiSigWallet],
    ["TimelockController", a.timelock],
  ];
  return new Map(entries.map(([name, address]) => [address.toLowerCase(), name]));
}

/** The roles of IndexManager and TimelockController, by bytes32 id. */
const ROLE_NAMES = new Map<string, string>([
  [zeroHash, "DEFAULT_ADMIN_ROLE"],
  ...["ASSET_MANAGER_ROLE", "REBALANCER_ROLE", "FEE_COLLECTOR_ROLE", "PROPOSER_ROLE", "EXECUTOR_ROLE", "CANCELLER_ROLE"].map((name) => [keccak256(toHex(name)), name] as [string, string]),
]);

export function roleNameOf(role: string): string | null {
  return ROLE_NAMES.get(role.toLowerCase()) ?? null;
}

type Json = string | boolean | null | Json[] | { [key: string]: Json };

/**
 * A decoded argument as JSON: every integer becomes a decimal string. viem decodes the small integer types (uint8,
 * uint24, int24…) as JS numbers and the others as bigint: both are strings here, so a client reads all integers alike.
 */
function toJson(value: unknown): Json {
  if (typeof value === "bigint" || typeof value === "number") return value.toString();
  if (Array.isArray(value)) return value.map(toJson);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJson(v)]));
  if (typeof value === "string" || typeof value === "boolean") return value;
  return null;
}

/** decodeProposal of the SDK, with the arguments as JSON; null when the call matches no known ABI. */
export function decodeCall(chainId: SupportedChainId, call: { target: string; value: bigint; data: string }) {
  try {
    const decoded = decodeProposal({ target: call.target as Address, value: call.value, data: call.data as Hex }, protocolAddresses[chainId]);
    return { contract: decoded.contract, functionName: decoded.functionName, args: decoded.args.map(toJson) };
  } catch {
    return null;
  }
}

const lower = (address: Address): string => address.toLowerCase();
type Args = Record<string, unknown>;
const argsOf = (row: { args: Prisma.JsonValue }): Args => (row.args !== null && typeof row.args === "object" && !Array.isArray(row.args) ? row.args : {});
const str = (value: unknown): string => (typeof value === "string" ? value : String(value));

export async function getRoles(prisma: PrismaClient, chainId: SupportedChainId) {
  const names = contractNames(chainId);
  const rows = await prisma.roleMember.findMany({ where: { chainId }, orderBy: [{ contract: "asc" }, { role: "asc" }, { account: "asc" }] });
  return rows.map((row) => ({ ...row, contractName: names.get(row.contract) ?? null, roleName: roleNameOf(row.role) }));
}

export async function getRoleHistory(prisma: PrismaClient, chainId: SupportedChainId, filters: { role?: string | undefined; account?: string | undefined }, take: number, after: EventKey | undefined) {
  const names = contractNames(chainId);
  const a = protocolAddresses[chainId];
  const rows = await prisma.rawEvent.findMany({
    where: {
      chainId,
      eventName: { in: ["RoleGranted", "RoleRevoked"] },
      address: { in: [lower(a.indexManager), lower(a.timelock)] },
      AND: [
        filters.role === undefined ? {} : { args: { path: ["role"], equals: filters.role } },
        filters.account === undefined ? {} : { args: { path: ["account"], equals: filters.account } },
        afterEvent(after),
      ],
    },
    orderBy: [...EVENT_ORDER],
    take,
  });
  return rows.map((row) => {
    const args = argsOf(row);
    const role = str(args["role"]);
    return {
      event: row.eventName === "RoleGranted" ? ("GRANTED" as const) : ("REVOKED" as const),
      contract: row.address,
      contractName: names.get(row.address) ?? null,
      role,
      roleName: roleNameOf(role),
      account: str(args["account"]),
      sender: str(args["sender"]),
      blockNumber: row.blockNumber,
      txHash: row.txHash,
      logIndex: row.logIndex,
      timestamp: row.timestamp,
    };
  });
}

/** The MultiSig of the chain: its row and the owners of MultiSigInitialized (the owners never change). */
export async function multisigOf(prisma: PrismaClient, chainId: SupportedChainId) {
  const address = lower(protocolAddresses[chainId].multiSigWallet);
  const [wallet, init] = await Promise.all([
    prisma.multisigWallet.findUnique({ where: { chainId_address: { chainId, address } } }),
    prisma.rawEvent.findFirst({ where: { chainId, address, eventName: "MultiSigInitialized" }, orderBy: [...EVENT_ORDER] }),
  ]);
  const owners = init === null ? [] : ((argsOf(init)["owners"] as unknown[] | undefined) ?? []).map((owner) => str(owner).toLowerCase());
  return { address, requiredConfirmations: wallet?.requiredConfirmations ?? null, owners };
}

/**
 * ETH balance of the MultiSig at the indexer's checkpoint (latest before the first block), cached per block
 * (api.md §11, "RPC reads per block"): a hundred requests on one block cost one RPC read.
 */
async function readBalance(prisma: PrismaClient, client: ChainClient, chainId: SupportedChainId, address: string): Promise<bigint> {
  const checkpoint = await checkpointOf(prisma, chainId);
  if (checkpoint === null) return client.getBalance({ address: address as Address });
  return blockReadCache.get(chainId, checkpoint, `balance:${address}`, () => client.getBalance({ address: address as Address, blockNumber: checkpoint.number }));
}

/** ETH balance of the MultiSig over RPC; 503 RPC_UNAVAILABLE without a client or when the RPC fails. */
async function multisigBalance(prisma: PrismaClient, client: ChainClient | undefined, chainId: SupportedChainId, address: string): Promise<bigint> {
  if (client === undefined) throw new ApiError("RPC_UNAVAILABLE", "No RPC configured for this chain");
  try {
    return await readBalance(prisma, client, chainId, address);
  } catch {
    throw new ApiError("RPC_UNAVAILABLE", "The RPC did not answer");
  }
}

export async function getMultisigInfo(prisma: PrismaClient, client: ChainClient | undefined, chainId: SupportedChainId) {
  const multisig = await multisigOf(prisma, chainId);
  const [transactionCount, pendingCount, balanceWei] = await Promise.all([
    prisma.multisigTransaction.count({ where: { chainId, wallet: multisig.address } }),
    prisma.multisigTransaction.count({ where: { chainId, wallet: multisig.address, executed: false } }),
    multisigBalance(prisma, client, chainId, multisig.address),
  ]);
  return { address: multisig.address, owners: multisig.owners, requiredConfirmations: multisig.requiredConfirmations ?? 0, transactionCount, pendingCount, balanceWei };
}

type TxRow = Prisma.MultisigTransactionGetPayload<object>;

/**
 * Longest wait for the MultiSig's balance in the lists, in ms. The balance only sets the optional `fundable` flag of
 * public routes, so a slow RPC must not hold the list for RPC_TIMEOUT_MS and its retry: past this the flag is null.
 */
export const FUNDABLE_BALANCE_TIMEOUT_MS = 1_000;

/** The ETH balance of `wallet`, or null without an RPC, on an RPC error, or after FUNDABLE_BALANCE_TIMEOUT_MS. */
async function balanceForFlag(prisma: PrismaClient, client: ChainClient | undefined, chainId: SupportedChainId, wallet: string): Promise<bigint | null> {
  if (client === undefined) return null;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), FUNDABLE_BALANCE_TIMEOUT_MS);
  });
  try {
    // The request left behind on a timeout ends on its own within the client's RPC_TIMEOUT_MS.
    return await Promise.race([readBalance(prisma, client, chainId, wallet).catch(() => null), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function describeTransactions(prisma: PrismaClient, client: ChainClient | undefined, chainId: SupportedChainId, rows: TxRow[], required: number, wallet: string) {
  // The balance is only for the `fundable` flag: without an RPC, if it fails or if it is slow, the list still answers, with null.
  const [balance, signatures] = await Promise.all([
    balanceForFlag(prisma, client, chainId, wallet),
    prisma.multisigSignature.groupBy({
      by: ["txId"],
      where: { chainId, wallet, status: "VALID", txId: { in: rows.map((row) => row.txId) } },
      _count: { _all: true },
    }),
  ]);
  const validOf = new Map(signatures.map((group) => [group.txId.toFixed(), group._count._all]));
  return rows.map((row) => {
    const value = BigInt(row.value.toFixed());
    return {
      ...row,
      status: row.executed ? ("executed" as const) : row.confirmations >= required ? ("ready" as const) : ("pending" as const),
      decoded: decodeCall(chainId, { target: row.target, value, data: row.data }),
      validSignatures: validOf.get(row.txId.toFixed()) ?? 0,
      fundable: balance === null ? null : value <= balance,
    };
  });
}

export async function getMultisigTransactions(
  prisma: PrismaClient,
  client: ChainClient | undefined,
  chainId: SupportedChainId,
  status: "pending" | "ready" | "executed" | undefined,
  take: number,
  after: bigint | undefined,
) {
  const multisig = await multisigOf(prisma, chainId);
  const required = multisig.requiredConfirmations ?? Number.MAX_SAFE_INTEGER;
  const statusWhere =
    status === "executed" ? { executed: true } : status === "ready" ? { executed: false, confirmations: { gte: required } } : status === "pending" ? { executed: false, confirmations: { lt: required } } : {};
  const rows = await prisma.multisigTransaction.findMany({
    where: { chainId, wallet: multisig.address, ...statusWhere, ...(after === undefined ? {} : { txId: { lt: after.toString() } }) },
    orderBy: { txId: "desc" },
    take,
  });
  return describeTransactions(prisma, client, chainId, rows, required, multisig.address);
}

export async function getMultisigTransaction(prisma: PrismaClient, client: ChainClient | undefined, chainId: SupportedChainId, txId: bigint) {
  const multisig = await multisigOf(prisma, chainId);
  const row = await prisma.multisigTransaction.findUnique({ where: { chainId_wallet_txId: { chainId, wallet: multisig.address, txId: txId.toString() } } });
  if (row === null) throw new ApiError("MULTISIG_TX_NOT_FOUND", `No MultiSig transaction ${txId} on chain ${chainId}`);
  const described = (await describeTransactions(prisma, client, chainId, [row], multisig.requiredConfirmations ?? Number.MAX_SAFE_INTEGER, multisig.address))[0];
  if (described === undefined) throw new Error("describeTransactions returned no row for one transaction");
  const [confirmations, events] = await Promise.all([
    prisma.multisigConfirmation.findMany({ where: { chainId, wallet: multisig.address, txId: txId.toString(), active: true }, select: { owner: true } }),
    prisma.rawEvent.findMany({
      where: { chainId, address: multisig.address, eventName: { in: ["TransactionConfirmed", "ConfirmationRevoked", "TransactionExecuted"] }, args: { path: ["txId"], equals: txId.toString() } },
      orderBy: [{ timestamp: "asc" }, { blockNumber: "asc" }, { logIndex: "asc" }],
    }),
  ]);
  const active = new Set(confirmations.map((c) => c.owner));
  return {
    ...described,
    owners: multisig.owners.map((owner) => ({ owner, confirmed: active.has(owner) })),
    history: events.map((event) => {
      const args = argsOf(event);
      const kind = event.eventName === "TransactionConfirmed" ? ("CONFIRMED" as const) : event.eventName === "ConfirmationRevoked" ? ("REVOKED" as const) : ("EXECUTED" as const);
      return { event: kind, account: str(args[kind === "EXECUTED" ? "executor" : "owner"]), blockNumber: event.blockNumber, txHash: event.txHash, logIndex: event.logIndex, timestamp: event.timestamp };
    }),
  };
}

/** Sort key of the Timelock operations: scheduling block, then operation id, both descending. */
export type OperationKey = { scheduledBlock: bigint; operationId: string };

export async function getTimelockOperations(prisma: PrismaClient, chainId: SupportedChainId, status: "SCHEDULED" | "EXECUTED" | "CANCELLED" | undefined, take: number, after: OperationKey | undefined) {
  const timelock = lower(protocolAddresses[chainId].timelock);
  const rows = await prisma.timelockOperation.findMany({
    where: {
      chainId,
      timelock,
      ...(status === undefined ? {} : { status }),
      ...(after === undefined
        ? {}
        : { OR: [{ scheduledBlock: { lt: after.scheduledBlock } }, { scheduledBlock: after.scheduledBlock, operationId: { lt: after.operationId } }] }),
    },
    include: { calls: { orderBy: { callIndex: "asc" } } },
    orderBy: [{ scheduledBlock: "desc" }, { operationId: "desc" }],
    take,
  });
  const predecessors = [...new Set(rows.map((row) => row.predecessor).filter((id) => id !== zeroHash))];
  const [executed, now] = await Promise.all([
    prisma.timelockOperation.findMany({ where: { chainId, timelock, operationId: { in: predecessors }, status: "EXECUTED" }, select: { operationId: true } }),
    getChainNow(prisma, chainId),
  ]);
  const done = new Set(executed.map((row) => row.operationId));
  return rows.map((row) => ({
    ...row,
    ready: row.status === "SCHEDULED" && row.readyAt <= now,
    blockedByPredecessor: row.predecessor !== zeroHash && !done.has(row.predecessor),
    calls: row.calls.map((call) => ({ ...call, decoded: decodeCall(chainId, { target: call.target, value: BigInt(call.value.toFixed()), data: call.data }) })),
  }));
}

export async function getTimelockInfo(prisma: PrismaClient, chainId: SupportedChainId) {
  const address = lower(protocolAddresses[chainId].timelock);
  const config = await prisma.timelockConfig.findUnique({ where: { chainId_address: { chainId, address } } });
  return { timelock: { address, minDelay: config?.minDelay ?? null } };
}

/**
 * Upgrades of the proxies, newest first. They are few (one per proxy creation and one per upgrade), so the whole list
 * is read to tell a re-upgrade to the same implementation from a change, then the page is cut in memory.
 */
export async function getUpgradeHistory(prisma: PrismaClient, chainId: SupportedChainId, proxy: string | undefined, take: number, after: EventKey | undefined) {
  const names = contractNames(chainId);
  const rows = await prisma.proxyUpgrade.findMany({
    where: { chainId, ...(proxy === undefined ? {} : { proxy }) },
    orderBy: [{ timestamp: "asc" }, { blockNumber: "asc" }, { logIndex: "asc" }],
  });
  const previous = new Map<string, string>();
  const described = rows.map((row) => {
    const sameAsPrevious = previous.get(row.proxy) === row.implementation;
    previous.set(row.proxy, row.implementation);
    return { ...row, proxyName: names.get(row.proxy) ?? null, sameAsPrevious };
  });
  const newestFirst = described.reverse();
  const start = after === undefined ? 0 : newestFirst.findIndex((row) => isAfter(row, after));
  return start === -1 ? [] : newestFirst.slice(start, start + take);
}

/** Whether `row` comes strictly after `key` in the descending event order. */
function isAfter(row: EventKey, key: EventKey): boolean {
  if (row.timestamp.getTime() !== key.timestamp.getTime()) return row.timestamp < key.timestamp;
  if (row.blockNumber !== key.blockNumber) return row.blockNumber < key.blockNumber;
  return row.logIndex < key.logIndex;
}

export async function getPriceFeeds(prisma: PrismaClient, chainId: SupportedChainId) {
  const rows = await prisma.priceFeed.findMany({ where: { chainId }, orderBy: { asset: "asc" } });
  const tokens = await prisma.token.findMany({ where: { chainId, address: { in: rows.map((row) => row.asset) } }, select: { address: true, symbol: true } });
  const symbol = new Map(tokens.map((token) => [token.address, token.symbol]));
  const usdc = lower(protocolAddresses[chainId].usdc);
  return rows.map((row) => ({ ...row, symbol: symbol.get(row.asset) ?? (row.asset === usdc ? "USDC" : null) }));
}

export function getPriceFeedProposals(prisma: PrismaClient, chainId: SupportedChainId, status: "PENDING" | "EXPIRED" | undefined) {
  return prisma.priceFeedProposal.findMany({
    where: { chainId, status: status === undefined ? { in: ["PENDING", "EXPIRED"] } : status },
    orderBy: [...EVENT_ORDER],
  });
}

const FEED_EVENTS = { PriceFeedRegistered: "REGISTERED", PriceFeedUpdated: "UPDATED", PriceFeedUpdateProposed: "PROPOSED", PriceFeedUpdateCancelled: "CANCELLED" } as const;

export async function getPriceFeedHistory(prisma: PrismaClient, chainId: SupportedChainId, asset: string | undefined, take: number, after: EventKey | undefined) {
  const manager = lower(protocolAddresses[chainId].priceFeedManager);
  const rows = await prisma.rawEvent.findMany({
    where: {
      chainId,
      address: manager,
      eventName: { in: Object.keys(FEED_EVENTS) },
      AND: [asset === undefined ? {} : { args: { path: ["asset"], equals: asset } }, afterEvent(after)],
    },
    orderBy: [...EVENT_ORDER],
    take,
  });
  const cancelTxs = rows.filter((row) => row.eventName === "PriceFeedUpdateCancelled").map((row) => row.txHash);
  const closed = await prisma.priceFeedProposal.findMany({ where: { chainId, closedTxHash: { in: cancelTxs }, status: "CANCELLED" }, select: { asset: true, closedTxHash: true, overwritten: true } });
  const overwrittenOf = new Map(closed.map((row) => [`${row.closedTxHash}:${row.asset}`, row.overwritten]));
  return rows.map((row) => {
    const args = argsOf(row);
    const event = FEED_EVENTS[row.eventName as keyof typeof FEED_EVENTS];
    const assetOf = str(args["asset"]);
    const feed = event === "UPDATED" ? args["newFeed"] : event === "CANCELLED" ? args["cancelledFeed"] : args["feed"];
    const maxDelay = event === "CANCELLED" ? args["cancelledMaxDelay"] : args["maxDelay"];
    return {
      event,
      asset: assetOf,
      feed: feed === undefined ? null : str(feed),
      previousFeed: event === "UPDATED" ? str(args["oldFeed"]) : null,
      maxDelay: maxDelay === undefined ? null : Number(maxDelay),
      overwritten: event === "CANCELLED" ? (overwrittenOf.get(`${row.txHash}:${assetOf}`) ?? false) : null,
      blockNumber: row.blockNumber,
      txHash: row.txHash,
      logIndex: row.logIndex,
      timestamp: row.timestamp,
    };
  });
}

export type ActionFilters = {
  index?: string | undefined;
  caller?: string | undefined;
  action?: "INITIALIZE" | "REBALANCE" | "PROPOSE_WEIGHTS" | "EXECUTE_WEIGHTS" | "CANCEL_WEIGHTS" | "COLLECT_FEES" | undefined;
  success?: boolean | undefined;
};

export async function getIndexActionsLog(prisma: PrismaClient, chainId: number, filters: ActionFilters, take: number, after: EventKey | undefined) {
  const rows = await prisma.indexActionLog.findMany({
    where: {
      chainId,
      ...(filters.index === undefined ? {} : { indexAddress: filters.index }),
      ...(filters.caller === undefined ? {} : { caller: filters.caller }),
      ...(filters.action === undefined ? {} : { action: filters.action }),
      ...(filters.success === undefined ? {} : { success: filters.success }),
      ...afterEvent(after),
    },
    orderBy: [...EVENT_ORDER],
    take,
  });
  return rows.map((row) => ({ ...row, index: row.indexAddress, error: decodeReason(row.reasonData) }));
}

export function getProtocolContracts(chainId: SupportedChainId) {
  const a = protocolAddresses[chainId];
  return {
    chainId,
    startBlock: a.startBlock,
    contracts: [...contractNames(chainId)].map(([address, name]) => ({ name, address })),
  };
}
