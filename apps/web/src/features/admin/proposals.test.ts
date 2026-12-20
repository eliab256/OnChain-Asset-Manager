import { timelockControllerAbi } from "@oam/abi";
import { decodeFunctionData, zeroHash } from "viem";
import { describe, expect, it } from "vitest";
import { executeBlocker, formatArg, parseWeightPercent, signaturesToSubmit, timelockExecuteCall, windowState, type Simulation } from "./proposals";

const TIMELOCK = "0x1000000000000000000000000000000000000008";
const TARGET = "0x2000000000000000000000000000000000000001";
const SALT = `0x${"11".repeat(32)}`;

describe("formatArg", () => {
  it("prints strings, booleans, bigints, arrays and tuples", () => {
    expect(formatArg("600000")).toBe("600000");
    expect(formatArg(true)).toBe("true");
    expect(formatArg(5n)).toBe("5");
    expect(formatArg(null)).toBe("null");
    expect(formatArg(["1", ["a", "b"]])).toBe("[1, [a, b]]");
    expect(formatArg({ fee: "500", hooks: "0x0" })).toBe("{ fee: 500, hooks: 0x0 }");
  });
});

describe("executeBlocker", () => {
  const ok: Simulation = { state: "ok" };
  const base = { executed: false, confirmations: 2n, required: 2n, value: 0n, balance: 0n, simulation: ok };

  it("is null when everything passes", () => {
    expect(executeBlocker(base)).toBeNull();
  });

  it("checks in order: executed, signatures, funds, simulation", () => {
    expect(executeBlocker({ ...base, executed: true, confirmations: 0n })).toEqual({ kind: "executed" });
    expect(executeBlocker({ ...base, confirmations: 0n, simulation: { state: "pending" } })).toEqual({ kind: "signatures", missing: 2 });
    expect(executeBlocker({ ...base, value: 10n, balance: 9n })).toEqual({ kind: "funds" });
    expect(executeBlocker({ ...base, value: 10n, balance: undefined })).toEqual({ kind: "funds" });
    expect(executeBlocker({ ...base, value: 10n, balance: 10n })).toBeNull();
    expect(executeBlocker({ ...base, simulation: { state: "pending" } })).toEqual({ kind: "simulating" });
    const failure = { kind: "revert" as const, errorName: "MultiSig__TxFailed" };
    expect(executeBlocker({ ...base, simulation: { state: "reverts", failure } })).toEqual({ kind: "reverts", failure });
  });
});

describe("signaturesToSubmit", () => {
  const sig = (signer: string) => ({ signer, signature: "0x", nonce: "0", digest: "0x", submittedAt: "", updatedAt: "" });
  it("keeps the signatures of owners not confirmed on-chain", () => {
    const out = signaturesToSubmit([sig("0xa"), sig("0xb")], (owner) => owner === "0xa");
    expect(out.map((s) => s.signer)).toEqual(["0xb"]);
  });
});

describe("timelockExecuteCall", () => {
  const call = (callIndex: number, value = "0") => ({ callIndex, target: TARGET, value, data: `0x0${callIndex}`, decoded: null });

  it("encodes execute for one call, with a zero predecessor when there is none", () => {
    const tx = timelockExecuteCall({ calls: [call(0, "7")], predecessor: "", salt: SALT }, TIMELOCK);
    expect(tx?.to).toBe(TIMELOCK);
    expect(tx?.value).toBe(0n);
    const decoded = decodeFunctionData({ abi: timelockControllerAbi, data: tx?.calldata ?? "0x" });
    expect(decoded.functionName).toBe("execute");
    expect(decoded.args).toEqual([TARGET, 7n, "0x00", zeroHash, SALT]);
  });

  it("encodes executeBatch in call order for several calls", () => {
    const pred = `0x${"22".repeat(32)}`;
    const tx = timelockExecuteCall({ calls: [call(1), call(0)], predecessor: pred, salt: SALT }, TIMELOCK);
    const decoded = decodeFunctionData({ abi: timelockControllerAbi, data: tx?.calldata ?? "0x" });
    expect(decoded.functionName).toBe("executeBatch");
    expect(decoded.args).toEqual([[TARGET, TARGET], [0n, 0n], ["0x00", "0x01"], pred, SALT]);
  });

  it("is null without a salt or without calls", () => {
    expect(timelockExecuteCall({ calls: [call(0)], predecessor: "", salt: null }, TIMELOCK)).toBeNull();
    expect(timelockExecuteCall({ calls: [], predecessor: "", salt: SALT }, TIMELOCK)).toBeNull();
  });
});

describe("parseWeightPercent", () => {
  it("parses a percent into 1e6", () => {
    expect(parseWeightPercent("60")).toBe(600_000n);
    expect(parseWeightPercent(" 60.5 ")).toBe(605_000n);
    expect(parseWeightPercent("33,3333")).toBe(333_333n);
    expect(parseWeightPercent("0.0001")).toBe(1n);
  });
  it("rejects 0, 100 and anything that isn't a percent", () => {
    for (const bad of ["0", "100", "150", "", "abc", "50.12345", "-5"]) expect(parseWeightPercent(bad)).toBeNull();
  });
});

describe("windowState", () => {
  const at = "2026-12-20T00:00:00.000Z";
  const until = "2026-12-23T00:00:00.000Z";
  it("waits before executableAt, is open until expiresAt excluded, then expired", () => {
    expect(windowState(Date.parse(at) - 1, at, until)).toBe("WAITING");
    expect(windowState(Date.parse(at), at, until)).toBe("OPEN");
    expect(windowState(Date.parse(until) - 1, at, until)).toBe("OPEN");
    expect(windowState(Date.parse(until), at, until)).toBe("EXPIRED");
  });
});
