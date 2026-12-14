import { ContractRevertError, SdkError, toSdkError } from "@oam/sdk";
import { BaseError, UserRejectedRequestError } from "viem";

/** What went wrong in a trade, in the terms the panel explains to the user. */
export type TradeFailure =
  | { kind: "rejected" }
  | { kind: "insufficient" }
  | { kind: "slippage" }
  | { kind: "stalePrice" }
  | { kind: "notInitialized" }
  /** A revert the protocol ABIs don't describe: during a permit buy, a permit the token refused. */
  | { kind: "unknownRevert" }
  | { kind: "revert"; errorName: string }
  | { kind: "network" };

type NamedKind = "insufficient" | "slippage" | "stalePrice" | "notInitialized";

const BY_ERROR_NAME: Record<string, NamedKind | undefined> = {
  Router__InsufficientUsdcBalance: "insufficient",
  Router__InsufficientSharesBalance: "insufficient",
  Index__ToleranceExceeded: "slippage",
  PriceFeedManager__PriceIsStale: "stalePrice",
  PriceFeedManager__PriceFeedRoundStale: "stalePrice",
  PriceFeedManager__PriceFeedNotAvailable: "stalePrice",
  Index__NotInitialized: "notInitialized",
};

function isUserRejection(err: unknown): boolean {
  if (err instanceof BaseError) {
    return err.walk((inner) => inner instanceof UserRejectedRequestError || (inner as { code?: unknown }).code === 4001) !== null;
  }
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === 4001;
}

/** Classifies whatever a read, a simulation, a signature or a transaction threw. */
export function classifyTradeError(err: unknown, context: string): TradeFailure {
  if (isUserRejection(err)) return { kind: "rejected" };
  const sdkError: SdkError = toSdkError(err, context);
  if (sdkError instanceof ContractRevertError) {
    // Error(string) and Panic(uint256) are decoded with their built-in names: not protocol errors (a token refusing a
    // permit reverts with Error("EIP2612: invalid signature") on mainnet USDC).
    if (!sdkError.errorName || sdkError.errorName === "Error" || sdkError.errorName === "Panic") return { kind: "unknownRevert" };
    const kind = BY_ERROR_NAME[sdkError.errorName];
    if (kind) return { kind };
    return { kind: "revert", errorName: sdkError.errorName };
  }
  // A revert without decodable data (an Error(string) of a token, a custom error outside our ABIs).
  if (err instanceof BaseError && err.walk((inner) => (inner as { name?: string }).name === "CallExecutionError" || (inner as { name?: string }).name === "ExecutionRevertedError")) {
    return { kind: "unknownRevert" };
  }
  return { kind: "network" };
}

/**
 * A permit buy that fails this way is worth retrying with approve: the wallet can't sign typed data, or the token
 * refused the signature (smart accounts and EIP-7702 delegations make USDC verify it with ERC-1271).
 */
export function permitFallbackAdvised(failure: TradeFailure): boolean {
  return failure.kind === "unknownRevert" || failure.kind === "network";
}
