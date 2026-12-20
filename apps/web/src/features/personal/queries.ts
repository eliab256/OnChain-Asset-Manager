import { useQuery, useQueryClient, type Query } from "@tanstack/react-query";
import { useCallback } from "react";
import { useApiChainId, type ApiChainId } from "../../api/chain";
import { api, apiClient } from "../../api/client";
import type { Schemas } from "../../api/schema.generated";
import { useSession } from "../../session/context";
import { retryWhileBusy } from "../../session/siweStatus";

const NOTIFICATIONS_PAGE = 50;

/** Queries whose answer depends on personal data: the session, /me routes and positions (cost and PnL). */
function isPersonalQuery(query: Query): boolean {
  const path = query.queryKey[1];
  return typeof path === "string" && (path === "/v1/session" || path.includes("/me") || path.includes("/users/"));
}

export function useRefreshPersonal() {
  const queryClient = useQueryClient();
  return useCallback(() => queryClient.invalidateQueries({ predicate: isPersonalQuery }), [queryClient]);
}

/**
 * Positions of an address: public data for anyone, cost and PnL of its wallet group (`personal`) only with a session of
 * that group. The API decides, the response has the same shape either way.
 */
export function useUserPositions(address: string | null) {
  const chainId = useApiChainId();
  return api.useQuery(
    "get",
    "/v1/{chainId}/users/{address}/positions",
    { params: { path: { chainId, address: address ?? "" } } },
    { enabled: address !== null },
  );
}

/** Query of the pending transfers, shared by the hook and the live updates (same key, same cache). */
export function pendingTransfersQuery(chainId: ApiChainId) {
  return api.queryOptions("get", "/v1/{chainId}/me/transfer-costs/pending", { params: { path: { chainId } } });
}

/** Query of the latest notification groups, shared by the hook and the live updates (same key, same cache). */
export function notificationsQuery(chainId: ApiChainId) {
  return api.queryOptions("get", "/v1/{chainId}/me/notifications", { params: { path: { chainId }, query: { limit: NOTIFICATIONS_PAGE } } });
}

/** Shares received from another person with no declared price yet. Session only. */
export function usePendingTransfers() {
  const chainId = useApiChainId();
  const { signedIn } = useSession();
  return useQuery({ ...pendingTransfersQuery(chainId), enabled: signedIn });
}

/** Latest notification groups of the session's wallet group. Session only. */
export function useNotifications(): { items: Schemas["NotificationGroup"][]; unread: number; isPending: boolean } {
  const chainId = useApiChainId();
  const { signedIn } = useSession();
  const query = useQuery({ ...notificationsQuery(chainId), enabled: signedIn });
  const items = signedIn ? (query.data?.data ?? []) : [];
  return { items, unread: items.filter((n) => !n.read).length, isPending: signedIn && query.isPending };
}

/** Group of the session: the same query src/session/siwe.tsx reads, so the two never disagree. */
export function useLinkedWallets() {
  const { signedIn } = useSession();
  return api.useQuery("get", "/v1/me/wallets", {}, { enabled: signedIn, retry: retryWhileBusy });
}

export function useMarkNotificationsRead() {
  const chainId = useApiChainId();
  const refresh = useRefreshPersonal();
  return useCallback(
    async (items: readonly Pick<Schemas["NotificationGroup"], "type" | "dedupKey">[]) => {
      if (items.length === 0) return;
      // The API takes at most 100 pairs per call.
      for (let i = 0; i < items.length; i += 100) {
        const chunk = items.slice(i, i + 100).map(({ type, dedupKey }) => ({ type, dedupKey }));
        await apiClient.POST("/v1/{chainId}/me/notifications/read", { params: { path: { chainId } }, body: { items: chunk } });
      }
      await refresh();
    },
    [chainId, refresh],
  );
}

export function useDeclareTransferCost() {
  const chainId = useApiChainId();
  const refresh = useRefreshPersonal();
  return useCallback(
    async (transfer: Pick<Schemas["PendingTransferCost"], "index" | "txHash" | "to">, pricePerShareUsd: bigint) => {
      await apiClient.POST("/v1/{chainId}/me/transfer-costs", {
        params: { path: { chainId } },
        body: { index: transfer.index, txHash: transfer.txHash, recipient: transfer.to, pricePerShareUsd: pricePerShareUsd.toString() },
      });
      await refresh();
    },
    [chainId, refresh],
  );
}

export function useUnlinkWallet() {
  const refresh = useRefreshPersonal();
  return useCallback(
    async (address: string) => {
      await apiClient.DELETE("/v1/me/wallets/{address}", { params: { path: { address } } });
      await refresh();
    },
    [refresh],
  );
}
