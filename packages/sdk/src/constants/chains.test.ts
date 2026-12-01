import { supportedChainIds } from "@oam/abi";
import { mainnet, sepolia } from "viem/chains";
import { describe, expect, it } from "vitest";
import { anvil, ANVIL_CHAIN_ID, knownChains, MAINNET_FORK_CHAIN_ID, mainnetFork, supportedChains } from "./chains.js";

describe("chains", () => {
  it("anvil is 31337 and the mainnet fork 31338 (FORK_CHAIN_ID in the Makefile), never 1", () => {
    expect(ANVIL_CHAIN_ID).toBe(31337);
    expect(MAINNET_FORK_CHAIN_ID).toBe(31338);
    expect(anvil.id).toBe(ANVIL_CHAIN_ID);
    expect(mainnetFork.id).toBe(MAINNET_FORK_CHAIN_ID);
  });

  it("the fork definition uses ETH with 18 decimals and the local RPC", () => {
    expect(mainnetFork.nativeCurrency).toEqual({ name: "Ether", symbol: "ETH", decimals: 18 });
    expect(mainnetFork.rpcUrls.default.http).toEqual(["http://127.0.0.1:8545"]);
  });

  it("supportedChains lists exactly anvil and the fork", () => {
    expect(supportedChains.map((chain) => chain.id)).toEqual([31337, 31338]);
  });

  // supportedChains drops ids without a knownChains entry, so a new deployments/<chainId>.json on an
  // unknown chain would vanish silently from the SDK: these two tests turn that into a failure.
  it("every chain id with a deployment file has an entry in knownChains", () => {
    const missing = supportedChainIds.filter((chainId) => knownChains[chainId] === undefined);
    expect(missing).toEqual([]);
  });

  it("supportedChains has exactly the ids of supportedChainIds, in the same order", () => {
    expect(supportedChains.map((chain) => chain.id)).toEqual([...supportedChainIds]);
  });

  it("knownChains maps 1 to viem mainnet and 11155111 to viem sepolia", () => {
    expect(knownChains[1]).toBe(mainnet);
    expect(knownChains[11155111]).toBe(sepolia);
  });

  // A key that differs from its chain's id would make supportedChains return a chain for the wrong network.
  it("every knownChains key equals the id of its chain", () => {
    for (const [key, chain] of Object.entries(knownChains)) {
      expect(chain.id).toBe(Number(key));
    }
  });
});
