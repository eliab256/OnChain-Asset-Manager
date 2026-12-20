import { SHARES_DECIMALS } from "@oam/sdk";
import { useState } from "react";
import type { Address } from "viem";
import { useAccount, useSwitchChain } from "wagmi";
import { useApiChainId } from "../../api/chain";
import { Button } from "../../components/ui/Button";
import { Card } from "../../components/ui/Card";
import { Icon } from "../../components/ui/Icon";
import { Segmented } from "../../components/ui/Tabs";
import { cx } from "../../components/ui/cx";
import { useI18n } from "../../i18n/context";
import { useProtocolAddresses } from "../../lib/contracts";
import { txUrl } from "../../lib/explorer";
import { useFormat } from "../../lib/format";
import { useSession } from "../../session/context";
import { servedChain } from "../../wallet/chains";
import { parseAmount, SLIPPAGE_OPTIONS, toDisplayNumber, toInputString, type Slippage } from "./amounts";
import type { TradeFailure } from "./tradeErrors";
import { useTradeAction, type TradeProgress, type TradeStep } from "./useTradeAction";
import { useTradePreview, useTradeReads } from "./useTradeReads";

type Side = "buy" | "sell";

/** Buy with USDC or sell for USDC, on the chain of the session. Everything the trade depends on is read on-chain. */
export function TradePanel({ index }: { index: Address }) {
  const { t } = useI18n();
  const f = useFormat();
  const session = useSession();
  const wallet = useAccount();
  const { switchChain, isPending: switching } = useSwitchChain();
  const apiChainId = useApiChainId();
  const addresses = useProtocolAddresses();
  const chainId = session.chainId;
  const contracts = { chainId, router: addresses.router, usdc: addresses.usdc, index };

  const [side, setSide] = useState<Side>("buy");
  const [input, setInput] = useState("");
  const [slippage, setSlippage] = useState<Slippage>("1");
  const [usePermit, setUsePermit] = useState(true);
  const tolerance = SLIPPAGE_OPTIONS[slippage];

  const account = session.address ? (session.address as Address) : undefined;
  const reads = useTradeReads(contracts, account);
  const action = useTradeAction(apiChainId);
  const symbol = reads.symbol ?? "";
  const usdcDecimals = reads.usdcDecimals ?? 6;
  const inDecimals = side === "buy" ? usdcDecimals : SHARES_DECIMALS;
  const outDecimals = side === "buy" ? SHARES_DECIMALS : usdcDecimals;
  const inUnit = side === "buy" ? "USDC" : symbol;
  const outUnit = side === "buy" ? symbol : "USDC";

  const amount = parseAmount(input, inDecimals);
  const preview = useTradePreview(contracts, side, amount, tolerance);
  const balance = side === "buy" ? reads.usdcBalance : reads.sharesBalance;
  const insufficient = amount !== null && balance !== undefined && amount > balance;
  const toleranceTooHigh = reads.maxTolerance !== undefined && tolerance >= reads.maxTolerance;
  const busy = action.progress.phase === "running" || action.progress.phase === "indexing";
  // The wallet is on a chain the app doesn't serve, or on the other local chain.
  const wrongChain = wallet.isConnected && wallet.chainId !== chainId;
  const targetChainName = servedChain(chainId)?.name ?? String(chainId);

  const switchSide = (next: Side) => {
    setSide(next);
    setInput("");
    action.reset();
  };

  // After a trade that went through the amount is cleared: the balance it was checked against has changed.
  const clearOnSuccess = (ok: boolean) => {
    if (ok) setInput("");
  };

  const submit = () => {
    if (!account || amount === null) return;
    const run =
      side === "buy"
        ? action.buy({ contracts, account, usdcAmount: amount, tolerance, usePermit, allowance: reads.usdcAllowance ?? 0n })
        : action.sell({ contracts, account, sharesAmount: amount, tolerance });
    void run.then(clearOnSuccess);
  };

  const retryWithApprove = () => {
    setUsePermit(false);
    if (!account || amount === null) return;
    void action
      .buy({ contracts, account, usdcAmount: amount, tolerance, usePermit: false, allowance: reads.usdcAllowance ?? 0n })
      .then(clearOnSuccess);
  };

  let cta: string;
  let onClick: () => void = submit;
  let disabled: boolean;
  if (!account) {
    cta = t.trade.connectToTrade;
    onClick = session.openConnect;
    disabled = false;
  } else if (session.signInPending) {
    // Session still loading (or the API busy): neither trade nor ask for a signature yet.
    cta = t.common.loading;
    disabled = true;
  } else if (session.signInRequired && !session.signedIn) {
    // Signing in is part of connecting (RainbowKit's authentication): a wallet that hasn't signed doesn't trade.
    cta = t.trade.signInToTrade;
    onClick = session.openSignIn;
    disabled = false;
  } else if (wrongChain) {
    cta = t.trade.switchNetwork(targetChainName);
    onClick = () => switchChain({ chainId });
    disabled = switching;
  } else if (reads.initialized === false) {
    cta = t.trade.notInitialized;
    disabled = true;
  } else if (amount === null) {
    cta = input.trim() === "" ? t.trade.enterAmount : t.trade.invalidAmount;
    disabled = true;
  } else if (insufficient) {
    cta = t.trade.insufficient;
    disabled = true;
  } else {
    cta = side === "buy" ? t.trade.buy : t.trade.sell;
    disabled = busy || toleranceTooHigh || preview.estimate === undefined;
  }

  const estimate = preview.estimate !== undefined ? toDisplayNumber(preview.estimate, outDecimals) : undefined;
  const minimum = preview.minimum !== undefined ? toDisplayNumber(preview.minimum, outDecimals) : undefined;
  const amountNumber = amount !== null ? toDisplayNumber(amount, inDecimals) : undefined;
  // USDC per share from the preview: what this trade gets, fees and swap included.
  const pricePerShare =
    estimate && amountNumber ? (side === "buy" ? amountNumber / estimate : estimate / amountNumber) : undefined;
  const plannedSteps: TradeStep[] =
    side === "sell" ? ["sell"] : usePermit ? ["permit", "buy"] : amount !== null && (reads.usdcAllowance ?? 0n) >= amount ? ["buy"] : ["approve", "buy"];

  return (
    <Card className="lg:sticky lg:top-24">
      <Segmented
        label={`${t.trade.buy} / ${t.trade.sell}`}
        block
        value={side}
        onChange={switchSide}
        items={[
          { id: "buy", label: t.trade.buy },
          { id: "sell", label: t.trade.sell },
        ]}
      />

      <div className="mt-5">
        <div className="mb-1.5 flex items-center justify-between text-xs text-ink-500">
          <span>{side === "buy" ? t.trade.youPay : t.trade.youSell}</span>
          {account && balance !== undefined && (
            <button
              type="button"
              className="font-semibold text-brand-600 hover:underline"
              onClick={() => setInput(toInputString(balance, inDecimals))}
              disabled={busy}
            >
              {t.trade.balance(`${f.number(toDisplayNumber(balance, inDecimals), 4)} ${inUnit}`)} · {t.common.max}
            </button>
          )}
        </div>
        <label className="relative block">
          <span className="sr-only">{side === "buy" ? t.trade.youPay : t.trade.youSell}</span>
          <input
            inputMode="decimal"
            value={input}
            disabled={busy}
            onChange={(e) => {
              setInput(e.target.value);
              if (action.progress.phase === "done" || action.progress.phase === "failed") action.reset();
            }}
            placeholder="0.00"
            className={cx("w-full py-3 pr-28 text-xl font-semibold tabular-nums", (insufficient || (input && amount === null)) && "border-loss-600")}
          />
          <span className="absolute top-1/2 right-4 max-w-24 -translate-y-1/2 truncate text-sm font-semibold text-ink-500">{inUnit}</span>
        </label>
      </div>

      <div className="my-3 flex justify-center text-ink-300">
        <Icon name="chevronDown" />
      </div>

      <div className="rounded-xl bg-ink-50 p-4">
        <div className="text-xs text-ink-500">{t.trade.youReceive}</div>
        <div className="mt-1 flex items-baseline justify-between gap-2">
          <span className="text-xl font-semibold text-ink-900 tabular-nums">
            {estimate !== undefined ? f.number(estimate, side === "buy" ? 4 : 2) : "—"}
          </span>
          <span className="truncate text-sm font-semibold text-ink-500">{outUnit}</span>
        </div>
        <div className="mt-2 flex justify-between text-xs text-ink-500">
          <span>{t.trade.minReceived}</span>
          <span className="tabular-nums">
            {minimum !== undefined ? `${f.number(minimum, side === "buy" ? 4 : 2)} ${outUnit}` : "—"}
          </span>
        </div>
        {pricePerShare !== undefined && <div className="mt-1 text-xs text-ink-500">{t.trade.rate("USDC", f.number(pricePerShare, 4))}</div>}
        {preview.error && amount !== null && <PreviewError error={preview.error} />}
      </div>

      <div className="mt-4 flex items-center justify-between gap-3">
        <span className="text-sm text-ink-700">{t.trade.slippage}</span>
        <Segmented
          label={t.trade.slippage}
          value={slippage}
          onChange={setSlippage}
          items={[
            { id: "0.5", label: "0.5%" },
            { id: "1", label: "1%" },
            { id: "2", label: "2%" },
          ]}
        />
      </div>

      {side === "buy" && (
        <label className="mt-4 flex cursor-pointer items-start gap-3">
          <input
            type="checkbox"
            checked={usePermit}
            disabled={busy}
            onChange={(e) => setUsePermit(e.target.checked)}
            className="mt-0.5 size-4 accent-brand-600"
          />
          <span>
            <span className="block text-sm font-semibold text-ink-900">{t.trade.usePermit}</span>
            <span className="block text-xs text-ink-500">{usePermit ? t.trade.usePermitHint : t.trade.useApproveHint}</span>
          </span>
        </label>
      )}

      <Steps steps={action.progress.phase === "running" ? action.progress.steps : plannedSteps} progress={action.progress} />

      <Button block size="lg" className="mt-5" disabled={disabled} onClick={onClick}>
        {busy ? <Icon name="spinner" className="size-4 animate-spin" /> : null}
        {cta}
      </Button>

      <ProgressMessage progress={action.progress} onRetryWithApprove={retryWithApprove} />
      <p className="mt-3 text-xs text-ink-500">{t.trade.oracleNote}</p>
    </Card>
  );
}

function Steps({ steps, progress }: { steps: TradeStep[]; progress: TradeProgress }) {
  const { t } = useI18n();
  const label: Record<TradeStep, string> = {
    permit: t.trade.stepPermit("USDC"),
    approve: t.trade.stepApprove("USDC"),
    buy: t.trade.stepBuy,
    sell: t.trade.stepSell,
  };
  const currentIndex = progress.phase === "running" ? steps.indexOf(progress.current) : -1;
  const allDone = progress.phase === "indexing" || progress.phase === "done";

  return (
    <div className="mt-4">
      <div className="mb-2 text-xs font-medium tracking-wide text-ink-500 uppercase">{t.trade.steps}</div>
      <ol className="flex flex-col gap-2">
        {steps.map((s, i) => {
          const done = allDone || (currentIndex >= 0 && i < currentIndex);
          const active = i === currentIndex;
          return (
            <li key={s} className="flex items-center gap-2 text-sm text-ink-700">
              <span
                className={cx(
                  "flex size-5 items-center justify-center rounded-full text-[11px] font-bold",
                  done ? "bg-gain-600 text-white" : active ? "bg-brand-600 text-white" : "bg-brand-100 text-brand-700",
                )}
              >
                {done ? <Icon name="check" className="size-3" /> : i + 1}
              </span>
              <span className={cx(active && "font-semibold text-ink-900")}>{label[s]}</span>
              {active && progress.phase === "running" && (
                <span className="ml-auto text-xs text-ink-500">
                  {progress.status === "simulating" ? t.trade.checking : progress.status === "wallet" ? t.trade.confirmInWallet : t.trade.waitingConfirmation}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function failureText(t: ReturnType<typeof useI18n>["t"], failure: TradeFailure): string {
  switch (failure.kind) {
    case "rejected":
      return t.trade.errors.rejected;
    case "insufficient":
      return t.trade.errors.insufficient;
    case "slippage":
      return t.trade.errors.slippage;
    case "stalePrice":
      return t.trade.errors.stalePrice;
    case "notInitialized":
      return t.trade.notInitialized;
    case "unknownRevert":
      return t.trade.errors.unknownRevert;
    case "revert":
      return t.trade.errors.revert(failure.errorName);
    case "network":
      return t.trade.errors.network;
  }
}

function ProgressMessage({ progress, onRetryWithApprove }: { progress: TradeProgress; onRetryWithApprove: () => void }) {
  const { t } = useI18n();
  if (progress.phase === "indexing") {
    return <p className="mt-3 rounded-lg bg-brand-50 p-3 text-xs text-brand-700">{t.trade.indexing}</p>;
  }
  if (progress.phase === "done") {
    return (
      <p className="mt-3 rounded-lg bg-gain-50 p-3 text-xs text-gain-700">
        {progress.side === "buy" ? t.trade.doneBuy : t.trade.doneSell} {progress.indexed ? "" : t.trade.indexerLate}
        <TxHash hash={progress.hash} />
      </p>
    );
  }
  if (progress.phase === "failed") {
    return (
      <div className={cx("mt-3 rounded-lg p-3 text-xs", progress.failure.kind === "rejected" ? "bg-ink-50 text-ink-700" : "bg-loss-50 text-loss-700")}>
        <p>{failureText(t, progress.failure)}</p>
        {progress.permitFallback && (
          <div className="mt-2">
            <p className="text-ink-700">{t.trade.permitFallback}</p>
            <Button size="sm" variant="secondary" className="mt-2" onClick={onRetryWithApprove}>
              {t.trade.retryWithApprove}
            </Button>
          </div>
        )}
      </div>
    );
  }
  return null;
}

function TxHash({ hash }: { hash: string }) {
  const { chainId } = useSession();
  const { t } = useI18n();
  const url = txUrl(chainId, hash);
  const short = `${hash.slice(0, 10)}…${hash.slice(-6)}`;
  return url ? (
    <a href={url} target="_blank" rel="noreferrer" className="ml-1 font-semibold underline">
      {t.common.viewTx}
    </a>
  ) : (
    <span className="ml-1 font-mono">{short}</span>
  );
}

function PreviewError({ error }: { error: Error }) {
  const { t } = useI18n();
  // The preview reads the Chainlink prices: a stale feed is the usual reason it fails.
  const stale = /PriceIsStale|PriceFeedRoundStale|PriceFeedNotAvailable/.test(error.message);
  return <p className="mt-2 text-xs text-loss-700">{stale ? t.trade.errors.stalePrice : t.trade.errors.previewFailed}</p>;
}
