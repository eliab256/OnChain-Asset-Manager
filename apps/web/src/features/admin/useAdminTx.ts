import type { MethodParameters } from "@oam/sdk";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import type { Address, TransactionReceipt } from "viem";
import { useAccount, useBlockNumber, useConfig } from "wagmi";
import { call, sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { useApiChainId } from "../../api/chain";
import { waitForIndexer } from "../../api/waitForIndexer";
import { useSession } from "../../session/context";
import { classifyTradeError, type TradeFailure } from "../trade/tradeErrors";
import type { Simulation } from "./proposals";

/**
 * eth_call of `tx` from `from` at the latest block, run again at every new block while the page is open: the target's
 * state can change (a timelock that becomes ready, a confirmation revoked). `tx` null: nothing to simulate.
 */
export function useSimulation(tx: MethodParameters | null, from: Address | undefined): Simulation {
  const config = useConfig();
  const { chainId } = useSession();
  const block = useBlockNumber({ chainId, watch: true });
  const query = useQuery({
    queryKey: ["simulate", chainId, from, tx?.to, tx?.calldata, tx?.value.toString(), block.data?.toString()],
    queryFn: async (): Promise<Simulation> => {
      if (!tx || !from) return { state: "pending" };
      try {
        await call(config, { account: from, to: tx.to, data: tx.calldata, value: tx.value, chainId });
        return { state: "ok" };
      } catch (err) {
        return { state: "reverts", failure: classifyTradeError(err, "simulate") };
      }
    },
    enabled: tx !== null && from !== undefined && block.data !== undefined,
    // Keep the last answer while the next block's runs, so the button doesn't flicker.
    placeholderData: keepPreviousData,
    retry: false,
  });
  return query.data ?? { state: "pending" };
}

export type AdminTxProgress =
  | { phase: "idle" }
  | { phase: "running"; label: string; status: "simulating" | "wallet" | "pending" | "indexing" }
  | { phase: "done"; label: string; receipt: TransactionReceipt }
  | { phase: "failed"; label: string; failure: TradeFailure };

class TxError extends Error {
  constructor(readonly failure: TradeFailure) {
    super(failure.kind);
  }
}

/**
 * Sends one admin transaction from the connected wallet: simulation, wallet, receipt, then the indexer's checkpoint
 * and a refresh of every query. Resolves the receipt, or null when it failed (the reason is in `progress`).
 */
export function useAdminTx() {
  const config = useConfig();
  const queryClient = useQueryClient();
  const apiChainId = useApiChainId();
  const { chainId } = useSession();
  const [progress, setProgress] = useState<AdminTxProgress>({ phase: "idle" });
  const reset = useCallback(() => setProgress({ phase: "idle" }), []);

  const run = useCallback(
    async (label: string, account: Address, tx: MethodParameters): Promise<TransactionReceipt | null> => {
      const request = { account, to: tx.to, data: tx.calldata, value: tx.value, chainId };
      try {
        setProgress({ phase: "running", label, status: "simulating" });
        try {
          await call(config, request);
        } catch (err) {
          throw new TxError(classifyTradeError(err, label));
        }
        setProgress({ phase: "running", label, status: "wallet" });
        let receipt: TransactionReceipt;
        try {
          const hash = await sendTransaction(config, request);
          setProgress({ phase: "running", label, status: "pending" });
          receipt = await waitForTransactionReceipt(config, { hash, chainId });
        } catch (err) {
          throw new TxError(classifyTradeError(err, label));
        }
        if (receipt.status !== "success") throw new TxError({ kind: "unknownRevert" });
        setProgress({ phase: "running", label, status: "indexing" });
        await waitForIndexer(apiChainId, receipt.blockNumber);
        await queryClient.invalidateQueries();
        setProgress({ phase: "done", label, receipt });
        return receipt;
      } catch (err) {
        setProgress({ phase: "failed", label, failure: err instanceof TxError ? err.failure : classifyTradeError(err, label) });
        return null;
      }
    },
    [apiChainId, chainId, config, queryClient],
  );

  return { progress, run, reset, setProgress };
}

/** The connected wallet as the sender of admin transactions, and whether it is on the session's chain. */
export function useAdminSender(): { account: Address | undefined; wrongChain: boolean } {
  const wallet = useAccount();
  const { chainId } = useSession();
  return { account: wallet.address, wrongChain: wallet.isConnected && wallet.chainId !== chainId };
}
