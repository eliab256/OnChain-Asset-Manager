import { LOCALES, LOCALE_LABELS, isLocale, useI18n } from "../../i18n/context";
import { useSession } from "../../session/context";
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

export function ChainSelect({ className, onHeader = true }: { className?: string; onHeader?: boolean }) {
  const { chain, setChain } = useSession();
  const { t } = useI18n();
  return (
    <label className={cx("block", className)}>
      <span className="sr-only">{t.nav.network}</span>
      <select
        value={chain}
        onChange={(e) => setChain(e.target.value === "fork" ? "fork" : "anvil")}
        className={cx("w-full py-1.5 text-sm", onHeader && ON_HEADER)}
      >
        <option value="anvil">{t.chains.anvil} · 31337</option>
        <option value="fork">{t.chains.fork} · 31338</option>
      </select>
    </label>
  );
}
