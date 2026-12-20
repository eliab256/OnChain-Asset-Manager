import { useEffect } from "react";
import { Outlet, useLocation } from "react-router";
import { LiveUpdates } from "../../features/live/LiveUpdates";
import { Footer } from "./Footer";
import { Header } from "./Header";
import { IndexerStatusBanner } from "./IndexerStatusBanner";

export function AppLayout() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);

  return (
    <div className="flex min-h-screen flex-col">
      <Header />
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 sm:py-10">
        <IndexerStatusBanner />
        <Outlet />
      </main>
      <Footer />
      <LiveUpdates />
    </div>
  );
}
