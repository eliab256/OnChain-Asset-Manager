import type { Schemas } from "../../api/schema.generated";
import { Button } from "../../components/ui/Button";
import { Icon, type IconName } from "../../components/ui/Icon";
import { cx } from "../../components/ui/cx";
import { useI18n } from "../../i18n/context";
import { shortAddress, useFormat } from "../../lib/format";
import { useSession } from "../../session/context";
import { useIndexList } from "../indexes/queries";
import { usePriceDialog } from "../personal/priceDialog-state";
import { useMarkNotificationsRead, usePendingTransfers } from "../personal/queries";
import { notificationBody, notificationLink, transferTxHash } from "./notificationText";

type Notification = Schemas["NotificationGroup"];

const ICONS: Record<Notification["type"], IconName> = {
  TRADE_CONFIRMED: "check",
  SHARES_RECEIVED: "wallet",
  REBALANCE_EXECUTED: "compare",
  REBALANCE_FAILED: "warning",
  WEIGHTS_PROPOSED: "compare",
  WEIGHTS_UPDATED: "compare",
  WEIGHTS_CANCELLED: "close",
  PRICE_FEED_STALE: "warning",
  PRICE_FEED_PROPOSED: "globe",
  UPGRADE_SCHEDULED: "shield",
  MULTISIG_TO_SIGN: "signature",
  MULTISIG_READY: "signature",
};

interface Props {
  notification: Notification;
  compact?: boolean;
  onNavigate: (to: string) => void;
  /** Called after an inline action (for example opening the price dialog). */
  onAction?: () => void;
}

export function NotificationItem({ notification: n, compact = false, onNavigate, onAction }: Props) {
  const { t } = useI18n();
  const f = useFormat();
  const { isAdmin } = useSession();
  const markRead = useMarkNotificationsRead();
  const priceDialog = usePriceDialog();
  const pending = usePendingTransfers();
  const indexes = useIndexList();

  const indexList = indexes.data?.data ?? [];
  const indexName = n.index ? (indexList.find((i) => i.address === n.index)?.symbol ?? shortAddress(n.index)) : "";
  const tokenName = (address: string) =>
    indexList.flatMap((i) => [i.asset0, i.asset1]).find((a) => a.address === address.toLowerCase())?.symbol ?? undefined;
  const link = notificationLink(n, isAdmin);
  // Shares received still without a price: the notification offers to set it.
  const txHash = transferTxHash(n);
  const transfer = txHash ? pending.data?.data.find((p) => p.txHash === txHash && n.recipients.includes(p.to)) : undefined;

  const open = () => {
    void markRead([n]);
    if (link) onNavigate(link);
  };

  return (
    <div className={cx("flex gap-3 px-4 py-3", !n.read && "bg-brand-50/60")}>
      <span
        className={cx(
          "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full",
          transfer ? "bg-amber-100 text-amber-700" : "bg-ink-100 text-ink-700",
        )}
      >
        <Icon name={ICONS[n.type]} className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <button type="button" onClick={open} className="block w-full text-left">
          <div className="flex items-start justify-between gap-2">
            <span className="text-sm font-semibold text-ink-900">{t.notifications.types[n.type]}</span>
            {!n.read && <span className="mt-1.5 size-2 shrink-0 rounded-full bg-brand-600" aria-hidden="true" />}
          </div>
          <p className={cx("text-sm text-ink-700", compact && "line-clamp-2")}>{notificationBody(t, f, n, { index: indexName, token: tokenName })}</p>
          <p className="mt-1 text-xs text-ink-500">
            {f.dateTime(new Date(n.createdAt))}
            {n.count > 1 && ` · ${t.notifications.wallets(n.count)}`}
          </p>
        </button>
        {transfer && (
          <Button
            size="sm"
            variant="warning"
            className="mt-2"
            onClick={() => {
              priceDialog.openFor(transfer);
              onAction?.();
            }}
          >
            {t.portfolio.setPrice}
          </Button>
        )}
      </div>
    </div>
  );
}
