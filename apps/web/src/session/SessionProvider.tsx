import { useConnectModal } from "@rainbow-me/rainbowkit";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAccount, useDisconnect, useSwitchChain } from "wagmi";
import { readStorage, writeStorage } from "../lib/storage";
import { isMultisigOwner, sameAddress, walletGroup } from "../mock/accounts";
import { CHAINS, SessionContext, type ChainKey, type SessionValue } from "./context";
import { SignInDialog } from "./SessionDialogs";

const KEY = "oam.session";

interface Stored {
  /** Wallet that signed the SIWE message; the session covers its whole wallet group. */
  sessionAddress: string | null;
  /** Chain shown while no wallet is connected (and the one asked to the wallet on connect). */
  chain: ChainKey;
}

function load(): Stored {
  const fallback: Stored = { sessionAddress: null, chain: "anvil" };
  const raw = readStorage(KEY);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<Stored>;
    return {
      sessionAddress: typeof parsed.sessionAddress === "string" ? parsed.sessionAddress : null,
      chain: parsed.chain === "fork" ? "fork" : "anvil",
    };
  } catch {
    return fallback;
  }
}

function chainKeyOf(id: number | undefined): ChainKey | null {
  if (id === CHAINS.anvil.id) return "anvil";
  if (id === CHAINS.fork.id) return "fork";
  return null;
}

// Connection through wagmi and RainbowKit; the SIWE sign-in is still simulated until the API is wired.
export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<Stored>(load);
  const [signInOpen, setSignInOpen] = useState(false);
  const connectAfterDisconnect = useRef(false);
  const account = useAccount();
  const { disconnect: wagmiDisconnect } = useDisconnect();
  const { switchChain } = useSwitchChain();
  const { openConnectModal } = useConnectModal();

  useEffect(() => {
    writeStorage(KEY, JSON.stringify(state));
  }, [state]);

  // "Change wallet": RainbowKit opens its modal only while disconnected, so wait for the disconnection.
  useEffect(() => {
    if (connectAfterDisconnect.current && openConnectModal) {
      connectAfterDisconnect.current = false;
      openConnectModal();
    }
  }, [openConnectModal]);

  const address = account.address ?? null;
  const { sessionAddress } = state;
  // The wallet's chain when it is one of ours, otherwise the one picked in the header.
  const chain = chainKeyOf(account.chainId) ?? state.chain;

  // A session stays valid while the connected wallet is in the group of the wallet that signed.
  const signedIn =
    !!address && !!sessionAddress && walletGroup(sessionAddress).some((w) => sameAddress(w.address, address));

  const disconnect = useCallback(() => wagmiDisconnect(), [wagmiDisconnect]);
  const signIn = useCallback(() => {
    setState((s) => ({ ...s, sessionAddress: address }));
    setSignInOpen(false);
  }, [address]);
  const signOut = useCallback(() => setState((s) => ({ ...s, sessionAddress: null })), []);
  const setChain = useCallback(
    (next: ChainKey) => {
      setState((s) => ({ ...s, chain: next }));
      if (account.isConnected) switchChain({ chainId: CHAINS[next].id });
    },
    [account.isConnected, switchChain],
  );
  const openConnect = useCallback(() => openConnectModal?.(), [openConnectModal]);
  const changeWallet = useCallback(() => {
    connectAfterDisconnect.current = true;
    wagmiDisconnect();
  }, [wagmiDisconnect]);
  const openSignIn = useCallback(() => setSignInOpen(true), []);
  const closeSignIn = useCallback(() => setSignInOpen(false), []);

  const value = useMemo<SessionValue>(
    () => ({
      address,
      signedIn,
      chain,
      isAdmin: signedIn && isMultisigOwner(address),
      disconnect,
      signIn,
      signOut,
      setChain,
      openConnect,
      changeWallet,
      openSignIn,
    }),
    [address, signedIn, chain, disconnect, signIn, signOut, setChain, openConnect, changeWallet, openSignIn],
  );

  return (
    <SessionContext.Provider value={value}>
      {children}
      <SignInDialog open={signInOpen} onClose={closeSignIn} address={address} chainId={CHAINS[chain].id} onSign={signIn} />
    </SessionContext.Provider>
  );
}
