import { useState } from "react";
import { isAddress, type Address as Hex } from "viem";
import { Address } from "../components/ui/Address";
import { Badge } from "../components/ui/Badge";
import { Banner } from "../components/ui/Banner";
import { Button } from "../components/ui/Button";
import { Card, CardHeader } from "../components/ui/Card";
import { EmptyState } from "../components/ui/EmptyState";
import { Icon } from "../components/ui/Icon";
import { PageHeader } from "../components/ui/PageHeader";
import { cx } from "../components/ui/cx";
import { useLinkedWallets, useUnlinkWallet } from "../features/personal/queries";
import { LinkExpiredError, useWalletLink } from "../features/personal/walletLink";
import { useI18n } from "../i18n/context";
import { useFormat } from "../lib/format";
import { useSession } from "../session/context";

const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export function LinkedWalletsPage() {
  const { t } = useI18n();
  const session = useSession();
  const link = useWalletLink();

  // The second wallet of a link in progress signs without a session: the two signatures are the proof (linkWallets).
  if (link.pending && same(session.address, link.pending.walletB)) {
    return (
      <>
        <PageHeader title={t.wallets.title} subtitle={t.wallets.subtitle} />
        <LinkCard />
      </>
    );
  }

  if (session.signInPending) return <p className="py-16 text-center text-sm text-ink-500">{t.common.loading}</p>;

  if (!session.signedIn || !session.address) {
    return (
      <>
        <PageHeader title={t.wallets.title} subtitle={t.wallets.subtitle} />
        <EmptyState
          icon="link"
          title={t.wallets.signInRequired}
          action={
            session.address ? (
              <Button onClick={session.openSignIn}>{t.account.signIn}</Button>
            ) : (
              <Button onClick={session.openConnect}>{t.account.connect}</Button>
            )
          }
        />
      </>
    );
  }

  return (
    <>
      <PageHeader title={t.wallets.title} subtitle={t.wallets.subtitle} />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_400px]">
        <div className="flex min-w-0 flex-col gap-6">
          <GroupCard />
          <Banner tone="ink" icon="shield" title={t.wallets.privacyNote} />
          <Card>
            <CardHeader title={t.wallets.sessions} subtitle={t.wallets.sessionsHint} />
            <Button variant="secondary" onClick={() => void session.signOutAll()}>
              <Icon name="logout" className="size-4" /> {t.account.signOutAll}
            </Button>
          </Card>
        </div>
        <LinkCard />
      </div>
    </>
  );
}

function GroupCard() {
  const { t } = useI18n();
  const f = useFormat();
  const session = useSession();
  const linked = useLinkedWallets();
  const unlink = useUnlinkWallet();
  const [failed, setFailed] = useState(false);
  const wallets = linked.data?.data.wallets ?? [];

  return (
    <Card>
      <CardHeader title={t.wallets.group} />
      <ul className="divide-y divide-ink-100">
        {wallets.map((w) => {
          const current = same(w.address, session.address);
          return (
            <li key={w.address} className="flex flex-wrap items-center gap-3 py-3">
              <span className="flex size-9 items-center justify-center rounded-full bg-ink-100 text-ink-700">
                <Icon name="wallet" className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Address address={w.address} />
                  {current && <Badge tone="brand">{t.wallets.current}</Badge>}
                </div>
                {w.linkedAt && (
                  <div className="mt-0.5 text-xs text-ink-500">
                    {t.wallets.linkedSince} {f.date(new Date(w.linkedAt))}
                  </div>
                )}
              </div>
              {!current && wallets.length > 1 && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setFailed(false);
                    unlink(w.address).catch(() => setFailed(true));
                  }}
                >
                  {t.wallets.unlink}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
      {failed && <p className="mt-2 text-sm text-loss-700">{t.wallets.unlinkFailed}</p>}
    </Card>
  );
}

/** Link a second wallet: the connected wallet signs, the user switches to the other one, which signs too. */
function LinkCard() {
  const { t } = useI18n();
  const session = useSession();
  const linked = useLinkedWallets();
  const link = useWalletLink();
  const [candidate, setCandidate] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const group = linked.data?.data.wallets.map((w) => w.address) ?? [];
  const target = candidate.trim();
  const valid = isAddress(target);
  const duplicate = group.some((w) => same(w, target)) || same(target, session.address);
  const inputError = target !== "" && (!valid ? t.wallets.invalidAddress : duplicate ? t.wallets.alreadyLinked : null);

  const pending = link.pending;
  const isSecondWallet = pending !== null && same(session.address, pending.walletB);
  // 1: sign with the connected wallet; 2: switch and sign with the other one; 3: done.
  const step: 1 | 2 | 3 = link.justLinked ? 3 : pending ? 2 : 1;
  const steps = [t.wallets.step1, t.wallets.step2, t.wallets.step3];

  const run = async (action: () => Promise<void>, okText: string | null) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      if (okText) setMessage({ ok: true, text: okText });
    } catch (err) {
      setMessage({ ok: false, text: err instanceof LinkExpiredError ? t.wallets.linkExpired : t.wallets.linkFailed });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="h-fit">
      <CardHeader title={t.wallets.linkNew} subtitle={t.wallets.linkNewHint} />

      {step === 1 && (
        <>
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-ink-500">{t.wallets.addressLabel}</span>
            <input
              value={candidate}
              onChange={(e) => setCandidate(e.target.value)}
              placeholder="0x…"
              className={cx("w-full font-mono", inputError && "border-loss-600")}
            />
          </label>
          {inputError && <p className="mt-1.5 text-xs text-loss-600">{inputError}</p>}
        </>
      )}

      <ol className="mt-5 flex flex-col gap-3">
        {steps.map((label, i) => {
          const n = i + 1;
          const done = step > n || step === 3;
          const active = step === n;
          return (
            <li key={label} className="flex items-center gap-3 text-sm">
              <span
                className={cx(
                  "flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-bold",
                  done ? "bg-brand-600 text-white" : active ? "bg-amber-500 text-ink-900" : "bg-ink-100 text-ink-500",
                )}
              >
                {done ? <Icon name="check" className="size-4" /> : n}
              </span>
              <span className={cx(active ? "font-semibold text-ink-900" : "text-ink-500")}>{label}</span>
            </li>
          );
        })}
      </ol>

      {step === 2 && pending && !isSecondWallet && <p className="mt-4 text-sm text-ink-700">{t.wallets.step2Hint(pending.walletB)}</p>}

      <div className="mt-5 flex flex-col gap-2">
        {step === 1 && session.address && (
          <Button block disabled={!valid || duplicate || busy} onClick={() => void run(() => link.start(session.address as Hex, target as Hex), null)}>
            <Icon name="signature" className="size-4" /> {t.wallets.start}
          </Button>
        )}
        {step === 2 && isSecondWallet && session.address && (
          <Button block disabled={busy} onClick={() => void run(() => link.complete(session.address as Hex), null)}>
            <Icon name="signature" className="size-4" /> {t.wallets.signWithThis}
          </Button>
        )}
        {step === 2 && !isSecondWallet && (
          <Button block variant="secondary" disabled>
            {t.wallets.waitingOther}
          </Button>
        )}
        {step === 2 && (
          <Button block variant="secondary" disabled={busy} onClick={link.cancel}>
            {t.wallets.cancelLink}
          </Button>
        )}
        {step === 3 && (
          <Button
            block
            variant="secondary"
            onClick={() => {
              setCandidate("");
              setMessage(null);
              link.dismiss();
            }}
          >
            {t.wallets.linkNew}
          </Button>
        )}
      </div>
      {step === 3 && <p className="mt-3 text-sm text-gain-700">{t.wallets.linked}</p>}
      {message && <p className={cx("mt-3 text-sm", message.ok ? "text-gain-700" : "text-loss-700")}>{message.text}</p>}
      <p className="mt-4 text-xs text-ink-500">{t.wallets.smartWalletNote}</p>
    </Card>
  );
}
