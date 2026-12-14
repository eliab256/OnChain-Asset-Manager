import { useState } from "react";
import { Link, NavLink } from "react-router";
import { useI18n } from "../../i18n/context";
import { useSession } from "../../session/context";
import { Icon } from "../ui/Icon";
import { cx } from "../ui/cx";
import { AccountMenu } from "./AccountMenu";
import { NotificationBell } from "./NotificationBell";
import { ChainSelect, LanguageSelect } from "./Selectors";

export function Header() {
  const { t } = useI18n();
  const { isAdmin, signedIn } = useSession();
  const [menuOpen, setMenuOpen] = useState(false);

  // The admin link exists only for a signed-in MultiSig owner.
  const links = [
    { to: "/", label: t.nav.indexes, end: true },
    { to: "/compare", label: t.nav.compare, end: false },
    { to: "/portfolio", label: t.nav.portfolio, end: false },
    ...(isAdmin ? [{ to: "/admin", label: t.nav.admin, end: false }] : []),
  ];

  const desktopLink = ({ isActive }: { isActive: boolean }) =>
    cx("rounded-lg px-3 py-2 text-sm font-semibold transition-colors", isActive ? "bg-brand-200 text-brand-700" : "text-ink-700 hover:text-brand-700");
  const mobileLink = ({ isActive }: { isActive: boolean }) =>
    cx("block rounded-lg px-3 py-3 text-base font-semibold", isActive ? "bg-brand-200 text-brand-700" : "text-ink-700");

  return (
    <header className="sticky top-0 z-30 border-b border-brand-200 bg-white text-ink-900 shadow-sm">
      <div className="mx-auto flex h-16 max-w-7xl items-center gap-3 px-4 sm:px-6">
        <button
          type="button"
          className="-ml-2 rounded-lg p-2 text-ink-700 hover:bg-brand-200 lg:hidden"
          onClick={() => setMenuOpen((o) => !o)}
          aria-expanded={menuOpen}
          aria-controls="mobile-menu"
          aria-label={menuOpen ? t.nav.closeMenu : t.nav.menu}
        >
          <Icon name={menuOpen ? "close" : "menu"} />
        </button>

        <Link to="/" className="flex items-center gap-2 font-bold" aria-label={t.common.appName} onClick={() => setMenuOpen(false)}>
          <img src="/Logo.png" alt="" className="size-12 object-contain" />
          <span className="hidden sm:inline">{t.common.appName}</span>
        </Link>

        <nav className="ml-4 hidden items-center gap-1 lg:flex">
          {links.map((l) => (
            <NavLink key={l.to} to={l.to} end={l.end} className={desktopLink}>
              {l.label}
            </NavLink>
          ))}
        </nav>

        <div className="ml-auto flex items-center gap-2">
          <ChainSelect className="hidden w-44 md:block" />
          <LanguageSelect className="hidden w-28 md:block" />
          {signedIn && <NotificationBell />}
          <AccountMenu />
        </div>
      </div>

      {menuOpen && (
        <div id="mobile-menu" className="border-t border-brand-200 px-4 pt-2 pb-4 lg:hidden">
          <nav className="flex flex-col">
            {links.map((l) => (
              <NavLink key={l.to} to={l.to} end={l.end} className={mobileLink} onClick={() => setMenuOpen(false)}>
                {l.label}
              </NavLink>
            ))}
          </nav>
          <div className="mt-3 grid grid-cols-2 gap-3 md:hidden">
            <div>
              <div className="mb-1 text-xs text-ink-500">{t.nav.network}</div>
              <ChainSelect />
            </div>
            <div>
              <div className="mb-1 text-xs text-ink-500">{t.nav.language}</div>
              <LanguageSelect />
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
