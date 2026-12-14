import { createContext, useContext } from "react";

export type ChainKey = "anvil" | "fork";

export const CHAINS: Record<ChainKey, { id: number }> = {
  anvil: { id: 31337 },
  fork: { id: 31338 },
};

/**
 * Wallet session. The connection comes from wagmi and RainbowKit; the SIWE sign-in (`signedIn`)
 * is still simulated until the API is wired in phase 6.
 */
export interface SessionValue {
  address: string | null;
  signedIn: boolean;
  chain: ChainKey;
  /** Signed in with one of the MultiSig owners: the only case where the admin page exists. */
  isAdmin: boolean;
  disconnect: () => void;
  signIn: () => void;
  signOut: () => void;
  setChain: (chain: ChainKey) => void;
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
