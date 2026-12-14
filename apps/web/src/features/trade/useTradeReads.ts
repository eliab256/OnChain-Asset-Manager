import { Erc20Manager, IndexManager, RouterManager } from "@oam/sdk";
import type { Address } from "viem";
import { erc20Abi } from "viem";
import { useReadContract, useReadContracts } from "wagmi";
import { ESTIMATE_TOLERANCE } from "./amounts";

export interface TradeContracts {
  chainId: number;
  router: Address;
  usdc: Address;
  index: Address;
}

/** Index and wallet state the panel needs, read from the chain (never from the API: a trade acts on chain state). */
export function useTradeReads(contracts: TradeContracts, account: Address | undefined) {
  const { chainId, router, usdc, index } = contracts;
  const initializedRead = IndexManager.snapshotReads(index)[7];

  const base = useReadContracts({
    allowFailure: false,
    contracts: [
      { address: index, abi: erc20Abi, functionName: "symbol", chainId },
      { address: usdc, abi: erc20Abi, functionName: "decimals", chainId },
      { ...initializedRead, chainId },
      { ...RouterManager.maxToleranceRead(router), chainId },
    ],
  });

  const wallet = useReadContracts({
    allowFailure: false,
    contracts: account
      ? [
          { ...Erc20Manager.balanceOfRead({ token: usdc, owner: account }), chainId },
          { ...Erc20Manager.balanceOfRead({ token: index, owner: account }), chainId },
          { ...Erc20Manager.allowanceRead({ token: usdc, owner: account, spender: index }), chainId },
        ]
      : [],
    query: { enabled: !!account },
  });

  const [symbol, usdcDecimals, initialized, maxTolerance] = base.data ?? [];
  const [usdcBalance, sharesBalance, usdcAllowance] = (wallet.data ?? []) as readonly bigint[];

  return {
    loading: base.isPending,
    error: base.error ?? wallet.error,
    symbol,
    usdcDecimals,
    initialized,
    maxTolerance,
    usdcBalance,
    sharesBalance,
    usdcAllowance,
    refetch: () => Promise.all([base.refetch(), wallet.refetch()]),
  };
}

/**
 * Expected and minimum output of a buy (shares, 18 decimals) or a sell (USDC), computed by the Router with the
 * Chainlink prices. `amount` null: no preview.
 */
export function useTradePreview(contracts: TradeContracts, side: "buy" | "sell", amount: bigint | null, tolerance: bigint) {
  const { chainId, router, index } = contracts;
  const read = (t: bigint) =>
    side === "buy"
      ? RouterManager.minMintPreviewRead({ router, index, usdcAmount: amount ?? 0n, tolerance: t })
      : RouterManager.minRedeemPreviewRead({ router, index, sharesAmount: amount ?? 0n, tolerance: t });

  const estimate = useReadContract({ ...read(ESTIMATE_TOLERANCE), chainId, query: { enabled: amount !== null } });
  const minimum = useReadContract({ ...read(tolerance), chainId, query: { enabled: amount !== null } });

  return {
    estimate: amount === null ? undefined : estimate.data,
    minimum: amount === null ? undefined : minimum.data,
    loading: amount !== null && (estimate.isPending || minimum.isPending),
    error: estimate.error ?? minimum.error,
  };
}
