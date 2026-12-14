import { LOCALES, LOCALE_LABELS, isLocale, useI18n } from "../../i18n/context";
import { useSession } from "../../session/context";
import { SERVED_CHAINS } from "../../wallet/chains";
import { cx } from "../ui/cx";

/** Style of the selectors on the light purple header. */
const ON_HEADER = "border-brand-200 bg-white text-ink-900 focus:border-brand-600";

export function LanguageSelect({ className, onHeader = true }: { className?: string; onHeader?: boolean }) {
  const { locale, setLocale, t } = useI18n();
  return (
    <label className={cx("block", className)}>
      <span className="sr-only">{t.nav.language}</span>
      <select
        value={locale}
        onChange={(e) => {
          if (isLocale(e.target.value)) setLocale(e.target.value);
        }}
        className={cx("w-full py-1.5 text-sm", onHeader && ON_HEADER)}
      >
        {LOCALES.map((l) => (
          <option key={l} value={l}>
            {LOCALE_LABELS[l]}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Chains from src/wallet/chains.ts (deployment + definition + RPC). Hidden when there is only one. */
export function ChainSelect({ className, onHeader = true }: { className?: string; onHeader?: boolean }) {
  const { chainId, setChain } = useSession();
  const { t } = useI18n();
  if (SERVED_CHAINS.length < 2) return null;
  return (
    <label className={cx("block", className)}>
      <span className="sr-only">{t.nav.network}</span>
      <select value={chainId} onChange={(e) => setChain(Number(e.target.value))} className={cx("w-full py-1.5 text-sm", onHeader && ON_HEADER)}>
        {SERVED_CHAINS.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name} · {c.id}
          </option>
        ))}
      </select>
    </label>
  );
}
