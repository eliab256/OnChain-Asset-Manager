import {
  buildPermitTypedData,
  Erc20Manager,
  permitDomainFromEip712Domain,
  RouterManager,
  splitPermitSignature,
  type MethodParameters,
  type PermitDomain,
} from "@oam/sdk";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import type { Address, Hash, TransactionReceipt } from "viem";
import { useConfig } from "wagmi";
import { call, getBlock, readContract, sendTransaction, signTypedData, waitForTransactionReceipt } from "wagmi/actions";
import type { ApiChainId } from "../../api/chain";
import { waitForIndexer } from "../../api/waitForIndexer";
import { PERMIT_VALIDITY_SECONDS } from "./amounts";
import { classifyTradeError, permitFallbackAdvised, type TradeFailure } from "./tradeErrors";
import type { TradeContracts } from "./useTradeReads";

export type TradeStep = "permit" | "approve" | "buy" | "sell";

export type TradeProgress =
  | { phase: "idle" }
  /** `wallet`: waiting for the user in the wallet; `pending`: the transaction is on its way. */
  | { phase: "running"; steps: TradeStep[]; current: TradeStep; status: "simulating" | "wallet" | "pending"; hash?: Hash }
  | { phase: "indexing"; hash: Hash }
  | { phase: "done"; side: "buy" | "sell"; hash: Hash; indexed: boolean }
  | { phase: "failed"; failure: TradeFailure; step: TradeStep; permitFallback: boolean };

export interface BuyRequest {
  contracts: TradeContracts;
  account: Address;
  usdcAmount: bigint;
  tolerance: bigint;
  usePermit: boolean;
  /** Current USDC allowance of the account to the Index: approve only when it doesn't cover the amount. */
  allowance: bigint;
}

export interface SellRequest {
  contracts: TradeContracts;
  account: Address;
  sharesAmount: bigint;
  tolerance: bigint;
}

class StepError extends Error {
  constructor(
    readonly step: TradeStep,
    readonly failure: TradeFailure,
  ) {
    super(failure.kind);
  }
}

/**
 * Runs a buy or a sell: every transaction is simulated with eth_call from the account before the wallet is asked,
 * then sent, then its receipt awaited; at the end the API is given time to index the block and every query is
 * refreshed. Works on any chain with a deployment: nothing here assumes anvil or the test wallets.
 */
export function useTradeAction(apiChainId: ApiChainId) {
  const config = useConfig();
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<TradeProgress>({ phase: "idle" });

  const reset = useCallback(() => setProgress({ phase: "idle" }), []);

  /** Simulate, send, wait. Throws StepError with the reason. */
  const execute = useCallback(
    async (step: TradeStep, steps: TradeStep[], account: Address, chainId: number, tx: MethodParameters): Promise<TransactionReceipt> => {
      const request = { account, to: tx.to, data: tx.calldata, value: tx.value, chainId };
      setProgress({ phase: "running", steps, current: step, status: "simulating" });
      try {
        await call(config, request);
      } catch (err) {
        throw new StepError(step, classifyTradeError(err, step));
      }
      setProgress({ phase: "running", steps, current: step, status: "wallet" });
      let hash: Hash;
      try {
        hash = await sendTransaction(config, request);
      } catch (err) {
        throw new StepError(step, classifyTradeError(err, step));
      }
      setProgress({ phase: "running", steps, current: step, status: "pending", hash });
      const receipt = await waitForTransactionReceipt(config, { hash, chainId });
      // Mined but reverted: the state changed between simulation and inclusion (price, balance).
      if (receipt.status !== "success") {
        try {
          await call(config, { ...request, blockNumber: receipt.blockNumber });
        } catch (err) {
          throw new StepError(step, classifyTradeError(err, step));
        }
        throw new StepError(step, { kind: "unknownRevert" });
      }
      return receipt;
    },
    [config],
  );

  const finish = useCallback(
    async (side: "buy" | "sell", receipt: TransactionReceipt) => {
      setProgress({ phase: "indexing", hash: receipt.transactionHash });
      const indexed = await waitForIndexer(apiChainId, receipt.blockNumber);
      await queryClient.invalidateQueries();
      setProgress({ phase: "done", side, hash: receipt.transactionHash, indexed });
    },
    [apiChainId, queryClient],
  );

  const fail = useCallback((err: unknown, fallbackStep: TradeStep, permitBuy: boolean) => {
    const { step, failure } = err instanceof StepError ? err : { step: fallbackStep, failure: classifyTradeError(err, fallbackStep) };
    setProgress({ phase: "failed", failure, step, permitFallback: permitBuy && step !== "approve" && permitFallbackAdvised(failure) });
  }, []);

  /** EIP-712 domain of the token: ERC-5267 when it has it (OpenZeppelin ERC20Permit), else name() and version() (USDC). */
  const permitDomain = useCallback(
    async (token: Address, chainId: number): Promise<PermitDomain> => {
      try {
        return permitDomainFromEip712Domain(await readContract(config, { ...Erc20Manager.eip712DomainRead(token), chainId }));
      } catch {
        const [name, version] = await Promise.all([
          readContract(config, { ...Erc20Manager.nameRead(token), chainId }),
          readContract(config, { ...Erc20Manager.versionRead(token), chainId }),
        ]);
        return { name, version, chainId, verifyingContract: token };
      }
    },
    [config],
  );

  /** Resolves true when the trade went through. */
  const buy = useCallback(
    async (req: BuyRequest): Promise<boolean> => {
      const { contracts, account, usdcAmount, tolerance } = req;
      const { chainId, router, usdc, index } = contracts;
      const steps: TradeStep[] = req.usePermit ? ["permit", "buy"] : req.allowance >= usdcAmount ? ["buy"] : ["approve", "buy"];
      try {
        let tx: MethodParameters;
        if (req.usePermit) {
          setProgress({ phase: "running", steps, current: "permit", status: "simulating" });
          let signature: ReturnType<typeof splitPermitSignature>;
          let deadline: bigint;
          let nowSeconds: bigint;
          try {
            // Deadline from chain time, not the browser clock: on a local chain the two can be days apart.
            const [domain, nonce, block] = await Promise.all([
              permitDomain(usdc, chainId),
              readContract(config, { ...Erc20Manager.noncesRead({ token: usdc, owner: account }), chainId }),
              getBlock(config, { chainId }),
            ]);
            nowSeconds = block.timestamp;
            deadline = nowSeconds + PERMIT_VALIDITY_SECONDS;
            setProgress({ phase: "running", steps, current: "permit", status: "wallet" });
            // The Router calls permit(user, index, …): the spender is the Index.
            const typedData = buildPermitTypedData({ domain, owner: account, spender: index, value: usdcAmount, nonce, deadline });
            signature = splitPermitSignature(await signTypedData(config, { account, ...typedData }));
          } catch (err) {
            throw new StepError("permit", classifyTradeError(err, "permit"));
          }
          tx = RouterManager.buyWithPermitCallParameters({ router, index, usdcAmount, tolerance, deadline, nowSeconds, signature });
        } else {
          if (req.allowance < usdcAmount) {
            // Exactly the amount, never unlimited: a forgotten allowance is a risk (docs/front-end.md, open allowances).
            await execute("approve", steps, account, chainId, Erc20Manager.approveCallParameters({ token: usdc, spender: index, amount: usdcAmount }));
          }
          tx = RouterManager.buyCallParameters({ router, index, usdcAmount, tolerance });
        }
        const receipt = await execute("buy", steps, account, chainId, tx);
        await finish("buy", receipt);
        return true;
      } catch (err) {
        fail(err, "buy", req.usePermit);
        return false;
      }
    },
    [config, execute, fail, finish, permitDomain],
  );

  const sell = useCallback(
    async (req: SellRequest): Promise<boolean> => {
      const { contracts, account, sharesAmount, tolerance } = req;
      const { chainId, router, index } = contracts;
      try {
        // No approve: the Index burns the shares of msg.sender directly.
        const receipt = await execute("sell", ["sell"], account, chainId, RouterManager.sellCallParameters({ router, index, sharesAmount, tolerance }));
        await finish("sell", receipt);
        return true;
      } catch (err) {
        fail(err, "sell", false);
        return false;
      }
    },
    [execute, fail, finish],
  );

  return { progress, buy, sell, reset };
}
