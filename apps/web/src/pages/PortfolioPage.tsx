import { Link } from "react-router";
import type { Schemas } from "../api/schema.generated";
import { sharesToNumber, usdToNumber } from "../api/units";
import { AssetPair } from "../components/charts/AssetPair";
import { Address } from "../components/ui/Address";
import { Badge } from "../components/ui/Badge";
import { Banner } from "../components/ui/Banner";
import { Button, ButtonLink } from "../components/ui/Button";
import { Card, CardHeader } from "../components/ui/Card";
import { Change, UsdChange } from "../components/ui/Change";
import { EmptyState } from "../components/ui/EmptyState";
import { PageHeader } from "../components/ui/PageHeader";
import { ResponsiveTable, type Column } from "../components/ui/ResponsiveTable";
import { StatTile } from "../components/ui/StatTile";
import { useOpenAllowances } from "../features/personal/allowances";
import { useIndexList } from "../features/indexes/queries";
import { pairSymbols } from "../features/indexes/tokens";
import { usePriceDialog } from "../features/personal/priceDialog-state";
import { usePendingTransfers, useUserPositions } from "../features/personal/queries";
import { useI18n } from "../i18n/context";
import { shortAddress, useFormat } from "../lib/format";
import { useSession } from "../session/context";

/** One position of one wallet, with cost and PnL when the session may see them. */
interface Row {
  wallet: string;
  index: string;
  shares: number;
  value: number | null;
  cost: number | null;
  pnl: number | null;
  unknownCostShares: number;
}

const num = (v: string | null) => (v === null ? null : usdToNumber(v));

/**
 * Rows from `personal` (every wallet of the group, with cost and PnL) when the session belongs to the group of the
 * connected wallet; otherwise the public positions of the connected wallet alone. Closed positions are left out of the
 * table: their realized PnL stays in the totals.
 */
function toRows(data: Schemas["UserPositions"]): Row[] {
  if (data.personal) {
    return data.personal.positions
      .filter((p) => p.balance !== "0")
      .map((p) => ({
        wallet: p.wallet,
        index: p.index,
        shares: sharesToNumber(p.balance),
        value: num(p.valueUsd),
        cost: usdToNumber(p.costBasisUsd),
        pnl: num(p.pnlUsd),
        unknownCostShares: sharesToNumber(p.unknownCostShares),
      }));
  }
  return data.positions
    .filter((p) => p.balance !== "0")
    .map((p) => ({
      wallet: data.address,
      index: p.index,
      shares: sharesToNumber(p.balance),
      value: p.price ? usdToNumber(p.price.valueUsd) : null,
      cost: null,
      pnl: null,
      unknownCostShares: 0,
    }));
}

export function PortfolioPage() {
  const { t } = useI18n();
  const f = useFormat();
  const session = useSession();
  const positions = useUserPositions(session.address);
  const pending = usePendingTransfers();
  const { allowances } = useOpenAllowances();
  const indexes = useIndexList();
  const priceDialog = usePriceDialog();

  if (!session.address) {
    return (
      <>
        <PageHeader title={t.portfolio.title} subtitle={t.portfolio.subtitle} />
        <EmptyState
          icon="wallet"
          title={t.portfolio.connectTitle}
          body={t.portfolio.connectBody}
          action={<Button onClick={session.openConnect}>{t.account.connect}</Button>}
        />
      </>
    );
  }

  const data = positions.data?.data;
  const personal = data?.personal ?? null;
  const rows = data ? toRows(data) : [];
  const indexInfo = (address: string) => indexes.data?.data.find((i) => i.address === address);
  const symbolOf = (address: string) => indexInfo(address)?.symbol ?? shortAddress(address);

  const totalValue = rows.reduce((s, r) => s + (r.value ?? 0), 0);
  // Cost and PnL of the group come from the per-Index totals: they keep the realized PnL of closed positions.
  const totalCost = personal ? personal.totals.reduce((s, x) => s + usdToNumber(x.costBasisUsd), 0) : 0;
  const totalPnl = personal ? personal.totals.reduce((s, x) => s + (num(x.pnlUsd) ?? 0), 0) : 0;
  const partial = personal ? personal.totals.some((x) => x.partial) : false;
  // How old the prices are: the latest NavSnapshot behind the public values.
  const pricedAt = data?.positions.map((p) => p.price?.timestamp).filter((x): x is string => !!x).sort().at(-1);
  const hidden = <span className="text-ink-300">{t.portfolio.hidden}</span>;

  const columns: Column<Row>[] = [
    {
      key: "index",
      header: t.portfolio.index,
      hideOnMobile: true,
      cell: (r) => {
        const info = indexInfo(r.index);
        return (
          <Link to={`/index/${r.index}`} className="flex items-center gap-2 font-semibold text-ink-900 hover:text-brand-600">
            {info && <AssetPair symbols={pairSymbols(info)} size="sm" />}
            {symbolOf(r.index)}
          </Link>
        );
      },
    },
    { key: "wallet", header: t.portfolio.wallet, cell: (r) => <Address address={r.wallet} copy={false} /> },
    { key: "shares", header: t.portfolio.shares, align: "right", cell: (r) => f.number(r.shares, 4) },
    { key: "value", header: t.portfolio.value, align: "right", cell: (r) => <span className="font-semibold">{r.value === null ? "—" : f.usd(r.value)}</span> },
    { key: "cost", header: t.portfolio.cost, align: "right", cell: (r) => (!personal ? hidden : r.cost === null ? "—" : f.usd(r.cost)) },
    {
      key: "pnl",
      header: t.portfolio.pnl,
      align: "right",
      cell: (r) =>
        !personal ? (
          hidden
        ) : (
          <span className="inline-flex flex-col items-end gap-1">
            {r.pnl === null ? "—" : <UsdChange value={r.pnl} />}
            {r.unknownCostShares > 0 && (
              <Badge tone="amber" className="cursor-help">
                <span title={t.portfolio.partialPnlHint(f.number(r.unknownCostShares, 4))}>{t.portfolio.partialPnl}</span>
              </Badge>
            )}
          </span>
        ),
    },
  ];

  const byWallet = (personal?.wallets ?? []).map((wallet) => {
    const own = rows.filter((r) => r.wallet === wallet);
    return { wallet, value: own.reduce((s, r) => s + (r.value ?? 0), 0), pnl: own.reduce((s, r) => s + (r.pnl ?? 0), 0) };
  });

  const pendingRows = pending.data?.data ?? [];
  const pendingColumns: Column<Schemas["PendingTransferCost"]>[] = [
    { key: "index", header: t.portfolio.index, cell: (p) => <span className="font-semibold">{symbolOf(p.index)}</span> },
    { key: "from", header: t.portfolio.from, cell: (p) => <Address address={p.from} copy={false} /> },
    { key: "to", header: t.portfolio.wallet, cell: (p) => <Address address={p.to} copy={false} /> },
    { key: "shares", header: t.portfolio.shares, align: "right", cell: (p) => f.number(sharesToNumber(p.value), 4) },
    { key: "received", header: t.portfolio.received, align: "right", cell: (p) => f.date(new Date(p.timestamp)) },
    {
      key: "action",
      header: t.common.actions,
      align: "right",
      cell: (p) => (
        <Button size="sm" variant="warning" onClick={() => priceDialog.openFor(p)}>
          {t.portfolio.setPrice}
        </Button>
      ),
    },
  ];

  return (
    <>
      <PageHeader title={t.portfolio.title} subtitle={t.portfolio.subtitle} />

      <div className="mb-6 flex flex-col gap-3">
        {allowances.length > 0 && (
          <Banner
            title={t.portfolio.allowanceBanner(allowances.length)}
            action={
              <ButtonLink to="/portfolio/allowances" variant="warning" size="sm">
                {t.portfolio.reviewAllowances}
              </ButtonLink>
            }
          >
            {t.portfolio.allowanceBannerHint}
          </Banner>
        )}
        {!session.signedIn && !session.signInPending && session.signInRequired && (
          <Banner
            tone="brand"
            icon="signature"
            title={t.portfolio.signInTitle}
            action={
              <Button size="sm" onClick={session.openSignIn}>
                {t.account.signIn}
              </Button>
            }
          >
            {t.portfolio.signInBody}
          </Banner>
        )}
      </div>

      <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div className="col-span-2 sm:col-span-1">
          <StatTile label={t.portfolio.totalValue} value={data ? f.usd(totalValue) : "—"} hint={pricedAt ? t.portfolio.priceAt(f.dateTime(new Date(pricedAt))) : undefined} />
        </div>
        <StatTile label={t.portfolio.totalCost} value={personal ? f.usd(totalCost) : hidden} />
        <StatTile
          label={t.portfolio.pnl}
          value={personal ? <UsdChange value={totalPnl} /> : hidden}
          hint={
            personal && (
              <span className="flex flex-wrap items-center gap-2">
                {totalCost > 0 && <Change value={totalPnl / totalCost} />}
                {partial && <Badge tone="amber">{t.portfolio.partialPnl}</Badge>}
              </span>
            )
          }
        />
      </div>

      {positions.error ? (
        <Card>
          <p className="text-sm text-ink-700">{t.portfolio.loadFailed}</p>
        </Card>
      ) : !data ? (
        <p className="text-sm text-ink-500">{t.indexDetail.loading}</p>
      ) : rows.length === 0 ? (
        <EmptyState icon="wallet" title={t.portfolio.noPositions} action={<ButtonLink to="/">{t.portfolio.browseIndexes}</ButtonLink>} />
      ) : (
        <div className="flex flex-col gap-6">
          <Card>
            <CardHeader title={t.portfolio.positions} />
            <ResponsiveTable
              columns={columns}
              rows={rows}
              rowKey={(r) => `${r.wallet}-${r.index}`}
              mobileTitle={(r) => (
                <Link to={`/index/${r.index}`} className="font-semibold">
                  {symbolOf(r.index)}
                </Link>
              )}
            />
          </Card>

          {personal && personal.wallets.length > 1 && (
            <Card>
              <CardHeader title={t.portfolio.wallet} subtitle={t.wallets.subtitle} />
              <ul className="divide-y divide-ink-100">
                {byWallet.map((w) => (
                  <li key={w.wallet} className="flex flex-wrap items-center justify-between gap-2 py-3">
                    <Address address={w.wallet} />
                    <span className="flex items-center gap-4 text-sm tabular-nums">
                      <span>{f.usd(w.value)}</span>
                      <UsdChange value={w.pnl} className="min-w-20 text-right" />
                    </span>
                  </li>
                ))}
                <li className="flex flex-wrap items-center justify-between gap-2 py-3 font-semibold">
                  <span className="flex items-center gap-2">
                    {t.portfolio.groupTotal}
                    {partial && <Badge tone="amber">{t.portfolio.partialPnl}</Badge>}
                  </span>
                  <span className="flex items-center gap-4 text-sm tabular-nums">
                    <span>{f.usd(totalValue)}</span>
                    <UsdChange value={totalPnl} className="min-w-20 text-right" />
                  </span>
                </li>
              </ul>
            </Card>
          )}
        </div>
      )}

      {session.signedIn && pendingRows.length > 0 && (
        <Card className="mt-6">
          <CardHeader title={t.portfolio.pendingPrices} subtitle={t.portfolio.pendingPricesHint} />
          <ResponsiveTable columns={pendingColumns} rows={pendingRows} rowKey={(p) => `${p.txHash}:${p.logIndex}`} />
        </Card>
      )}
    </>
  );
}
