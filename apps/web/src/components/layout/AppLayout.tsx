import { Suspense, useEffect } from "react";
import { Outlet, useLocation } from "react-router";
import { LiveUpdates } from "../../features/live/LiveUpdates";
import { useI18n } from "../../i18n/context";
import { Footer } from "./Footer";
import { Header } from "./Header";
import { IndexerStatusBanner } from "./IndexerStatusBanner";

export function AppLayout() {
  const { t } = useI18n();
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);

  return (
    <div className="flex min-h-screen flex-col">
      <Header />
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 sm:py-10">
        <IndexerStatusBanner />
        {/* Pages load on first visit (App.tsx): the header and the footer stay while one loads. */}
        <Suspense fallback={<p className="py-16 text-center text-sm text-ink-500">{t.common.loading}</p>}>
          <Outlet />
        </Suspense>
      </main>
      <Footer />
      <LiveUpdates />
    </div>
  );
}
