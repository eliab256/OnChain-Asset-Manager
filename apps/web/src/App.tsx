import { lazy } from "react";
import { Route, Routes } from "react-router";
import { AppLayout } from "./components/layout/AppLayout";
import { RequireMultisigOwner } from "./features/admin/RequireMultisigOwner";
import { IndexListPage } from "./pages/IndexListPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { Providers } from "./Providers";

// Pages other than the index list load when first visited (Suspense in AppLayout): admin and compare are the heaviest
// and most visitors never open them.
const AdminPage = lazy(() => import("./pages/AdminPage").then((m) => ({ default: m.AdminPage })));
const AllowancesPage = lazy(() => import("./pages/AllowancesPage").then((m) => ({ default: m.AllowancesPage })));
const ComparePage = lazy(() => import("./pages/ComparePage").then((m) => ({ default: m.ComparePage })));
const IndexDetailPage = lazy(() => import("./pages/IndexDetailPage").then((m) => ({ default: m.IndexDetailPage })));
const LinkedWalletsPage = lazy(() => import("./pages/LinkedWalletsPage").then((m) => ({ default: m.LinkedWalletsPage })));
const NotificationsPage = lazy(() => import("./pages/NotificationsPage").then((m) => ({ default: m.NotificationsPage })));
const PortfolioPage = lazy(() => import("./pages/PortfolioPage").then((m) => ({ default: m.PortfolioPage })));

// The routes of the app; the contexts they run in are in Providers.tsx.
export function App() {
  return (
    <Providers>
      <Routes>
        <Route element={<AppLayout />}>
          <Route index element={<IndexListPage />} />
          <Route path="index/:address" element={<IndexDetailPage />} />
          <Route path="compare" element={<ComparePage />} />
          <Route path="portfolio" element={<PortfolioPage />} />
          <Route path="portfolio/allowances" element={<AllowancesPage />} />
          <Route path="wallets" element={<LinkedWalletsPage />} />
          <Route path="notifications" element={<NotificationsPage />} />
          <Route
            path="admin"
            element={
              <RequireMultisigOwner>
                <AdminPage />
              </RequireMultisigOwner>
            }
          />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </Providers>
  );
}
