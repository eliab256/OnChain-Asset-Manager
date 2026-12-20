// Anvil test accounts as one-click wallets, for development only (VITE_DEV_WALLETS=true).
// Anvil keeps its default accounts unlocked, so the connector forwards every call that needs a
// signature (eth_sendTransaction, personal_sign, eth_signTypedData_v4) to the node, which signs.
// Nothing here holds a private key.
import type { Wallet } from "@rainbow-me/rainbowkit";
import { createConnector } from "wagmi";
import { getAddress, http, numberToHex, SwitchChainError, type Address, type EIP1193RequestFn } from "viem";
import { readStorage, writeStorage } from "../lib/storage";
import { LOCAL_CHAIN_IDS } from "./chains";

/** anvil default accounts 1-5; 1-3 are the MultiSig owners of the local deploy (contracts/script/CodeConstants.sol). */
interface DemoAccount {
  address: string;
  label: string;
  role: "owner" | "investor";
}

const DEMO_ACCOUNTS: DemoAccount[] = [
  { address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", label: "Owner 1", role: "owner" },
  { address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", label: "Owner 2", role: "owner" },
  { address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906", label: "Owner 3", role: "owner" },
  { address: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65", label: "Investor A", role: "investor" },
  { address: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc", label: "Investor B", role: "investor" },
];

const ICON_OWNER =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/></svg>',
  );
const ICON_INVESTOR =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18M16 14h2"/></svg>',
  );

type Provider = { request: EIP1193RequestFn };

// Chain shared by all the test accounts and kept across reloads, like a real wallet does.
const CHAIN_KEY = "oam.dev-wallet.chain";

function anvilAccountConnector(account: Address, id: string, name: string) {
  const storageKey = `oam.dev-wallet.${id}`;
  let connected = false;
  let chainId: number | undefined = Number(readStorage(CHAIN_KEY)) || undefined;

  return createConnector<Provider>((config) => {
    // Only the local chains: on a public chain anvil doesn't hold the keys of these accounts.
    const localChains = config.chains.filter((c) => LOCAL_CHAIN_IDS.includes(c.id));
    const chainOf = (target: number) => localChains.find((c) => c.id === target);
    const current = () => chainOf(chainId ?? -1) ?? localChains[0] ?? config.chains[0];

    const request: EIP1193RequestFn = ({ method, params }) => {
      switch (method) {
        case "eth_accounts":
          return Promise.resolve((connected ? [account] : []) as never);
        case "eth_requestAccounts":
          return Promise.resolve([account] as never);
        case "eth_chainId":
          return Promise.resolve(numberToHex(current().id) as never);
        case "wallet_switchEthereumChain": {
          const target = Number((params as [{ chainId: string }])[0].chainId);
          if (!chainOf(target)) return Promise.reject(new SwitchChainError(new Error(`Chain ${target} is not configured`)));
          chainId = target;
          writeStorage(CHAIN_KEY, String(target));
          config.emitter.emit("change", { chainId: target });
          return Promise.resolve(null as never);
        }
        default: {
          const chain = current();
          const transport = http(chain.rpcUrls.default.http[0])({ chain, retryCount: 0 });
          return transport.request({ method, params } as never) as never;
        }
      }
    };
    const provider: Provider = { request };

    return {
      id,
      name,
      type: "anvilAccount",
      async connect<withCapabilities extends boolean = false>(parameters?: { chainId?: number; withCapabilities?: withCapabilities | boolean }) {
        if (parameters?.chainId && parameters.chainId !== current().id) await this.switchChain?.({ chainId: parameters.chainId });
        connected = true;
        writeStorage(storageKey, "1");
        return { accounts: [getAddress(account)] as never, chainId: current().id };
      },
      disconnect() {
        connected = false;
        writeStorage(storageKey, null);
        return Promise.resolve();
      },
      getAccounts() {
        return Promise.resolve(connected ? [getAddress(account)] : []);
      },
      getChainId() {
        return Promise.resolve(current().id);
      },
      getProvider() {
        return Promise.resolve(provider);
      },
      isAuthorized() {
        // Reconnect after a reload only if this account was the one left connected.
        connected = readStorage(storageKey) === "1";
        return Promise.resolve(connected);
      },
      async switchChain({ chainId: target }) {
        const chain = chainOf(target);
        if (!chain) throw new SwitchChainError(new Error(`Chain ${target} is not configured`));
        await request({ method: "wallet_switchEthereumChain", params: [{ chainId: numberToHex(target) }] } as never);
        return chain;
      },
      onAccountsChanged() {},
      onChainChanged(next) {
        config.emitter.emit("change", { chainId: Number(next) });
      },
      onDisconnect() {
        connected = false;
        config.emitter.emit("disconnect");
      },
    };
  });
}

function anvilWallet(a: DemoAccount, index: number): () => Wallet {
  const id = `anvil-account-${index}`;
  const name = `${a.label} · ${a.address.slice(0, 6)}…${a.address.slice(-4)}`;
  return () => ({
    id,
    name,
    iconUrl: a.role === "owner" ? ICON_OWNER : ICON_INVESTOR,
    iconBackground: a.role === "owner" ? "#a5661a" : "#7050a8",
    installed: true,
    createConnector: (walletDetails) =>
      createConnector((config) => ({ ...anvilAccountConnector(a.address as Address, id, name)(config), ...walletDetails })),
  });
}

/** One wallet per demo account: MultiSig owners 1-3 and two investors. */
export const anvilWallets = DEMO_ACCOUNTS.map(anvilWallet);
