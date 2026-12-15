import type { AuthenticationStatus } from "@rainbow-me/rainbowkit";
import { createContext, useContext } from "react";

export interface SiweState {
  /** RainbowKit's view: authenticated when the API session's group holds the connected wallet. */
  status: AuthenticationStatus;
  /** False while the API is unreachable: the wallet then connects without signing in, so on-chain actions still work. */
  enabled: boolean;
  /** Wallet that signed, lowercase; null without a session. */
  sessionAddress: string | null;
  /** The session's wallet group, lowercase (the signer alone when it has no links). */
  group: readonly string[];
  /** Ends this session (DELETE /v1/session). */
  logout: () => Promise<void>;
  /** Ends every session of the signer (DELETE /v1/sessions). */
  logoutAll: () => Promise<void>;
}

export const SiweContext = createContext<SiweState | null>(null);

export function useSiwe(): SiweState {
  const value = useContext(SiweContext);
  if (!value) throw new Error("useSiwe must be used inside <SiweProvider>");
  return value;
}
