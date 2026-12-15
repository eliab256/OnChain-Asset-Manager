import { useQueries } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { useApiChainId } from "../api/chain";
import { api } from "../api/client";
import type { Schemas } from "../api/schema.generated";
import { usdcToNumber, usdToNumber } from "../api/units";
import { AssetPair } from "../components/charts/AssetPair";
import { WeightBar } from "../components/charts/WeightBar";
import { Badge } from "../components/ui/Badge";
import { Card } from "../components/ui/Card";
import { Change } from "../components/ui/Change";
import { Icon } from "../components/ui/Icon";
import { PageHeader } from "../components/ui/PageHeader";
import { ResponsiveTable, type Column } from "../components/ui/ResponsiveTable";
import { StatTile } from "../components/ui/StatTile";
import { changeOver, ONE_DAY_MS } from "../features/indexes/navSeries";
import { pairSymbols } from "../features/indexes/tokens";
import { useIndexComposition, useIndexList, useSharePriceHistory } from "../features/indexes/queries";
import { useI18n } from "../i18n/context";
import { useFormat } from "../lib/format";

type IndexSummary = Schemas["IndexSummary"];

function Sparkline({ index }: { index: string }) {
  const { points } = useSharePriceHistory(index, "30d");
  if (!points || points.length < 2) return <span className="text-ink-300">—</span>;
  const values = points.map((p) => p.v);
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const first = points[0]?.t ?? 0;
  const span = (points.at(-1)?.t ?? 1) - first || 1;
  // x by time, not by index: hourly points can be missing where nothing happened on-chain.
  const d = points.map((p, i) => `${i === 0 ? "M" : "L"}${((p.t - first) / span) * 100},${30 - ((p.v - lo) / (hi - lo || 1)) * 28 - 1}`).join("");
  const up = (values.at(-1) ?? 0) >= (values[0] ?? 0);
  return (
    <svg viewBox="0 0 100 30" preserveAspectRatio="none" className="h-8 w-24" aria-hidden="true">
      <path d={d} fill="none" className={up ? "stroke-gain-600" : "stroke-loss-600"} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function DayChange({ index }: { index: string }) {
  const { points } = useSharePriceHistory(index, "30d");
  const change = points ? changeOver(points, ONE_DAY_MS) : undefined;
  return change === undefined ? <span className="text-ink-300">—</span> : <Change value={change} />;
}

/** Weights by value when the Index has a price, otherwise the target weights. */
function Composition({ index }: { index: IndexSummary }) {
  const composition = useIndexComposition(index.address);
  const valuation = composition.data?.data.valuation;
  const weights: [number, number] = valuation
    ? [valuation.effectiveWeight0 / 100, valuation.effectiveWeight1 / 100]
    : [index.weight0 / 100, index.weight1 / 100];
  return (
    <div className="w-full md:w-48">
      <WeightBar weights={weights} labels={pairSymbols(index)} />
    </div>
  );
}

export function IndexListPage() {
  const { t } = useI18n();
  const f = useFormat();
  const navigate = useNavigate();
  const chainId = useApiChainId();
  const [query, setQuery] = useState("");
  const list = useIndexList();
  const indexes = list.data?.data ?? [];

  // Volume of the last 30 days of chain time (the API's default period), one stats call per Index.
  const stats = useQueries({
    queries: indexes.map((i) => api.queryOptions("get", "/v1/{chainId}/indexes/{index}/stats", { params: { path: { chainId, index: i.address } } })),
  });
  const volume = stats.every((s) => s.data)
    ? stats.reduce((sum, s) => sum + (s.data ? usdcToNumber(s.data.data.mintVolumeUsdc) + usdcToNumber(s.data.data.redeemVolumeUsdc) : 0), 0)
    : undefined;
  const totalTvl = indexes.reduce((sum, i) => sum + (i.tvlUsd ? usdToNumber(i.tvlUsd) : 0), 0);
  const holders = indexes.reduce((sum, i) => sum + i.holderCount, 0);

  const q = query.trim().toLowerCase();
  const rows = indexes.filter((i) => !q || [i.name, i.symbol, ...pairSymbols(i)].some((s) => s.toLowerCase().includes(q)));

  const nameCell = (i: IndexSummary) => (
    <div className="flex items-center gap-3">
      <AssetPair symbols={pairSymbols(i)} />
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="truncate font-semibold text-ink-900">{i.name}</span>
          {!i.initialized && <Badge tone="amber">{t.indexList.notOpen}</Badge>}
        </div>
        <div className="text-xs text-ink-500">
          {i.symbol} · {pairSymbols(i).join(" / ")}
        </div>
      </div>
    </div>
  );

  const columns: Column<IndexSummary>[] = [
    { key: "name", header: t.indexList.title, cell: nameCell, hideOnMobile: true },
    {
      key: "nav",
      header: t.indexList.nav,
      align: "right",
      cell: (i) => <span className="font-semibold">{i.sharePriceUsd ? f.usd(usdToNumber(i.sharePriceUsd)) : "—"}</span>,
    },
    { key: "change", header: t.indexList.change24h, align: "right", cell: (i) => <DayChange index={i.address} /> },
    { key: "tvl", header: t.indexList.tvl, align: "right", cell: (i) => (i.tvlUsd ? f.usdCompact(usdToNumber(i.tvlUsd)) : "—") },
    { key: "composition", header: t.indexList.composition, mobileFull: true, cell: (i) => <Composition index={i} /> },
    { key: "spark", header: "30D", align: "right", cell: (i) => <Sparkline index={i.address} />, hideOnMobile: true },
  ];

  return (
    <>
      <PageHeader title={t.indexList.title} subtitle={t.indexList.subtitle} />

      <div className="mb-6 grid grid-cols-2 gap-3 sm:mb-8 lg:grid-cols-4">
        <StatTile label={t.indexList.totalTvl} value={list.data ? f.usdCompact(totalTvl) : "—"} />
        <StatTile label={t.indexList.indexCount} value={list.data ? indexes.length : "—"} />
        <StatTile label={t.indexList.holders} value={list.data ? f.number(holders, 0) : "—"} hint={t.indexList.holdersHint} />
        <StatTile label={t.indexList.volume30d} value={volume !== undefined && list.data ? f.usdCompact(volume) : "—"} />
      </div>

      <Card padded={false} className="p-0 md:p-2">
        <div className="p-4 md:p-3">
          <label className="relative block sm:max-w-xs">
            <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-300">
              <Icon name="search" className="size-4" />
            </span>
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t.indexList.searchPlaceholder} className="w-full pl-9" />
          </label>
        </div>
        <div className="px-4 pb-4 md:px-0 md:pb-0">
          {list.error ? (
            <p className="py-10 text-center text-sm text-ink-500">{t.indexList.apiUnavailable}</p>
          ) : !list.data ? (
            <p className="py-10 text-center text-sm text-ink-500">{t.indexDetail.loading}</p>
          ) : indexes.length === 0 ? (
            <p className="py-10 text-center text-sm text-ink-500">{t.indexList.empty}</p>
          ) : rows.length === 0 ? (
            <p className="py-10 text-center text-sm text-ink-500">{t.indexList.noResults}</p>
          ) : (
            <ResponsiveTable
              columns={columns}
              rows={rows}
              rowKey={(i) => i.address}
              mobileTitle={nameCell}
              onRowClick={(i) => void navigate(`/index/${i.address}`)}
            />
          )}
        </div>
      </Card>
    </>
  );
}

