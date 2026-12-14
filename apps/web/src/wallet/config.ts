import { connectorsForWallets, type WalletList } from "@rainbow-me/rainbowkit";
import { injectedWallet, metaMaskWallet, rabbyWallet, walletConnectWallet } from "@rainbow-me/rainbowkit/wallets";
import { createConfig, http } from "wagmi";
import { LOCAL_CHAIN_IDS, SERVED_CHAINS } from "./chains";

/** Dev build: the anvil test accounts are listed too. Replaced at build time, so a production bundle drops them. */
export const DEV_WALLETS = import.meta.env.VITE_DEV_WALLETS === "true";

const projectId = import.meta.env.VITE_WALLETCONNECT_PROJECT_ID ?? "";

async function devGroup(): Promise<WalletList> {
  // The test accounts exist only on the local chains: none of them served, no group.
  if (!DEV_WALLETS || !SERVED_CHAINS.some((c) => LOCAL_CHAIN_IDS.includes(c.id))) return [];
  const { anvilWallets } = await import("./devWallets");
  return [{ groupName: "Anvil test accounts (dev)", wallets: anvilWallets }];
}

// MetaMask and WalletConnect need a WalletConnect project id (RainbowKit refuses to build them without one).
// Browser wallets announced through EIP-6963 show up anyway, under "Installed".
const browserWallets: WalletList = [
  {
    groupName: "Wallets",
    wallets: projectId ? [metaMaskWallet, rabbyWallet, walletConnectWallet] : [injectedWallet, rabbyWallet],
  },
];

async function createWagmiConfig() {
  const connectors = connectorsForWallets([...(await devGroup()), ...browserWallets], {
    appName: "OnChain Asset Manager",
    projectId,
  });
  return createConfig({
    chains: SERVED_CHAINS,
    connectors,
    transports: Object.fromEntries(SERVED_CHAINS.map((c) => [c.id, http()])),
  });
}

// Top-level await: the dev wallets module is imported only when the flag is on, so the
// production bundle doesn't contain it at all.
export const wagmiConfig = await createWagmiConfig();
