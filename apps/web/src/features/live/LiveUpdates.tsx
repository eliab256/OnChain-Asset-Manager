import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useApiChainId } from "../../api/chain";
import { API_URL } from "../../api/client";
import type { Schemas } from "../../api/schema.generated";
import { Icon } from "../../components/ui/Icon";
import { useI18n } from "../../i18n/context";
import { useSession } from "../../session/context";
import { NotificationItem } from "../notifications/NotificationItem";
import { transferTxHash } from "../notifications/notificationText";
import { usePriceDialog } from "../personal/priceDialog-state";
import { notificationsQuery, pendingTransfersQuery } from "../personal/queries";
import { apiQueryStale, LIVE_EVENT_TYPES, notificationKey, parseLiveEvent, reconnectDelay, wagmiQueryStale, type LiveEvent } from "./updates";

/** Events of one block arrive together: they are applied in one invalidation. */
const FLUSH_MS = 150;
const TOAST_MS = 10_000;
const MAX_TOASTS = 3;

type NotificationEvent = Extract<LiveEvent, { type: "notification" }>;

interface Toast {
  id: string;
  notification: Schemas["NotificationGroup"];
}

/**
 * Real-time updates from GET /v1/{chainId}/updates (api.md §12): every event marks the queries it concerns as stale,
 * a new notification shows a toast, shares received without a price open the price dialog. Lost events aren't resent:
 * at every reconnection every query is read again.
 */
export function LiveUpdates() {
  const { t } = useI18n();
  const session = useSession();
  const chainId = useApiChainId();
  const queryClient = useQueryClient();
  const priceDialog = usePriceDialog();
  const navigate = useNavigate();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const everOpened = useRef(false);
  const seen = useRef(new Set<string>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const dismiss = useCallback((id: string) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setToasts((list) => list.filter((toast) => toast.id !== id));
  }, []);

  const show = useCallback(
    (notification: Schemas["NotificationGroup"]) => {
      const id = notificationKey(notification.type, notification.dedupKey);
      setToasts((list) => [...list.filter((toast) => toast.id !== id), { id, notification }].slice(-MAX_TOASTS));
      clearTimeout(timers.current.get(id));
      timers.current.set(
        id,
        setTimeout(() => dismiss(id), TOAST_MS),
      );
    },
    [dismiss],
  );

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach(clearTimeout);
  }, []);

  // New notifications: read the groups again and show the unread ones. Kept in a ref so the stream doesn't reopen
  // when the price dialog opens or closes.
  const onNotifications = useRef<(events: NotificationEvent[]) => Promise<void>>(() => Promise.resolve());
  useEffect(() => {
    onNotifications.current = async (events) => {
      const fresh = events.filter((e) => {
        const key = notificationKey(e.notificationType, e.dedupKey);
        // One toast per group: the API sends one event per recipient, and a block reprocessed after a reorg sends again.
        if (seen.current.has(key)) return false;
        seen.current.add(key);
        return true;
      });
      if (fresh.length === 0 || !session.signedIn) return;
      try {
        const groups = (await queryClient.fetchQuery({ ...notificationsQuery(chainId), staleTime: 0 })).data;
        let dialogOpen = priceDialog.isOpen;
        for (const e of fresh) {
          const group = groups.find((g) => g.type === e.notificationType && g.dedupKey === e.dedupKey && !g.read);
          if (!group) continue;
          const txHash = transferTxHash(group);
          if (txHash && !dialogOpen) {
            const transfers = (await queryClient.fetchQuery({ ...pendingTransfersQuery(chainId), staleTime: 0 })).data;
            const transfer = transfers.find((p) => p.txHash === txHash && p.to === e.recipient);
            if (transfer) {
              priceDialog.openFor(transfer);
              dialogOpen = true;
              continue;
            }
          }
          show(group);
        }
      } catch {
        // API unreachable: the bell catches up at the next read.
      }
    };
  }, [chainId, priceDialog, queryClient, session.signedIn, show]);

  // The stream carries the session cookie of the moment it opens: it reopens when the signed-in wallet changes, so
  // personal events follow the new session.
  const sessionWallet = session.signedIn ? session.address : null;
  useEffect(() => {
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let flush: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let queued: LiveEvent[] = [];
    // An object, not a let: the cleanup flips it after render (react-hooks immutability rule).
    const life = { stopped: false };

    const apply = () => {
      flush = undefined;
      const events = queued;
      queued = [];
      void queryClient.invalidateQueries({
        predicate: (query) => events.some((e) => apiQueryStale(e, query.queryKey) || wagmiQueryStale(e, query.queryKey)),
      });
      const notifications = events.filter((e): e is NotificationEvent => e.type === "notification");
      if (notifications.length > 0) void onNotifications.current(notifications);
    };

    const onMessage = (message: MessageEvent<string>) => {
      const event = parseLiveEvent(message.type, message.data);
      if (!event || String(event.chainId) !== chainId) return;
      queued.push(event);
      flush ??= setTimeout(apply, FLUSH_MS);
    };

    const open = () => {
      const es = new EventSource(`${API_URL}/v1/${chainId}/updates`, { withCredentials: true });
      source = es;
      es.onopen = () => {
        attempt = 0;
        // Events sent while the stream was down are lost: read everything again.
        if (everOpened.current) void queryClient.invalidateQueries();
        everOpened.current = true;
      };
      es.onerror = () => {
        // CONNECTING: the browser retries by itself after the `retry` the API sent. CLOSED: it gave up (429, 503, a
        // chain the API doesn't serve), so the page tries again with a growing pause.
        if (es.readyState !== EventSource.CLOSED || life.stopped) return;
        es.close();
        retry = setTimeout(open, reconnectDelay(attempt++));
      };
      for (const type of LIVE_EVENT_TYPES) es.addEventListener(type, onMessage);
    };

    open();
    return () => {
      life.stopped = true;
      source?.close();
      clearTimeout(retry);
      clearTimeout(flush);
    };
  }, [chainId, sessionWallet, queryClient]);

  if (toasts.length === 0) return null;
  return (
    <div aria-live="polite" className="fixed right-4 bottom-4 z-60 flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2">
      {toasts.map((toast) => (
        <div key={toast.id} className="relative overflow-hidden rounded-2xl border border-ink-100 bg-white pr-8 shadow-xl">
          <NotificationItem
            notification={toast.notification}
            compact
            onNavigate={(to) => {
              dismiss(toast.id);
              void navigate(to);
            }}
            onAction={() => dismiss(toast.id)}
          />
          <button
            type="button"
            onClick={() => dismiss(toast.id)}
            className="absolute top-2 right-2 rounded p-1 text-ink-300 hover:text-ink-700"
            aria-label={t.common.close}
          >
            <Icon name="close" className="size-4" />
          </button>
        </div>
      ))}
    </div>
  );
}
