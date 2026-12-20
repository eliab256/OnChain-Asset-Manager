import { createContext, useContext } from "react";

/**
 * Wallet session. The connection comes from wagmi and RainbowKit, the sign-in (`signedIn`) from SIWE and the API's
 * session cookie (src/session/siwe.tsx); a session covers the whole group of linked wallets.
 */
export interface SessionValue {
  address: string | null;
  signedIn: boolean;
  /** Chain of the session: the wallet's when it is a served chain, otherwise the one picked in the header. */
  chainId: number;
  /** Signed in with one of the MultiSig owners: the only case where the admin page exists. */
  isAdmin: boolean;
  /** The connected wallet is a MultiSig owner (read on-chain), signed in or not. */
  isOwner: boolean;
  disconnect: () => void;
  /** True when connecting asks for a sign-in (the API answers); false while it is unreachable. */
  signInRequired: boolean;
  signOut: () => Promise<void>;
  /** Ends every session of the signer, on every device. */
  signOutAll: () => Promise<void>;
  setChain: (chainId: number) => void;
  /** Opens the RainbowKit connect modal (no-op while a wallet is connected). */
  openConnect: () => void;
  /** Disconnects the current wallet and opens the connect modal. */
  changeWallet: () => void;
  /** Opens RainbowKit's sign-in (the connect modal shows it while the wallet isn't signed in). */
  openSignIn: () => void;
}

export const SessionContext = createContext<SessionValue | null>(null);

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used inside <SessionProvider>");
  return value;
}
