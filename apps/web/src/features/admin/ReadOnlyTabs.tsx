import { IndexManagerCalls, PriceFeedManagerCalls } from "@oam/sdk";
import type { Address } from "viem";
import { useApiChainId } from "../../api/chain";
import { api } from "../../api/client";
import type { Schemas } from "../../api/schema.generated";
import { WeightBar } from "../../components/charts/WeightBar";
import { Address as AddressText } from "../../components/ui/Address";
import { Badge, type BadgeTone } from "../../components/ui/Badge";
import { Banner } from "../../components/ui/Banner";
import { Card, CardHeader } from "../../components/ui/Card";
import { EmptyState } from "../../components/ui/EmptyState";
import { useI18n } from "../../i18n/context";
import { useChainNow } from "../../lib/chainTime";
import { useProtocolAddresses } from "../../lib/contracts";
import { shortAddress, shortHex, useFormat } from "../../lib/format";
import { useIndexList } from "../indexes/queries";
import { ProposeButton } from "./AdminActions";
import { formatArg, timelockExecuteCall, windowState } from "./proposals";

/** Weights in 1e6 as the basis points WeightBar draws. */
const bps = (w0: number, w1: number): [number, number] => [w0 / 100, w1 / 100];

const WINDOW_TONE: Record<ReturnType<typeof windowState>, BadgeTone> = { WAITING: "amber", OPEN: "brand", EXPIRED: "outline" };

export function WeightsTab() {
  const { t } = useI18n();
  const indexes = useIndexList().data?.data ?? [];
  return (
    <div className="flex flex-col gap-4">
      <Banner tone="ink" icon="shield" title={t.admin.weights.title}>
        {t.admin.weights.readOnly}
      </Banner>
      {indexes.map((index) => (
        <WeightCard key={index.address} index={index} />
      ))}
    </div>
  );
}

/** One Index: target weights and the pending proposal, with execution and cancellation proposed through the MultiSig. */
function WeightCard({ index }: { index: Schemas["IndexSummary"] }) {
  const { t } = useI18n();
  const f = useFormat();
  const w = t.admin.weights;
  const apiChainId = useApiChainId();
  const protocol = useProtocolAddresses();
  const now = useChainNow();
  const pending = api.useQuery("get", "/v1/{chainId}/indexes/{index}/weight-proposals/pending", {
    params: { path: { chainId: apiChainId, index: index.address } },
  }).data?.data;
  const labels: [string, string] = [index.asset0.symbol ?? shortAddress(index.asset0.address), index.asset1.symbol ?? shortAddress(index.asset1.address)];
  const state = pending && now !== undefined ? windowState(now, pending.executableAt, pending.expiresAt) : null;
  const params = { indexManager: protocol.indexManager, index: index.address as Address };

  return (
    <Card>
      <CardHeader title={index.symbol} subtitle={index.name} />
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <div className="mb-1.5 text-xs font-medium text-ink-500">{w.currentWeights}</div>
          <WeightBar weights={bps(index.weight0, index.weight1)} labels={labels} />
        </div>
        <div>
          <div className="mb-1.5 text-xs font-medium text-ink-500">{w.proposedWeights}</div>
          {pending ? <WeightBar weights={bps(pending.newWeight0, pending.newWeight1)} labels={labels} /> : <p className="text-sm text-ink-500">{w.none}</p>}
        </div>
      </div>
      {pending && state && (
        <div className="mt-4 flex flex-col gap-3 border-t border-ink-100 pt-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex flex-col gap-1 text-sm">
            <Badge tone={WINDOW_TONE[state]}>{w.status[state === "WAITING" ? "PENDING" : state === "OPEN" ? "EXECUTABLE" : "EXPIRED"]}</Badge>
            <span className="text-ink-500">
              {w.executableAt}: {f.dateTime(new Date(pending.executableAt))}
            </span>
            <span className="text-ink-500">
              {w.expiresAt}: {f.dateTime(new Date(pending.expiresAt))}
            </span>
          </div>
          <div className="flex flex-col gap-2 sm:items-end">
            {state === "OPEN" && (
              <ProposeButton label={t.admin.proposeExecution} call={IndexManagerCalls.executeWeightUpdateCallParameters(params)} multiSig={protocol.multiSigWallet} />
            )}
            <ProposeButton label={t.admin.proposeCancel} call={IndexManagerCalls.cancelWeightUpdateCallParameters(params)} multiSig={protocol.multiSigWallet} />
          </div>
        </div>
      )}
    </Card>
  );
}

const TIMELOCK_TONE: Record<"SCHEDULED" | "READY" | "EXECUTED" | "CANCELLED", BadgeTone> = { SCHEDULED: "amber", READY: "brand", EXECUTED: "ink", CANCELLED: "outline" };

export function TimelockTab() {
  const { t } = useI18n();
  const f = useFormat();
  const tl = t.admin.timelock;
  const apiChainId = useApiChainId();
  const protocol = useProtocolAddresses();
  const ops = api.useQuery("get", "/v1/{chainId}/timelock/operations", { params: { path: { chainId: apiChainId }, query: { limit: 50 } } });
  const rows = ops.data?.data ?? [];

  return (
    <div className="flex flex-col gap-4">
      <Banner tone="ink" icon="shield" title={tl.title}>
        {tl.readOnly}
      </Banner>
      {rows.length === 0 && <EmptyState icon="shield" title={ops.isPending ? t.common.loading : tl.empty} />}
      {rows.map((op) => {
        const status = op.status === "SCHEDULED" && op.ready ? "READY" : op.status;
        const execute = timelockExecuteCall(op, protocol.timelock);
        return (
          <Card key={op.operationId}>
            <CardHeader
              title={<span className="font-mono text-sm">{shortHex(op.operationId, 10)}</span>}
              subtitle={`${tl.readyAt}: ${f.dateTime(new Date(op.readyAt))}`}
              actions={<Badge tone={TIMELOCK_TONE[status]}>{tl.status[status]}</Badge>}
            />
            <div className="mb-1.5 text-xs font-medium text-ink-500">{tl.calls}</div>
            <ul className="flex flex-col gap-1.5">
              {op.calls.map((c) => (
                <li key={c.callIndex} className="font-mono text-xs break-all text-ink-900">
                  {c.decoded ? `${c.decoded.contract}.${c.decoded.functionName}(${c.decoded.args.map(formatArg).join(", ")})` : `${shortAddress(c.target)} ${shortHex(c.data, 10)}`}
                </li>
              ))}
            </ul>
            {op.predecessor && /[1-9a-f]/i.test(op.predecessor.slice(2)) && (
              <p className="mt-3 flex flex-wrap items-center gap-2 text-xs text-ink-500">
                {tl.predecessor}: <span className="font-mono">{shortHex(op.predecessor, 10)}</span>
                {op.blockedByPredecessor && <Badge tone="amber">{tl.predecessorPending}</Badge>}
              </p>
            )}
            {status === "READY" && !op.blockedByPredecessor && (
              <div className="mt-4 flex justify-end border-t border-ink-100 pt-4">
                {execute ? (
                  <ProposeButton label={t.admin.proposeExecution} call={execute} multiSig={protocol.multiSigWallet} />
                ) : (
                  <p className="text-xs text-amber-700">{tl.noSalt}</p>
                )}
              </div>
            )}
          </Card>
        );
      })}
    </div>
  );
}

export function FeedsTab() {
  const { t } = useI18n();
  const f = useFormat();
  const fd = t.admin.feeds;
  const apiChainId = useApiChainId();
  const protocol = useProtocolAddresses();
  const now = useChainNow();
  const feeds = api.useQuery("get", "/v1/{chainId}/price-feeds", { params: { path: { chainId: apiChainId } } }).data?.data ?? [];
  const proposals = api.useQuery("get", "/v1/{chainId}/price-feeds/proposals", { params: { path: { chainId: apiChainId }, query: { status: "PENDING" } } }).data?.data ?? [];
  const symbolOf = (asset: string) => feeds.find((x) => x.asset === asset)?.symbol ?? shortAddress(asset);

  return (
    <div className="flex flex-col gap-4">
      <Banner tone="ink" icon="globe" title={fd.title}>
        {fd.hint}
      </Banner>
      <Card>
        <CardHeader title={fd.title} />
        <ul className="divide-y divide-ink-100">
          {feeds.map((feed) => (
            <li key={feed.asset} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
              <span className="font-semibold">{feed.symbol ?? shortAddress(feed.asset)}</span>
              <AddressText address={feed.feed} />
              <span className="text-ink-500">
                {fd.maxDelay}: {f.number(feed.maxDelay / 60, 0)} min
              </span>
              <span className="text-ink-500">
                {fd.lastUpdate}: {feed.lastUpdatedAt ? f.dateTime(new Date(feed.lastUpdatedAt)) : "—"}
              </span>
            </li>
          ))}
        </ul>
      </Card>
      <Card>
        <CardHeader title={fd.pending} />
        {proposals.length === 0 && <p className="text-sm text-ink-500">{fd.noPending}</p>}
        <ul className="divide-y divide-ink-100">
          {proposals.map((p) => {
            const state = now !== undefined ? windowState(now, p.executableAt, p.expiresAt) : null;
            const params = { priceFeedManager: protocol.priceFeedManager, asset: p.asset as Address };
            return (
              <li key={`${p.asset}:${p.txHash}`} className="flex flex-col gap-3 py-3 text-sm sm:flex-row sm:items-start sm:justify-between">
                <div className="flex flex-col gap-1">
                  <span className="flex items-center gap-2 font-semibold">
                    {symbolOf(p.asset)} {state && <Badge tone={WINDOW_TONE[state]}>{fd.status[state]}</Badge>}
                  </span>
                  <span className="text-ink-500">
                    {fd.proposedFeed}: <AddressText address={p.feed} />
                  </span>
                  <span className="text-xs text-ink-500">
                    {fd.window}: {f.dateTime(new Date(p.executableAt))} → {f.dateTime(new Date(p.expiresAt))}
                  </span>
                </div>
                <div className="flex flex-col gap-2 sm:items-end">
                  {state === "OPEN" && (
                    <ProposeButton label={t.admin.proposeExecution} call={PriceFeedManagerCalls.executePriceFeedUpdateCallParameters(params)} multiSig={protocol.multiSigWallet} />
                  )}
                  <ProposeButton label={t.admin.proposeCancel} call={PriceFeedManagerCalls.cancelPriceFeedUpdateCallParameters(params)} multiSig={protocol.multiSigWallet} />
                </div>
              </li>
            );
          })}
        </ul>
      </Card>
    </div>
  );
}
