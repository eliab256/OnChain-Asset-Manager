import { Erc20Manager, type MethodParameters } from "@oam/sdk";
import { useCallback, useState } from "react";
import type { Address } from "viem";
import { useConfig } from "wagmi";
import { call, getCapabilities, sendCalls, sendTransaction, waitForCallsStatus, waitForTransactionReceipt } from "wagmi/actions";
import { classifyTradeError, type TradeFailure } from "../trade/tradeErrors";
import { allowanceKey, type OpenAllowance } from "./allowances";

export type RevokeProgress =
  | { phase: "idle" }
  /** `keys`: the allowances being revoked now (one in a sequence, all of them in a batch). */
  | { phase: "running"; keys: string[]; status: "simulating" | "wallet" | "pending" }
  | { phase: "done"; count: number }
  | { phase: "failed"; failure: TradeFailure };

/** A bundle the wallet takes long to confirm: past this the page stops waiting, the chain reads catch up. */
const BATCH_TIMEOUT_MS = 5 * 60_000;

class RevokeError extends Error {
  constructor(readonly failure: TradeFailure) {
    super(failure.kind);
  }
}

function revokeTx(a: OpenAllowance): MethodParameters {
  // approve(spender, 0): the SDK accepts zero as a revoke.
  return Erc20Manager.approveCallParameters({ token: a.index, spender: a.spender, amount: 0n });
}

/**
 * Revokes allowances on the shares: approve(spender, 0) on the Index, simulated with eth_call before the wallet.
 * One allowance: one transaction. Several: one confirmation through EIP-5792 wallet_sendCalls when the wallet has it,
 * otherwise one transaction after the other. After each receipt `onRevoked` reads the values again, so the row
 * disappears without waiting for the indexer.
 */
export function useRevokeAllowances(onRevoked: () => Promise<void>) {
  const config = useConfig();
  const [progress, setProgress] = useState<RevokeProgress>({ phase: "idle" });
  const reset = useCallback(() => setProgress({ phase: "idle" }), []);

  const simulate = useCallback(
    async (account: Address, chainId: number, tx: MethodParameters) => {
      try {
        await call(config, { account, to: tx.to, data: tx.calldata, value: tx.value, chainId });
      } catch (err) {
        throw new RevokeError(classifyTradeError(err, "approve"));
      }
    },
    [config],
  );

  const revokeOne = useCallback(
    async (account: Address, chainId: number, a: OpenAllowance) => {
      const keys = [allowanceKey(a)];
      const tx = revokeTx(a);
      setProgress({ phase: "running", keys, status: "simulating" });
      await simulate(account, chainId, tx);
      setProgress({ phase: "running", keys, status: "wallet" });
      const request = { account, to: tx.to, data: tx.calldata, value: tx.value, chainId };
      let receiptStatus: "success" | "reverted";
      try {
        const hash = await sendTransaction(config, request);
        setProgress({ phase: "running", keys, status: "pending" });
        receiptStatus = (await waitForTransactionReceipt(config, { hash, chainId })).status;
      } catch (err) {
        throw new RevokeError(classifyTradeError(err, "approve"));
      }
      if (receiptStatus !== "success") throw new RevokeError({ kind: "unknownRevert" });
      await onRevoked();
    },
    [config, onRevoked, simulate],
  );

  /** True when the bundle went through; false when the wallet has no wallet_sendCalls (go on one by one). */
  const revokeBatch = useCallback(
    async (account: Address, chainId: number, list: readonly OpenAllowance[]): Promise<boolean> => {
      try {
        await getCapabilities(config, { account, chainId });
      } catch {
        return false;
      }
      const keys = list.map(allowanceKey);
      const txs = list.map(revokeTx);
      setProgress({ phase: "running", keys, status: "simulating" });
      for (const tx of txs) await simulate(account, chainId, tx);
      setProgress({ phase: "running", keys, status: "wallet" });
      let id: string;
      try {
        ({ id } = await sendCalls(config, { account, chainId, calls: txs.map((tx) => ({ to: tx.to, data: tx.calldata, value: tx.value })) }));
      } catch (err) {
        const failure = classifyTradeError(err, "approve");
        // The wallet announced capabilities but refused the method: fall back to single transactions.
        if (failure.kind === "network") return false;
        throw new RevokeError(failure);
      }
      setProgress({ phase: "running", keys, status: "pending" });
      try {
        const result = await waitForCallsStatus(config, { id, timeout: BATCH_TIMEOUT_MS });
        if (result.status !== "success") throw new RevokeError({ kind: "unknownRevert" });
      } catch (err) {
        if (err instanceof RevokeError) throw err;
        throw new RevokeError(classifyTradeError(err, "approve"));
      } finally {
        await onRevoked();
      }
      return true;
    },
    [config, onRevoked, simulate],
  );

  /** Resolves true when every allowance was revoked. */
  const revoke = useCallback(
    async (account: Address, chainId: number, list: readonly OpenAllowance[]): Promise<boolean> => {
      if (list.length === 0) return true;
      try {
        if (!(list.length > 1 && (await revokeBatch(account, chainId, list)))) {
          for (const a of list) await revokeOne(account, chainId, a);
        }
        setProgress({ phase: "done", count: list.length });
        return true;
      } catch (err) {
        setProgress({ phase: "failed", failure: err instanceof RevokeError ? err.failure : classifyTradeError(err, "approve") });
        return false;
      }
    },
    [revokeBatch, revokeOne],
  );

  return { progress, revoke, reset };
}
