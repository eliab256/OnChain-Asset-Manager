import { lazy } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import { AppLayout } from "./components/layout/AppLayout";
import { RequireMultisigOwner } from "./features/admin/RequireMultisigOwner";
import { I18nProvider } from "./i18n/I18nProvider";
import { IndexListPage } from "./pages/IndexListPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { PriceDialogProvider } from "./features/personal/PriceDialogProvider";
import { SessionProvider } from "./session/SessionProvider";
import { WalletProvider } from "./wallet/WalletProvider";

// Pages other than the index list load when first visited (Suspense in AppLayout): admin and compare are the heaviest
// and most visitors never open them.
const AdminPage = lazy(() => import("./pages/AdminPage").then((m) => ({ default: m.AdminPage })));
const AllowancesPage = lazy(() => import("./pages/AllowancesPage").then((m) => ({ default: m.AllowancesPage })));
const ComparePage = lazy(() => import("./pages/ComparePage").then((m) => ({ default: m.ComparePage })));
const IndexDetailPage = lazy(() => import("./pages/IndexDetailPage").then((m) => ({ default: m.IndexDetailPage })));
const LinkedWalletsPage = lazy(() => import("./pages/LinkedWalletsPage").then((m) => ({ default: m.LinkedWalletsPage })));
const NotificationsPage = lazy(() => import("./pages/NotificationsPage").then((m) => ({ default: m.NotificationsPage })));
const PortfolioPage = lazy(() => import("./pages/PortfolioPage").then((m) => ({ default: m.PortfolioPage })));

// Wallet through wagmi and RainbowKit, sign-in through SIWE, data from the API and the chain (phase 6).
export function App() {
  return (
    <I18nProvider>
      <WalletProvider>
        <BrowserRouter>
          <SessionProvider>
            <PriceDialogProvider>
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
            </PriceDialogProvider>
          </SessionProvider>
        </BrowserRouter>
      </WalletProvider>
    </I18nProvider>
  );
}
