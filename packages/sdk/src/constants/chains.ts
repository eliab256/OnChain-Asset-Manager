import { ANVIL_CHAIN_ID, MAINNET_FORK_CHAIN_ID, supportedChainIds } from "@oam/abi";
import { defineChain, type Chain } from "viem";
import { anvil, mainnet, sepolia } from "viem/chains";

export { ANVIL_CHAIN_ID, MAINNET_FORK_CHAIN_ID, anvil };

// `make anvil-fork` runs the mainnet fork with its own chain id, so wallets never mistake it for mainnet.
export const mainnetFork = defineChain({
  id: MAINNET_FORK_CHAIN_ID,
  name: "Mainnet fork",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
});

/**
 * Every chain the protocol could be deployed on, by chain id. A chain is supported only when @oam/abi has its
 * deployments/<chainId>.json; a deployment on a chain missing here fails the chains test.
 */
export const knownChains: Readonly<Record<number, Chain>> = {
  [mainnet.id]: mainnet,
  [sepolia.id]: sepolia,
  [anvil.id]: anvil,
  [mainnetFork.id]: mainnetFork,
};

/** The known chains with a deployment, in the order of supportedChainIds (ascending chain id). */
export const supportedChains: readonly Chain[] = supportedChainIds.flatMap((chainId) => {
  const chain = knownChains[chainId];
  return chain === undefined ? [] : [chain];
});
