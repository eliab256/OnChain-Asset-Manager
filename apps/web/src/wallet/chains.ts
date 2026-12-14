import { defineChain } from "viem";

const DEFAULT_RPC = "http://127.0.0.1:8545";
const NATIVE = { name: "Ether", symbol: "ETH", decimals: 18 } as const;

/** Plain anvil with the mock feeds (make anvil / make dev). */
export const anvilChain = defineChain({
  id: 31337,
  name: "Anvil",
  nativeCurrency: NATIVE,
  rpcUrls: { default: { http: [import.meta.env.VITE_RPC_URL_31337 || DEFAULT_RPC] } },
  testnet: true,
});

/** Mainnet fork with chain id 31338 (make anvil-fork / DEV_PROFILE=fork). */
export const forkChain = defineChain({
  id: 31338,
  name: "Mainnet fork",
  nativeCurrency: NATIVE,
  rpcUrls: { default: { http: [import.meta.env.VITE_RPC_URL_31338 || DEFAULT_RPC] } },
  testnet: true,
});

export const WALLET_CHAINS = [anvilChain, forkChain] as const;
