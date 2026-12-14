import { Link } from "react-router";
import type { Address as Hex } from "viem";
import { useApiChainId } from "../../api/chain";
import { api } from "../../api/client";
import { ApiError } from "../../api/errors";
import { sharesToNumber, usdToNumber, weightToFraction } from "../../api/units";
import { Address } from "../../components/ui/Address";
import { Card } from "../../components/ui/Card";
import { Icon } from "../../components/ui/Icon";
import { StatTile } from "../../components/ui/StatTile";
import { useI18n } from "../../i18n/context";
import { useFormat } from "../../lib/format";
import { NotFoundPage } from "../../pages/NotFoundPage";
import { TradePanel } from "../trade/TradePanel";

/**
 * An index deployed on the session's chain, from the API (getIndex), with the real trade panel. The charts and the
 * activity come with step 2 of the front-end roadmap, when the demo detail page goes away.
 */
export function LiveIndexPage({ address }: { address: Hex }) {
  const { t } = useI18n();
  const f = useFormat();
  const chainId = useApiChainId();
  const query = api.useQuery("get", "/v1/{chainId}/indexes/{index}", { params: { path: { chainId, index: address } } });

  if (query.error instanceof ApiError && query.error.code === "INDEX_NOT_FOUND") return <NotFoundPage />;
  const index = query.data?.data;
  const pair = index ? `${index.asset0.symbol ?? "?"} / ${index.asset1.symbol ?? "?"}` : "";

  return (
    <>
      <Link to="/" className="mb-4 inline-flex items-center gap-1 text-sm font-semibold text-ink-500 hover:text-brand-600">
        <Icon name="chevronRight" className="size-4 rotate-180" /> {t.nav.indexes}
      </Link>

      <header className="mb-6">
        <h1 className="text-2xl font-bold tracking-tight text-ink-900 sm:text-3xl">{index?.name ?? t.indexDetail.loading}</h1>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-ink-500">
          {index && (
            <>
              <span>{index.symbol}</span>·<span>{pair}</span>·
            </>
          )}
          <Address address={address} />
        </div>
      </header>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-6">
          {query.error && !(query.error instanceof ApiError && query.error.code === "INDEX_NOT_FOUND") && (
            <Card>
              <p className="text-sm text-ink-700">{t.indexDetail.apiUnavailable}</p>
            </Card>
          )}
          {index && (
            <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
              <StatTile label={t.indexDetail.nav} value={index.sharePriceUsd ? f.usd(usdToNumber(index.sharePriceUsd)) : "—"} />
              <StatTile
                label={t.indexDetail.tvl}
                value={index.tvlUsd ? f.usdCompact(usdToNumber(index.tvlUsd)) : "—"}
                hint={`${f.number(sharesToNumber(index.totalSupply), 2)} shares`}
              />
              <StatTile label={t.indexDetail.holders} value={f.number(index.holderCount, 0)} />
              <StatTile
                label={t.indexDetail.fees}
                value={f.pct(weightToFraction(String(index.feePercentage)), false)}
                hint={t.indexDetail.feesValue(f.pct(weightToFraction(String(index.feePercentage)), false))}
              />
            </div>
          )}
          {index && (
            <Card>
              <p className="text-sm text-ink-700">
                {t.indexDetail.targetWeights(
                  `${index.asset0.symbol ?? "?"} ${f.pct(weightToFraction(String(index.weight0)), false)}`,
                  `${index.asset1.symbol ?? "?"} ${f.pct(weightToFraction(String(index.weight1)), false)}`,
                )}
              </p>
              <p className="mt-2 text-xs text-ink-500">{t.indexDetail.liveNote}</p>
            </Card>
          )}
        </div>
        <aside className="min-w-0">
          <TradePanel index={address} />
        </aside>
      </div>
    </>
  );
}
