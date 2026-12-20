import { Link } from "react-router";
import { useAccount, useSwitchChain } from "wagmi";
import { sharesToNumber } from "../api/units";
import { Address } from "../components/ui/Address";
import { Badge } from "../components/ui/Badge";
import { Banner } from "../components/ui/Banner";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { EmptyState } from "../components/ui/EmptyState";
import { Icon } from "../components/ui/Icon";
import { PageHeader } from "../components/ui/PageHeader";
import { ResponsiveTable, type Column } from "../components/ui/ResponsiveTable";
import { cx } from "../components/ui/cx";
import { useIndexList } from "../features/indexes/queries";
import { allowanceKey, spenderName, useOpenAllowances, type OpenAllowance } from "../features/personal/allowances";
import { useRevokeAllowances, type RevokeProgress } from "../features/personal/useRevokeAllowances";
import type { TradeFailure } from "../features/trade/tradeErrors";
import { useI18n } from "../i18n/context";
import type { Messages } from "../i18n/locales/en";
import { useProtocolAddresses } from "../lib/contracts";
import { txUrl } from "../lib/explorer";
import { shortAddress, useFormat } from "../lib/format";
import { useSession } from "../session/context";
import { servedChain } from "../wallet/chains";

function failureText(t: Messages, failure: TradeFailure): string {
  switch (failure.kind) {
    case "rejected":
      return t.trade.errors.rejected;
    case "revert":
      return t.trade.errors.revert(failure.errorName);
    case "network":
      return t.trade.errors.network;
    default:
      return t.trade.errors.unknownRevert;
  }
}

function progressText(t: Messages, progress: RevokeProgress): string | null {
  if (progress.phase !== "running") return null;
  if (progress.status === "simulating") return t.allowances.simulating;
  return progress.status === "wallet" ? t.allowances.confirmInWallet : t.allowances.waitingReceipt;
}

export function AllowancesPage() {
  const { t } = useI18n();
  const f = useFormat();
  const session = useSession();
  const wallet = useAccount();
  const { switchChain, isPending: switching } = useSwitchChain();
  const protocol = useProtocolAddresses();
  const indexes = useIndexList();
  const open = useOpenAllowances();
  const { progress, revoke } = useRevokeAllowances(open.refetch);

  const back = (
    <Link to="/portfolio" className="mb-4 inline-flex items-center gap-1 text-sm font-semibold text-ink-500 hover:text-brand-600">
      <Icon name="chevronRight" className="size-4 rotate-180" /> {t.nav.portfolio}
    </Link>
  );

  if (!session.address || !wallet.address) {
    return (
      <>
        {back}
        <PageHeader title={t.allowances.title} subtitle={t.allowances.subtitle} />
        <EmptyState icon="shield" title={t.allowances.connectFirst} action={<Button onClick={session.openConnect}>{t.account.connect}</Button>} />
      </>
    );
  }

  const account = wallet.address;
  const chainId = session.chainId;
  const wrongChain = wallet.chainId !== chainId;
  const busy = progress.phase === "running";
  const indexList = indexes.data?.data ?? [];
  const symbolOf = (index: string) => indexList.find((i) => i.address === index.toLowerCase())?.symbol ?? shortAddress(index);
  const { allowances } = open;
  const unlimited = allowances.filter((a) => a.unlimited).length;

  const run = (list: OpenAllowance[]) => void revoke(account, chainId, list);
  const switchButton = (
    <Button size="sm" variant="secondary" disabled={switching} onClick={() => switchChain({ chainId })}>
      {t.trade.switchNetwork(servedChain(chainId)?.name ?? String(chainId))}
    </Button>
  );

  const columns: Column<OpenAllowance>[] = [
    { key: "index", header: t.allowances.index, hideOnMobile: true, cell: (a) => <span className="font-semibold">{symbolOf(a.index)}</span> },
    { key: "spender", header: t.allowances.spender, cell: (a) => <Address address={a.spender} name={spenderName(a.spender, protocol, indexList)} /> },
    {
      key: "amount",
      header: t.allowances.amount,
      cell: (a) =>
        a.unlimited ? (
          <Badge tone="amber">
            <Icon name="warning" className="size-3" /> {t.common.unlimited}
          </Badge>
        ) : (
          <span className="tabular-nums">
            {f.number(sharesToNumber(a.value.toString()), 4)} {symbolOf(a.index)}
          </span>
        ),
    },
    {
      key: "change",
      header: t.allowances.lastApproval,
      cell: (a) => {
        const url = txUrl(chainId, a.updatedTx);
        return (
          <span className="inline-flex items-center gap-2 text-ink-500">
            {t.allowances.block(a.updatedBlock.toString())}
            {url && (
              <a href={url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline">
                {t.common.viewTx} <Icon name="external" className="size-3" />
              </a>
            )}
          </span>
        );
      },
    },
    {
      key: "action",
      header: t.common.actions,
      align: "right",
      cell: (a) => {
        if (wrongChain) return switchButton;
        const revoking = progress.phase === "running" && progress.keys.includes(allowanceKey(a));
        return (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => run([a])}>
            {revoking ? t.allowances.revoking : t.allowances.revoke}
          </Button>
        );
      },
    },
  ];

  const status = progressText(t, progress);

  return (
    <>
      {back}
      <PageHeader
        title={t.allowances.title}
        subtitle={t.allowances.subtitle}
        actions={
          allowances.length > 1 &&
          !wrongChain && (
            <Button variant="warning" disabled={busy} onClick={() => run(allowances)}>
              {t.allowances.revokeAll}
            </Button>
          )
        }
      />

      {(status || progress.phase === "failed" || progress.phase === "done") && (
        <div
          role="status"
          className={cx(
            "mb-4 rounded-lg p-3 text-sm",
            progress.phase === "failed" && progress.failure.kind !== "rejected" ? "bg-loss-50 text-loss-700" : "bg-ink-50 text-ink-700",
          )}
        >
          {progress.phase === "failed" ? failureText(t, progress.failure) : progress.phase === "done" ? t.allowances.revokedCount(progress.count) : status}
        </div>
      )}

      {open.error ? (
        <Card>
          <p className="text-sm text-ink-700">{t.allowances.loadFailed}</p>
        </Card>
      ) : open.isPending ? (
        <p className="text-sm text-ink-500">{t.common.loading}</p>
      ) : allowances.length === 0 ? (
        <EmptyState icon="check" title={t.allowances.empty} />
      ) : (
        <div className="flex flex-col gap-4">
          {unlimited > 0 && <Banner title={t.allowances.unlimitedWarning}>{t.allowances.revokeAllBatch}</Banner>}
          <Card>
            <ResponsiveTable
              columns={columns}
              rows={allowances}
              rowKey={allowanceKey}
              mobileTitle={(a) => <span className="font-semibold">{symbolOf(a.index)}</span>}
              rowClassName={(a) => (a.unlimited ? "bg-amber-50/70" : undefined)}
            />
          </Card>
        </div>
      )}
    </>
  );
}
