import { describe, expect, it, vi } from "vitest";
import { addressUrl, txUrl } from "./explorer";

// Only mainnet has an explorer here; the real served chains depend on the environment.
vi.mock("../wallet/chains", () => ({
  servedChain: (chainId: number) =>
    chainId === 1 ? { id: 1, blockExplorers: { default: { name: "Etherscan", url: "https://etherscan.io" } } } : chainId === 31337 ? { id: 31337 } : undefined,
}));

describe("explorer links", () => {
  it("builds transaction and address links on a chain with an explorer", () => {
    expect(txUrl(1, "0xabc")).toBe("https://etherscan.io/tx/0xabc");
    expect(addressUrl(1, "0xdef")).toBe("https://etherscan.io/address/0xdef");
  });

  it("has no link on a chain without an explorer or not served", () => {
    expect(txUrl(31337, "0xabc")).toBeUndefined();
    expect(addressUrl(31337, "0xdef")).toBeUndefined();
    expect(txUrl(5, "0xabc")).toBeUndefined();
  });
});
