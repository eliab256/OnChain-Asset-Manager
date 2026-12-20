import type { MethodParameters } from "@oam/sdk";
import { timelockControllerAbi } from "@oam/abi";
import { encodeFunctionData, zeroHash, type Address, type Hex } from "viem";
import type { Schemas } from "../../api/schema.generated";
import type { TradeFailure } from "../trade/tradeErrors";

/** One decoded argument as text: integers already arrive as decimal strings, tuples as arrays. */
export function formatArg(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return `[${value.map(formatArg).join(", ")}]`;
  if (typeof value === "object") {
    return `{ ${Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${k}: ${formatArg(v)}`)
      .join(", ")} }`;
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Result of an eth_call simulation at the latest block. */
export type Simulation = { state: "pending" } | { state: "ok" } | { state: "reverts"; failure: TradeFailure };

/** Why "Execute" is disabled, in the order the user can act on it. */
export type ExecuteBlocker =
  | { kind: "executed" }
  | { kind: "signatures"; missing: number }
  | { kind: "funds" }
  | { kind: "simulating" }
  | { kind: "reverts"; failure: TradeFailure };

/**
 * The MultiSig's own checks first (executed, confirmations), then the ETH balance for a proposal with value, then the
 * simulation of executeTransaction from the connected owner at the latest block: a call that would revert never
 * reaches the wallet (docs/front-end.md, "Execution buttons").
 */
export function executeBlocker(p: {
  executed: boolean;
  confirmations: bigint;
  required: bigint;
  value: bigint;
  /** ETH balance of the MultiSig, wei; undefined while unknown. */
  balance: bigint | undefined;
  simulation: Simulation;
}): ExecuteBlocker | null {
  if (p.executed) return { kind: "executed" };
  if (p.confirmations < p.required) return { kind: "signatures", missing: Number(p.required - p.confirmations) };
  if (p.value > 0n && (p.balance === undefined || p.balance < p.value)) return { kind: "funds" };
  if (p.simulation.state === "pending") return { kind: "simulating" };
  if (p.simulation.state === "reverts") return { kind: "reverts", failure: p.simulation.failure };
  return null;
}

/**
 * Signatures collected by the API that still have to go on-chain with confirmTransactionWithSig: owners not confirmed
 * yet. The contract checks each one again (digest and nonce); a stale one fails its simulation and isn't sent.
 */
export function signaturesToSubmit(
  signatures: readonly Schemas["MultisigSignature"][],
  confirmed: (owner: string) => boolean,
): Schemas["MultisigSignature"][] {
  return signatures.filter((s) => !confirmed(s.signer));
}

/**
 * TimelockController.execute / executeBatch for a scheduled operation, to be proposed through the MultiSig (the only
 * executor). Null when the salt isn't known: the call can't be rebuilt.
 * Encoded here and not in the SDK, which leaves the Timelock and upgrades out (packages/sdk/sdk.md).
 */
export function timelockExecuteCall(op: Pick<Schemas["TimelockOperation"], "calls" | "predecessor" | "salt">, timelock: Address): MethodParameters | null {
  if (op.salt === null || op.calls.length === 0) return null;
  const predecessor = (op.predecessor || zeroHash) as Hex;
  const salt = op.salt as Hex;
  const calls = [...op.calls].sort((a, b) => a.callIndex - b.callIndex);
  const first = calls[0];
  const calldata =
    calls.length === 1 && first
      ? encodeFunctionData({
          abi: timelockControllerAbi,
          functionName: "execute",
          args: [first.target as Address, BigInt(first.value), first.data as Hex, predecessor, salt],
        })
      : encodeFunctionData({
          abi: timelockControllerAbi,
          functionName: "executeBatch",
          args: [calls.map((c) => c.target as Address), calls.map((c) => BigInt(c.value)), calls.map((c) => c.data as Hex), predecessor, salt],
        });
  return { to: timelock, calldata, value: 0n };
}

/** "60" or "60.5" (percent of asset0) as a weight in 1e6; null when it isn't a number with at most 4 decimals in (0, 100). */
export function parseWeightPercent(input: string): bigint | null {
  const match = /^\s*(\d{1,3})(?:[.,](\d{1,4}))?\s*$/.exec(input);
  if (!match) return null;
  const weight = BigInt(match[1] ?? "0") * 10_000n + BigInt((match[2] ?? "").padEnd(4, "0"));
  return weight > 0n && weight < 1_000_000n ? weight : null;
}

/**
 * Where a delayed action stands at chain time `nowMs`: before `executableAt` it waits, until `expiresAt` it can run,
 * then it can no longer (weights and feeds have a 3-day window). Chain time, never the browser clock.
 */
export function windowState(nowMs: number, executableAt: string, expiresAt: string): "WAITING" | "OPEN" | "EXPIRED" {
  if (nowMs < Date.parse(executableAt)) return "WAITING";
  return nowMs < Date.parse(expiresAt) ? "OPEN" : "EXPIRED";
}
