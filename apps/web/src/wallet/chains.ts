// The chains the app serves. A chain is served when all three hold:
//   1. it has a deployment, deployments/<chainId>.json, listed by @oam/abi (supportedChainIds);
//   2. the front-end has a definition for it (below: the two local chains, and the public ones from viem/chains);
//   3. VITE_RPC_URL_<chainId> is set: no fallback to a public RPC with unknown limits, no implicit localhost.
// So a production build serves only the chains its environment configures, even though deployments/ also holds
// the local ones.
import { supportedChainIds } from "@oam/abi";
import { defineChain, type Chain } from "viem";
import { mainnet, sepolia } from "viem/chains";

const NATIVE = { name: "Ether", symbol: "ETH", decimals: 18 } as const;
const NO_RPC = { default: { http: [] as string[] } };

/** Plain anvil with the mock feeds (make anvil / make dev). */
const anvilChain = defineChain({ id: 31337, name: "Anvil", nativeCurrency: NATIVE, rpcUrls: NO_RPC, testnet: true });
/** Mainnet fork with chain id 31338 (make anvil-fork / DEV_PROFILE=fork). */
const forkChain = defineChain({ id: 31338, name: "Mainnet fork", nativeCurrency: NATIVE, rpcUrls: NO_RPC, testnet: true });

/** Chains run on this machine: the only ones where the anvil test wallets exist. */
export const LOCAL_CHAIN_IDS: readonly number[] = [anvilChain.id, forkChain.id];

const DEFINITIONS: readonly Chain[] = [anvilChain, forkChain, mainnet, sepolia];

function rpcUrl(chainId: number): string | undefined {
  const value = (import.meta.env as Record<string, string | undefined>)[`VITE_RPC_URL_${chainId}`];
  return value?.trim() || undefined;
}

function servedChains(): Chain[] {
  const served: Chain[] = [];
  for (const chainId of supportedChainIds as readonly number[]) {
    const definition = DEFINITIONS.find((c) => c.id === chainId);
    const url = rpcUrl(chainId);
    if (!definition || !url) {
      if (import.meta.env.DEV) {
        console.warn(`Chain ${chainId} has a deployment but is not served: ${definition ? `set VITE_RPC_URL_${chainId}` : "no chain definition in src/wallet/chains.ts"}.`);
      }
      continue;
    }
    served.push({ ...definition, rpcUrls: { default: { http: [url] } } });
  }
  return served;
}

const SERVED = servedChains();
const [FIRST, ...REST] = SERVED;
if (!FIRST) {
  throw new Error("No chain to serve: set VITE_RPC_URL_<chainId> for a chain with a deployments/<chainId>.json (see apps/web/.env.example).");
}

/** Served chains, never empty (wagmi needs at least one). */
export const SERVED_CHAINS: readonly [Chain, ...Chain[]] = [FIRST, ...REST];

export function isServedChain(chainId: number | undefined): chainId is number {
  return chainId !== undefined && SERVED_CHAINS.some((c) => c.id === chainId);
}

export function servedChain(chainId: number): Chain | undefined {
  return SERVED_CHAINS.find((c) => c.id === chainId);
}

/** VITE_DEFAULT_CHAIN_ID when it is served, otherwise the first served chain. */
export const DEFAULT_CHAIN_ID: number = (() => {
  const wanted = Number(import.meta.env.VITE_DEFAULT_CHAIN_ID);
  return isServedChain(wanted) ? wanted : FIRST.id;
})();
