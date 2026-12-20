import type { ProtocolAddresses } from "@oam/abi";
import { Erc20Manager } from "@oam/sdk";
import { useMemo } from "react";
import { getAddress, maxUint256, type Address } from "viem";
import { useReadContracts } from "wagmi";
import { useApiChainId } from "../../api/chain";
import { api } from "../../api/client";
import type { Schemas } from "../../api/schema.generated";
import { toBigInt } from "../../api/units";
import { useSession } from "../../session/context";

/** An allowance on the shares of an Index, with the value read on-chain. */
export interface OpenAllowance {
  /** Index whose shares are approved (the token). */
  index: Address;
  spender: Address;
  /** Shares, 18 decimals. */
  value: bigint;
  unlimited: boolean;
  /** Block and transaction of the last change the indexer saw. */
  updatedBlock: bigint;
  updatedTx: string;
}

/** Result of the on-chain read of one row, as wagmi returns it with allowFailure. */
export type AllowanceRead = { status: "success"; result: bigint } | { status: "failure" } | undefined;

/**
 * Rows of getUserAllowances with the value read on-chain: the API can be a few blocks behind, so a row the chain
 * already has at zero is hidden. A row whose read failed keeps the API's value: better a warning too many.
 */
export function openAllowances(rows: readonly Schemas["UserAllowance"][], reads: readonly AllowanceRead[]): OpenAllowance[] {
  const out: OpenAllowance[] = [];
  rows.forEach((row, i) => {
    const read = reads[i];
    const value = read?.status === "success" ? read.result : toBigInt(row.value);
    if (value === 0n) return;
    out.push({
      index: getAddress(row.index),
      spender: getAddress(row.spender),
      value,
      unlimited: value === maxUint256,
      updatedBlock: toBigInt(row.updatedBlock),
      updatedTx: row.updatedTx,
    });
  });
  // Unlimited first, the riskiest; then the newest change.
  return out.sort((a, b) => Number(b.unlimited) - Number(a.unlimited) || (b.updatedBlock > a.updatedBlock ? 1 : b.updatedBlock < a.updatedBlock ? -1 : 0));
}

/** Key of an allowance: one per (Index, spender). */
export function allowanceKey(a: Pick<OpenAllowance, "index" | "spender">): string {
  return `${a.index.toLowerCase()}:${a.spender.toLowerCase()}`;
}

const PROTOCOL_NAMES: [keyof ProtocolAddresses, string][] = [
  ["router", "Router"],
  ["indexManager", "IndexManager"],
  ["swapManager", "SwapManager"],
  ["priceFeedManager", "PriceFeedManager"],
  ["multiSigWallet", "MultiSig"],
  ["timelock", "Timelock"],
  ["indexFactory", "IndexFactory"],
];

/**
 * Name of a spender the app knows: a contract of the protocol (from the deployment) or an Index (its symbol).
 * Anything else is an external contract or a person, shown as an address.
 */
export function spenderName(spender: string, protocol: ProtocolAddresses, indexes: readonly Pick<Schemas["IndexSummary"], "address" | "symbol">[]): string | null {
  const s = spender.toLowerCase();
  for (const [key, name] of PROTOCOL_NAMES) {
    const address = protocol[key];
    if (typeof address === "string" && address.toLowerCase() === s) return name;
  }
  return indexes.find((i) => i.address.toLowerCase() === s)?.symbol ?? null;
}

/**
 * Open allowances on the shares of the connected wallet: chain data, no sign-in needed. The list comes from the API,
 * every value is read again on-chain in one multicall.
 */
export function useOpenAllowances() {
  const { address, chainId } = useSession();
  const apiChainId = useApiChainId();
  const list = api.useQuery(
    "get",
    "/v1/{chainId}/users/{address}/allowances",
    { params: { path: { chainId: apiChainId, address: address?.toLowerCase() ?? "" } } },
    { enabled: address !== null },
  );
  const rows = useMemo(() => list.data?.data ?? [], [list.data]);
  const owner = address ? getAddress(address) : undefined;
  const reads = useReadContracts({
    allowFailure: true,
    contracts: owner
      ? rows.map((r) => ({ ...Erc20Manager.allowanceRead({ token: getAddress(r.index), owner, spender: getAddress(r.spender) }), chainId }))
      : [],
    query: { enabled: owner !== undefined && rows.length > 0 },
  });

  const readResults = reads.data as readonly AllowanceRead[] | undefined;
  const allowances = useMemo(
    () => (address === null || (rows.length > 0 && !readResults) ? [] : openAllowances(rows, readResults ?? [])),
    [address, rows, readResults],
  );

  return {
    allowances,
    isPending: address !== null && (list.isPending || (rows.length > 0 && reads.isPending)),
    error: list.error,
    /** Reads again the API list and the on-chain values (after a revoke). */
    refetch: async () => {
      await Promise.all([list.refetch(), reads.refetch()]);
    },
  };
}
