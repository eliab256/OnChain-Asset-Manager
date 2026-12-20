import { useConnectModal } from "@rainbow-me/rainbowkit";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAccount, useDisconnect, useSwitchChain } from "wagmi";
import { readStorage, writeStorage } from "../lib/storage";
import { isOwner, useMultisigOwners } from "../features/admin/owners";
import { DEFAULT_CHAIN_ID, isServedChain } from "../wallet/chains";
import { SessionContext, type SessionValue } from "./context";
import { useSiwe } from "./siwe-state";

const KEY = "oam.session";

interface Stored {
  /** Chain shown while no wallet is connected or the wallet is on a chain the app doesn't serve. */
  chainId: number;
}

function load(): Stored {
  const fallback: Stored = { chainId: DEFAULT_CHAIN_ID };
  const raw = readStorage(KEY);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as { chainId?: unknown };
    // A chain saved by an older build or no longer configured is dropped.
    return { chainId: typeof parsed.chainId === "number" && isServedChain(parsed.chainId) ? parsed.chainId : DEFAULT_CHAIN_ID };
  } catch {
    return fallback;
  }
}

/** Connection through wagmi and RainbowKit, sign-in through SIWE (src/session/siwe.tsx). */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<Stored>(load);
  const account = useAccount();
  const siwe = useSiwe();
  const { disconnect: wagmiDisconnect } = useDisconnect();
  const { switchChain } = useSwitchChain();
  const { openConnectModal } = useConnectModal();
  const connectAfterDisconnect = useRef(false);

  useEffect(() => {
    writeStorage(KEY, JSON.stringify(state));
  }, [state]);

  // "Change wallet": wait until the wallet is really disconnected, then open the modal on the wallet list.
  // - Keyed on the connection and not on openConnectModal: with authentication on, RainbowKit already offers that
  //   function to a connected wallet that hasn't signed in, so its identity doesn't change at the disconnection.
  // - Opened on the next tick: RainbowKit closes every modal on disconnect and when the status turns unauthenticated,
  //   in effects that run after this one (its provider wraps this one), so an immediate open would be closed at once.
  useEffect(() => {
    if (!connectAfterDisconnect.current || account.isConnected || !openConnectModal) return;
    connectAfterDisconnect.current = false;
    // No cleanup: a rerun before the tick (openConnectModal changing identity) must not cancel the opening.
    setTimeout(openConnectModal, 0);
  }, [account.isConnected, openConnectModal]);

  const address = account.address ?? null;
  // The wallet's chain when it is a served one, otherwise the one picked in the header.
  const chainId = isServedChain(account.chainId) ? account.chainId : state.chainId;
  const signedIn = address !== null && siwe.status === "authenticated";
  // Owners from the chain of the session: the admin page follows the deployment, not a list in the code.
  const { owners, isPending: ownersPending } = useMultisigOwners(chainId);
  const owner = isOwner(owners, address);
  // After a reload wagmi reconnects the last wallet: until then the address is null but a session may well exist.
  const reconnecting = account.isReconnecting || account.isConnecting;
  const signInPending = reconnecting || (address !== null && siwe.status === "loading");

  const disconnect = useCallback(() => wagmiDisconnect(), [wagmiDisconnect]);
  const setChain = useCallback(
    (next: number) => {
      if (!isServedChain(next)) return;
      setState({ chainId: next });
      if (account.isConnected) switchChain({ chainId: next });
    },
    [account.isConnected, switchChain],
  );
  const openConnect = useCallback(() => openConnectModal?.(), [openConnectModal]);
  const changeWallet = useCallback(() => {
    connectAfterDisconnect.current = true;
    wagmiDisconnect();
  }, [wagmiDisconnect]);

  const value = useMemo<SessionValue>(
    () => ({
      address,
      signedIn,
      chainId,
      isAdmin: signedIn && owner,
      isOwner: owner,
      signInPending,
      isAdminPending: signInPending || (address !== null && ownersPending),
      signInRequired: siwe.enabled,
      disconnect,
      signOut: siwe.logout,
      signOutAll: siwe.logoutAll,
      setChain,
      openConnect,
      changeWallet,
      openSignIn: openConnect,
    }),
    [address, signedIn, owner, ownersPending, signInPending, chainId, siwe.enabled, siwe.logout, siwe.logoutAll, disconnect, setChain, openConnect, changeWallet],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
