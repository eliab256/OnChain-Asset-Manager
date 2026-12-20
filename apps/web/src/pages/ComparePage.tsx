import { keepPreviousData } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { useApiChainId } from "../api/chain";
import { api } from "../api/client";
import { LineChart } from "../components/charts/LineChart";
import { Banner } from "../components/ui/Banner";
import { Card, CardHeader } from "../components/ui/Card";
import { Change } from "../components/ui/Change";
import { EmptyState } from "../components/ui/EmptyState";
import { PageHeader } from "../components/ui/PageHeader";
import { Segmented } from "../components/ui/Tabs";
import { cx } from "../components/ui/cx";
import { alignDaily, assetPriceSeries } from "../features/compare/series";
import { navRange } from "../features/indexes/navSeries";
import { useIndexList, useSharePriceHistory } from "../features/indexes/queries";
import { useI18n } from "../i18n/context";
import { useChainNow } from "../lib/chainTime";
import { useProtocolAddresses } from "../lib/contracts";
import { shortAddress, useFormat } from "../lib/format";
import { PERIODS, isPeriod, type Period } from "../lib/periods";
import { correlation, rebase, seriesStats, type SeriesStats } from "../lib/stats";

/**
 * An Index against one asset over a period ending at chain time: the Index's share price from getIndexNavHistory, the
 * asset's Chainlink price from getAssetPriceHistory, both on one daily grid and rebased to 100.
 */
export function ComparePage() {
  const { t } = useI18n();
  const f = useFormat();
  const [params, setParams] = useSearchParams();
  const apiChainId = useApiChainId();
  const protocol = useProtocolAddresses();
  const now = useChainNow();
  const indexList = useIndexList();
  const feeds = api.useQuery("get", "/v1/{chainId}/price-feeds", { params: { path: { chainId: apiChainId } } });

  const indexes = (indexList.data?.data ?? []).filter((i) => i.initialized);
  // Assets with a feed, USDC excluded: the Index is priced in USD already.
  const assets = (feeds.data?.data ?? []).filter((a) => a.asset !== protocol.usdc.toLowerCase());

  // Selection lives in the URL, so a comparison can be shared as a link.
  const index = indexes.find((i) => i.address === params.get("index")?.toLowerCase()) ?? indexes[0];
  const asset = assets.find((a) => a.asset === params.get("asset")?.toLowerCase()) ?? assets.find((a) => a.asset === index?.asset0.address) ?? assets[0];
  const periodParam = params.get("period");
  const period: Period = isPeriod(periodParam) ? periodParam : "90d";
  const range = now === undefined ? undefined : navRange(period, now);

  const nav = useSharePriceHistory(index?.address ?? "", period);
  const prices = api.useQuery(
    "get",
    "/v1/{chainId}/assets/{asset}/prices",
    { params: { path: { chainId: apiChainId, asset: asset?.asset ?? "" }, query: range ?? { from: "", to: "" } } },
    { enabled: asset !== undefined && range !== undefined, placeholderData: keepPreviousData },
  );

  const update = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    next.set(key, value);
    setParams(next, { replace: true });
  };

  // A few hundred points at most: computed at every render, no memoization needed.
  const data = (() => {
    const from = range?.from;
    if (!nav.points || !prices.data || now === undefined || from === undefined) return null;
    const aligned = alignDaily(nav.points, assetPriceSeries(prices.data.data), Date.parse(from), now);
    if (aligned.a.length < 2) return null;
    const indexPoints = rebase(aligned.a);
    const assetPoints = rebase(aligned.b);
    return {
      indexPoints,
      assetPoints,
      indexStats: seriesStats(indexPoints),
      assetStats: seriesStats(assetPoints),
      corr: correlation(indexPoints, assetPoints),
    };
  })();

  if (indexList.isPending || feeds.isPending) return <p className="text-sm text-ink-500">{t.common.loading}</p>;
  if (indexList.error || feeds.error) return <EmptyState icon="globe" title={t.compare.loadFailed} />;
  if (!index || !asset) return <EmptyState icon="compare" title={t.compare.noIndexes} />;

  const ticker = asset.symbol ?? shortAddress(asset.asset);
  const loading = nav.isPending || prices.isPending;

  const rows: { label: string; key: keyof SeriesStats; higherIsBetter: boolean }[] = [
    { label: t.compare.totalReturn, key: "totalReturn", higherIsBetter: true },
    { label: t.compare.volatility, key: "volatility", higherIsBetter: false },
    { label: t.compare.maxDrawdown, key: "maxDrawdown", higherIsBetter: true },
    { label: t.compare.bestDay, key: "bestDay", higherIsBetter: true },
    { label: t.compare.worstDay, key: "worstDay", higherIsBetter: true },
  ];
  const signed = (key: keyof SeriesStats) => key !== "volatility";
  const diff = data ? data.indexStats.totalReturn - data.assetStats.totalReturn : 0;

  return (
    <>
      <PageHeader title={t.compare.title} subtitle={t.compare.subtitle} />

      <Card className="mb-6">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_auto] lg:items-end">
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-ink-500">{t.compare.index}</span>
            <select value={index.address} onChange={(e) => update("index", e.target.value)} className="w-full">
              {indexes.map((i) => (
                <option key={i.address} value={i.address}>
                  {i.name} ({i.symbol})
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-ink-500">{t.compare.asset}</span>
            <select value={asset.asset} onChange={(e) => update("asset", e.target.value)} className="w-full">
              {assets.map((a) => (
                <option key={a.asset} value={a.asset}>
                  {a.symbol ?? shortAddress(a.asset)}
                </option>
              ))}
            </select>
          </label>
          <div className="sm:col-span-2 lg:col-span-1">
            <span className="mb-1.5 block text-xs font-medium text-ink-500">{t.compare.period}</span>
            <Segmented label={t.compare.period} value={period} onChange={(p) => update("period", p)} items={PERIODS.map((p) => ({ id: p, label: t.compare.periods[p] }))} />
          </div>
        </div>
      </Card>

      {!data ? (
        <Card>
          <p className="py-16 text-center text-sm text-ink-500">{loading ? t.common.loading : t.compare.notEnoughData}</p>
        </Card>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
          <Card className="min-w-0">
            <CardHeader
              title={t.compare.performance}
              subtitle={diff >= 0 ? t.compare.summaryBetter(index.symbol, ticker, f.pct(diff, false)) : t.compare.summaryWorse(index.symbol, ticker, f.pct(-diff, false))}
            />
            <LineChart
              baseline={100}
              formatValue={(v) => f.number(v, 1)}
              series={[
                { id: "index", label: index.symbol, points: data.indexPoints, stroke: "stroke-brand-600", dot: "bg-brand-600", area: true },
                { id: "asset", label: ticker, points: data.assetPoints, stroke: "stroke-amber-500", dot: "bg-amber-500" },
              ]}
            />
          </Card>

          <Card className="min-w-0">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ink-100 text-xs tracking-wide text-ink-500 uppercase">
                  <th className="py-2 text-left font-medium">{t.compare.metric}</th>
                  <th className="py-2 pl-3 text-right font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-brand-600" />
                      {index.symbol}
                    </span>
                  </th>
                  <th className="py-2 pl-3 text-right font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-amber-500" />
                      {ticker}
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const a = data.indexStats[r.key];
                  const b = data.assetStats[r.key];
                  const indexWins = r.higherIsBetter ? a > b : a < b;
                  return (
                    <tr key={r.key} className="border-b border-ink-100 last:border-0">
                      <td className="py-3 text-ink-700">{r.label}</td>
                      <td className={cx("py-3 pl-3 text-right tabular-nums", indexWins && "font-semibold")}>{signed(r.key) ? <Change value={a} /> : f.pct(a, false)}</td>
                      <td className={cx("py-3 pl-3 text-right tabular-nums", !indexWins && "font-semibold")}>{signed(r.key) ? <Change value={b} /> : f.pct(b, false)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <dl className="mt-4 grid grid-cols-2 gap-3">
              <div className="rounded-xl bg-ink-50 p-3">
                <dt className="text-xs text-ink-500">{t.compare.difference}</dt>
                <dd className="mt-1 text-lg">
                  <Change value={diff} />
                </dd>
              </div>
              <div className="rounded-xl bg-ink-50 p-3">
                <dt className="text-xs text-ink-500">{t.compare.correlation}</dt>
                <dd className="mt-1 text-lg font-semibold text-ink-900 tabular-nums">{f.fixed(data.corr, 2)}</dd>
              </div>
            </dl>
          </Card>
        </div>
      )}

      <Banner tone="ink" icon="globe" title={t.compare.sourceTitle} className="mt-6">
        {t.compare.sourceNote}
      </Banner>
    </>
  );
}
