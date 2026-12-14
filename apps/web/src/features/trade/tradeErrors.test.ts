import { encodeProtocolError } from "@oam/sdk";
import { BaseError, CallExecutionError, RpcRequestError, UserRejectedRequestError } from "viem";
import { describe, expect, it } from "vitest";
import { classifyTradeError, permitFallbackAdvised } from "./tradeErrors";

/** What viem throws for an eth_call that reverts with `data`. */
function revertWith(data: `0x${string}`): BaseError {
  const rpc = new RpcRequestError({ body: {}, url: "http://localhost", error: { code: 3, message: "execution reverted", data } });
  return new CallExecutionError(rpc, {});
}

describe("classifyTradeError", () => {
  it("recognizes a rejection in the wallet", () => {
    expect(classifyTradeError(new UserRejectedRequestError(new Error("User rejected")), "buy")).toEqual({ kind: "rejected" });
    expect(classifyTradeError({ code: 4001, message: "rejected" }, "buy")).toEqual({ kind: "rejected" });
  });

  it("maps the protocol errors the user can act on", () => {
    expect(classifyTradeError(revertWith(encodeProtocolError({ errorName: "Index__ToleranceExceeded" })), "buy")).toEqual({ kind: "slippage" });
    expect(classifyTradeError(revertWith(encodeProtocolError({ errorName: "PriceFeedManager__PriceIsStale" })), "buy")).toEqual({
      kind: "stalePrice",
    });
    expect(
      classifyTradeError(revertWith(encodeProtocolError({ errorName: "Router__InsufficientUsdcBalance", args: [1n, 2n] })), "buy"),
    ).toEqual({ kind: "insufficient" });
  });

  it("keeps the name of other protocol errors", () => {
    expect(classifyTradeError(revertWith(encodeProtocolError({ errorName: "Router__InvalidTolerance" })), "buy")).toEqual({
      kind: "revert",
      errorName: "Router__InvalidTolerance",
    });
  });

  it("treats a revert outside the protocol ABIs as unknown, and advises approve for it in a permit buy", () => {
    // Error(string) of a token refusing the permit: "EIP2612: invalid signature"
    const failure = classifyTradeError(
      revertWith("0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000001a454950323631323a20696e76616c6964207369676e6174757265000000000000"),
      "buy",
    );
    expect(failure).toEqual({ kind: "unknownRevert" });
    expect(permitFallbackAdvised(failure)).toBe(true);
    expect(permitFallbackAdvised({ kind: "slippage" })).toBe(false);
  });
});
