// Sign-In with Ethereum through RainbowKit's authentication provider and the API's session cookie.
// RainbowKit asks for the signature right after the wallet connects, and cancelling disconnects the wallet
// (decided on 2026-12-15: signing in is part of connecting). The session covers the whole group of linked wallets.
import { createAuthenticationAdapter, RainbowKitAuthenticationProvider } from "@rainbow-me/rainbowkit";
import { useQueryClient, type Query } from "@tanstack/react-query";
import { useCallback, useMemo, type ReactNode } from "react";
import { useAccount, useConfig } from "wagmi";
import { getAccount } from "wagmi/actions";
import { api, apiClient } from "../api/client";
import { ApiError } from "../api/errors";
import { SiweContext, type SiweState } from "./siwe-state";
import { buildSiweMessage } from "./siweMessage";
import { authenticationStatus, retryWhileBusy } from "./siweStatus";

/**
 * Queries whose answer depends on the session: the session, every /me route, and the positions of an address, whose
 * `personal` part (cost and PnL) the API fills only for a session of the address's group.
 */
function isSessionQuery(query: Query): boolean {
  const path = query.queryKey[1];
  return typeof path === "string" && (path === "/v1/session" || path.includes("/me") || path.includes("/users/"));
}

export function SiweProvider({ children }: { children: ReactNode }) {
  const config = useConfig();
  const queryClient = useQueryClient();
  const account = useAccount();

  // A busy API (429, 503) is retried at the pace of Retry-After; an unreachable one isn't, so authentication turns off
  // at once (below).
  const session = api.useQuery("get", "/v1/session", {}, { retry: retryWhileBusy });
  const sessionData = session.data?.data ?? null;
  const linked = api.useQuery("get", "/v1/me/wallets", {}, { enabled: sessionData !== null, retry: retryWhileBusy });

  const sessionAddress = sessionData?.address.toLowerCase() ?? null;
  const group = useMemo(
    () => linked.data?.data.wallets.map((w) => w.address.toLowerCase()) ?? (sessionAddress ? [sessionAddress] : []),
    [linked.data, sessionAddress],
  );
  // An API that doesn't answer can't sign anyone in: authentication steps aside instead of disconnecting every wallet.
  // (The hook types the error as the API's problem body; the client middleware actually throws an ApiError.)
  const sessionError: unknown = session.error;
  const enabled = !(sessionError instanceof ApiError && sessionError.code === "API_UNREACHABLE");
  const connected = account.address?.toLowerCase();

  const status = authenticationStatus({
    session: { isPending: session.isPending, error: sessionError, data: session.data?.data },
    linked: { isPending: sessionData !== null && linked.isPending, error: linked.error, loaded: linked.data !== undefined, group },
    connected,
  });

  const refreshSession = useCallback(() => queryClient.invalidateQueries({ predicate: isSessionQuery }), [queryClient]);

  const logout = useCallback(async () => {
    try {
      await apiClient.DELETE("/v1/session");
    } catch (err) {
      // No session left on the server (expired, revoked elsewhere): the outcome the user wanted.
      if (!(err instanceof ApiError && err.code === "SESSION_REQUIRED")) throw err;
    }
    await refreshSession();
  }, [refreshSession]);

  const logoutAll = useCallback(async () => {
    await apiClient.DELETE("/v1/sessions");
    await refreshSession();
  }, [refreshSession]);

  const adapter = useMemo(
    () =>
      createAuthenticationAdapter<string>({
        getNonce: async () => {
          const { data } = await apiClient.GET("/v1/siwe/nonce");
          if (!data) throw new Error("No nonce");
          return data.data.nonce;
        },
        createMessage: ({ address, chainId, nonce }) =>
          buildSiweMessage({ address, chainId, nonce, now: new Date(), host: window.location.host, origin: window.location.origin }),
        verify: async ({ message, signature }) => {
          try {
            await apiClient.POST("/v1/siwe/verify", { body: { message, signature } });
            await refreshSession();
            return true;
          } catch {
            return false;
          }
        },
        // RainbowKit calls this on disconnect and on every account switch in the wallet. Only a disconnection ends
        // the server session: after a switch the status is recomputed, so a wallet of the same group keeps it and
        // any other wallet is asked to sign in (docs/front-end.md, "Wallet switch").
        signOut: async () => {
          if (getAccount(config).isConnected) return;
          await logout();
        },
      }),
    [config, logout, refreshSession],
  );

  const value = useMemo<SiweState>(
    () => ({ status, enabled, sessionAddress, group, logout, logoutAll }),
    [status, enabled, sessionAddress, group, logout, logoutAll],
  );

  return (
    <SiweContext.Provider value={value}>
      <RainbowKitAuthenticationProvider adapter={adapter} status={status} enabled={enabled}>
        {children}
      </RainbowKitAuthenticationProvider>
    </SiweContext.Provider>
  );
}
