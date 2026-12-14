import { createContext, useContext } from "react";

/**
 * Wallet session. The connection comes from wagmi and RainbowKit; the SIWE sign-in (`signedIn`)
 * is still simulated until the API is wired in phase 6.
 */
export interface SessionValue {
  address: string | null;
  signedIn: boolean;
  /** Chain of the session: the wallet's when it is a served chain, otherwise the one picked in the header. */
  chainId: number;
  /** Signed in with one of the MultiSig owners: the only case where the admin page exists. */
  isAdmin: boolean;
  disconnect: () => void;
  signIn: () => void;
  signOut: () => void;
  setChain: (chainId: number) => void;
  /** Opens the RainbowKit connect modal (no-op while a wallet is connected). */
  openConnect: () => void;
  /** Disconnects the current wallet and opens the connect modal. */
  changeWallet: () => void;
  /** Opens the SIWE sign-in dialog. */
  openSignIn: () => void;
}

export const SessionContext = createContext<SessionValue | null>(null);

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used inside <SessionProvider>");
  return value;
}
