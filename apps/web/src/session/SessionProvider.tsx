import { useConnectModal } from "@rainbow-me/rainbowkit";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAccount, useDisconnect, useSwitchChain } from "wagmi";
import { readStorage, writeStorage } from "../lib/storage";
import { isMultisigOwner, sameAddress, walletGroup } from "../mock/accounts";
import { DEFAULT_CHAIN_ID, isServedChain } from "../wallet/chains";
import { SessionContext, type SessionValue } from "./context";
import { SignInDialog } from "./SessionDialogs";

const KEY = "oam.session";

interface Stored {
  /** Wallet that signed the SIWE message; the session covers its whole wallet group. */
  sessionAddress: string | null;
  /** Chain shown while no wallet is connected or the wallet is on a chain the app doesn't serve. */
  chainId: number;
}

function load(): Stored {
  const fallback: Stored = { sessionAddress: null, chainId: DEFAULT_CHAIN_ID };
  const raw = readStorage(KEY);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as { sessionAddress?: unknown; chainId?: unknown };
    return {
      sessionAddress: typeof parsed.sessionAddress === "string" ? parsed.sessionAddress : null,
      // A chain saved by an older build or no longer configured is dropped.
      chainId: typeof parsed.chainId === "number" && isServedChain(parsed.chainId) ? parsed.chainId : DEFAULT_CHAIN_ID,
    };
  } catch {
    return fallback;
  }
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
  const chainId = isServedChain(account.chainId) ? account.chainId : state.chainId;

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
    (next: number) => {
      if (!isServedChain(next)) return;
      setState((s) => ({ ...s, chainId: next }));
      if (account.isConnected) switchChain({ chainId: next });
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
      chainId,
      isAdmin: signedIn && isMultisigOwner(address),
      disconnect,
      signIn,
      signOut,
      setChain,
      openConnect,
      changeWallet,
      openSignIn,
    }),
    [address, signedIn, chainId, disconnect, signIn, signOut, setChain, openConnect, changeWallet, openSignIn],
  );

  return (
    <SessionContext.Provider value={value}>
      {children}
      <SignInDialog open={signInOpen} onClose={closeSignIn} address={address} chainId={chainId} onSign={signIn} />
    </SessionContext.Provider>
  );
}
