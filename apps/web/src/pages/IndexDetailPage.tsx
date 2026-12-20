import { useState } from "react";
import { Link, useParams } from "react-router";
import { isAddress, type Address as Hex } from "viem";
import { ApiError } from "../api/errors";
import type { Schemas } from "../api/schema.generated";
import { sharesToNumber, unitsToNumber, usdcToNumber, usdToNumber, weightToFraction } from "../api/units";
import { AssetPair } from "../components/charts/AssetPair";
import { LineChart } from "../components/charts/LineChart";
import { WeightBar } from "../components/charts/WeightBar";
import { Address } from "../components/ui/Address";
import { Badge } from "../components/ui/Badge";
import { Card, CardHeader } from "../components/ui/Card";
import { Change } from "../components/ui/Change";
import { Icon } from "../components/ui/Icon";
import { ResponsiveTable, type Column } from "../components/ui/ResponsiveTable";
import { StatTile } from "../components/ui/StatTile";
import { Segmented } from "../components/ui/Tabs";
import type { ActivityRow } from "../features/indexes/activity";
import { axisDigits, changeOver, ONE_DAY_MS } from "../features/indexes/navSeries";
import { useIndexActivity, useIndexComposition, useIndexDetail, useIndexHolders, useSharePriceHistory } from "../features/indexes/queries";
import { pairSymbols } from "../features/indexes/tokens";
import { TradePanel } from "../features/trade/TradePanel";
import { useI18n } from "../i18n/context";
import { useChainNow } from "../lib/chainTime";
import { txUrl } from "../lib/explorer";
import { useFormat } from "../lib/format";
import { PERIODS, type Period } from "../lib/periods";
import { useSession } from "../session/context";
import { NotFoundPage } from "./NotFoundPage";

type IndexDetail = Schemas["IndexDetail"];

export function IndexDetailPage() {
  const { address } = useParams();
  if (!address || !isAddress(address)) return <NotFoundPage />;
  return <IndexDetail address={address} />;
}

/**
 * One Index of the session's chain. History, composition and activity come from the API; the trade panel reads the
 * chain, so it keeps working when the API is down.
 */
function IndexDetail({ address }: { address: Hex }) {
  const { t } = useI18n();
  const detail = useIndexDetail(address);

  if (detail.error instanceof ApiError && detail.error.code === "INDEX_NOT_FOUND") return <NotFoundPage />;
  const index = detail.data?.data;
  const symbols = index ? pairSymbols(index) : (["?", "?"] as [string, string]);

  return (
    <>
      <Link to="/" className="mb-4 inline-flex items-center gap-1 text-sm font-semibold text-ink-500 hover:text-brand-600">
        <Icon name="chevronRight" className="size-4 rotate-180" /> {t.indexList.title}
      </Link>

      <header className="mb-6 flex items-center gap-4">
        {index && <AssetPair symbols={symbols} size="lg" />}
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight text-ink-900 sm:text-3xl">{index?.name ?? t.indexDetail.loading}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-ink-500">
            {index && (
              <>
                <span>{index.symbol}</span>·<span>{symbols.join(" / ")}</span>·
              </>
            )}
            <Address address={address} />
          </div>
        </div>
      </header>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-6">
          {detail.error && (
            <Card>
              <p className="text-sm text-ink-700">{t.indexDetail.apiUnavailable}</p>
            </Card>
          )}
          {index && !index.initialized && (
            <Card>
              <p className="text-sm text-amber-700">{t.indexDetail.notOpen}</p>
            </Card>
          )}
          {index && (
            <>
              <Stats index={index} />
              <PriceHistory index={address} />
              <Composition index={index} />
              {index.pendingWeightProposal?.status === "PENDING" && <Proposal index={index} proposal={index.pendingWeightProposal} />}
              <Activity index={address} />
              <Holders index={index} />
            </>
          )}
          {!index && !detail.error && <p className="text-sm text-ink-500">{t.indexDetail.loading}</p>}
        </div>
        <aside className="min-w-0">
          <TradePanel index={address} />
        </aside>
      </div>
    </>
  );
}

function Stats({ index }: { index: IndexDetail }) {
  const { t } = useI18n();
  const f = useFormat();
  const { points } = useSharePriceHistory(index.address, "30d");
  const change = points ? changeOver(points, ONE_DAY_MS) : undefined;
  const fee = weightToFraction(String(index.feePercentage));
  return (
    <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
      <StatTile
        label={t.indexDetail.nav}
        value={index.sharePriceUsd ? f.usd(usdToNumber(index.sharePriceUsd)) : "—"}
        hint={change !== undefined ? <Change value={change} /> : undefined}
      />
      <StatTile
        label={t.indexDetail.tvl}
        value={index.tvlUsd ? f.usdCompact(usdToNumber(index.tvlUsd)) : "—"}
        hint={t.indexDetail.supply(f.number(sharesToNumber(index.totalSupply), 2))}
      />
      <StatTile label={t.indexDetail.holders} value={f.number(index.holderCount, 0)} />
      <StatTile label={t.indexDetail.fees} value={f.pct(fee, false)} hint={t.indexDetail.feesHint} />
    </div>
  );
}

function PriceHistory({ index }: { index: string }) {
  const { t } = useI18n();
  const f = useFormat();
  const [period, setPeriod] = useState<Period>("30d");
  const history = useSharePriceHistory(index, period);
  const points = history.points ?? [];
  const first = points[0]?.v;
  const last = points.at(-1)?.v;
  const periodChange = first && last ? last / first - 1 : undefined;
  // The axis covers at least 0.2% of the price: a move of fractions of a cent (fees accruing) stays flat.
  const values = points.map((p) => p.v);
  const minSpan = (last ?? 0) * 0.002;
  const mid = values.length ? (Math.max(...values) + Math.min(...values)) / 2 : 0;
  const digits = axisDigits([...values, mid - minSpan / 2, mid + minSpan / 2]);

  return (
    <Card>
      <CardHeader
        title={t.indexDetail.history}
        subtitle={periodChange !== undefined ? <Change value={periodChange} /> : undefined}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link to={`/compare?index=${index}&period=${period}`} className="inline-flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline">
              <Icon name="compare" className="size-4" /> {t.indexDetail.compareWith}
            </Link>
            <Segmented label={t.compare.period} value={period} onChange={setPeriod} items={PERIODS.map((p) => ({ id: p, label: t.compare.periods[p] }))} />
          </div>
        }
      />
      {points.length >= 2 ? (
        <LineChart
          series={[{ id: "nav", label: t.indexDetail.nav, points, stroke: "stroke-brand-600", dot: "bg-brand-600", area: true }]}
          formatValue={(v) => f.usdPrecise(v, digits)}
          minSpan={minSpan}
        />
      ) : (
        <p className="py-16 text-center text-sm text-ink-500">{history.isPending ? t.indexDetail.loading : t.indexDetail.noHistory}</p>
      )}
    </Card>
  );
}

function Composition({ index }: { index: IndexDetail }) {
  const { t } = useI18n();
  const f = useFormat();
  const composition = useIndexComposition(index.address);
  const data = composition.data?.data;
  const valuation = data?.valuation ?? null;
  const symbols = pairSymbols(index);
  const assets = [index.asset0, index.asset1] as const;
  const target: [number, number] = [index.weight0 / 100, index.weight1 / 100];

  return (
    <Card>
      <CardHeader
        title={t.indexDetail.composition}
        subtitle={valuation ? t.indexDetail.pricedAt(valuation.pricedAtBlock) : undefined}
        actions={valuation?.needsRebalance ? <Badge tone="amber">{t.indexDetail.needsRebalance}</Badge> : undefined}
      />
      <div className="flex flex-col gap-4">
        <div>
          <div className="mb-1.5 text-xs font-medium text-ink-500">{t.indexDetail.target}</div>
          <WeightBar weights={target} labels={symbols} />
        </div>
        <div>
          <div className="mb-1.5 text-xs font-medium text-ink-500">{t.indexDetail.current}</div>
          {valuation ? (
            <WeightBar weights={[valuation.effectiveWeight0 / 100, valuation.effectiveWeight1 / 100]} labels={symbols} />
          ) : (
            <p className="text-xs text-ink-500">{t.indexDetail.noValuation}</p>
          )}
        </div>
      </div>
      <div className="mt-6 grid gap-3 sm:grid-cols-2">
        {assets.map((asset, i) => {
          const reserve = i === 0 ? data?.reserve0 : data?.reserve1;
          const price = valuation ? (i === 0 ? valuation.price0Usd : valuation.price1Usd) : null;
          const effective = valuation ? (i === 0 ? valuation.effectiveWeight0 : valuation.effectiveWeight1) : null;
          const targetWeight = i === 0 ? index.weight0 : index.weight1;
          const drift = effective !== null ? weightToFraction(String(effective - targetWeight)) : null;
          return (
            <div key={asset.address} className="rounded-xl border border-ink-100 p-4">
              <div className="flex items-center gap-2">
                <span className={`size-2.5 rounded-full ${i === 0 ? "bg-brand-600" : "bg-amber-500"}`} />
                <span className="font-semibold">{asset.symbol ?? "?"}</span>
                <Address address={asset.address} copy={false} className="text-xs" />
              </div>
              <dl className="mt-3 grid grid-cols-2 gap-2 text-sm">
                <dt className="text-ink-500">{t.indexDetail.price}</dt>
                <dd className="text-right tabular-nums">{price ? f.usd(usdToNumber(price)) : "—"}</dd>
                <dt className="text-ink-500">{t.indexDetail.reserve}</dt>
                <dd className="text-right tabular-nums">
                  {reserve && asset.decimals !== null ? f.number(unitsToNumber(reserve, asset.decimals), 4) : "—"}
                </dd>
                <dt className="text-ink-500">{t.indexDetail.drift}</dt>
                <dd className={`text-right tabular-nums ${drift !== null && Math.abs(drift) > 0.01 ? "text-amber-700" : "text-ink-700"}`}>
                  {drift !== null ? f.pct(drift) : "—"}
                </dd>
              </dl>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function Proposal({ index, proposal }: { index: IndexDetail; proposal: Schemas["WeightProposal"] }) {
  const { t } = useI18n();
  const f = useFormat();
  const now = useChainNow();
  const [s0, s1] = pairSymbols(index);
  const weights = (w0: number, w1: number) => `${s0} ${f.pct(weightToFraction(String(w0)), false)} · ${s1} ${f.pct(weightToFraction(String(w1)), false)}`;
  const executableAt = Date.parse(proposal.executableAt);
  // Readiness against chain time, as the contract checks it.
  const ready = now !== undefined && now >= executableAt;
  return (
    <Card>
      <CardHeader title={t.indexDetail.proposalTitle} actions={<Badge tone={ready ? "brand" : "amber"}>{ready ? t.indexDetail.proposalReady : t.indexDetail.proposalWaiting}</Badge>} />
      <p className="text-sm text-ink-900">{t.indexDetail.proposalWeights(weights(proposal.oldWeight0, proposal.oldWeight1), weights(proposal.newWeight0, proposal.newWeight1))}</p>
      <dl className="mt-3 grid grid-cols-2 gap-2 text-sm">
        <dt className="text-ink-500">{t.indexDetail.proposalExecutable}</dt>
        <dd className="text-right">{f.dateTime(new Date(executableAt))}</dd>
        <dt className="text-ink-500">{t.indexDetail.proposalExpires}</dt>
        <dd className="text-right">{f.dateTime(new Date(proposal.expiresAt))}</dd>
      </dl>
    </Card>
  );
}

function Activity({ index }: { index: string }) {
  const { t } = useI18n();
  const f = useFormat();
  const { chainId } = useSession();
  const activity = useIndexActivity(index);

  const columns: Column<ActivityRow>[] = [
    {
      key: "type",
      header: t.common.details,
      cell: (a) => (
        <span className="flex items-center gap-1.5">
          <Badge tone={a.kind === "MINT" || a.kind === "SEED" ? "brand" : a.kind === "REDEEM" ? "ink" : "amber"}>{t.indexDetail.activityTypes[a.kind]}</Badge>
          {a.kind === "REBALANCE" && a.outcome !== "SUCCESS" && (
            <Badge tone="loss" className="max-w-40 truncate">
              {t.indexDetail.outcomes[a.outcome]}
              {a.errorName ? `: ${a.errorName}` : ""}
            </Badge>
          )}
        </span>
      ),
    },
    { key: "account", header: t.indexDetail.account, cell: (a) => (a.account ? <Address address={a.account} copy={false} /> : "—") },
    {
      key: "amount",
      header: t.indexDetail.amount,
      align: "right",
      cell: (a) => {
        if (a.kind === "REBALANCE") return "—";
        if (a.kind === "FEES" || a.usdcAmount !== null) return `${f.number(usdcToNumber(a.usdcAmount ?? "0"), 2)} USDC`;
        // The initial deposit pays in assets, not USDC: its size is the shares it minted.
        return `${f.number(sharesToNumber(a.shares), 4)} shares`;
      },
    },
    {
      key: "time",
      header: t.indexDetail.time,
      align: "right",
      cell: (a) => {
        const url = txUrl(chainId, a.txHash);
        const when = f.dateTime(new Date(a.timestamp));
        return url ? (
          <a href={url} target="_blank" rel="noreferrer" className="text-ink-500 hover:text-brand-600 hover:underline">
            {when}
          </a>
        ) : (
          <span className="text-ink-500">{when}</span>
        );
      },
    },
  ];

  return (
    <Card>
      <CardHeader title={t.indexDetail.activity} />
      {activity.rows && activity.rows.length > 0 ? (
        <ResponsiveTable columns={columns} rows={activity.rows} rowKey={(a) => a.key} />
      ) : (
        <p className="py-6 text-center text-sm text-ink-500">{activity.isPending ? t.indexDetail.loading : t.indexDetail.noActivity}</p>
      )}
    </Card>
  );
}

function Holders({ index }: { index: IndexDetail }) {
  const { t } = useI18n();
  const f = useFormat();
  const holders = useIndexHolders(index.address);
  const supply = sharesToNumber(index.totalSupply);
  const rows = holders.data?.data ?? [];
  return (
    <Card>
      <CardHeader title={t.indexDetail.topHolders} />
      {rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-ink-500">{holders.isPending ? t.indexDetail.loading : t.indexDetail.noHolders}</p>
      ) : (
        <ul className="divide-y divide-ink-100">
          {rows.map((h) => {
            const balance = sharesToNumber(h.balance);
            return (
              <li key={h.address} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                <Address address={h.address} />
                <span className="text-right tabular-nums">
                  {f.number(balance, 4)} <span className="text-ink-500">· {supply > 0 ? f.pct(balance / supply, false) : "—"}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
