import type { ReactNode } from "react";
import { BrowserRouter } from "react-router";
import { PriceDialogProvider } from "./features/personal/PriceDialogProvider";
import { I18nProvider } from "./i18n/I18nProvider";
import { SessionProvider } from "./session/SessionProvider";
import { WalletProvider } from "./wallet/WalletProvider";

/**
 * Every context the app runs in. The order matters, each provider reads the ones outside it:
 * - I18nProvider first: WalletProvider passes the locale to RainbowKit;
 * - WalletProvider: wagmi, TanStack Query, the SIWE provider and RainbowKit, which everything below reads;
 * - BrowserRouter before the session, so anything inside it can navigate;
 * - SessionProvider: connection, sign-in, chain and owner status from wagmi, RainbowKit and SIWE;
 * - PriceDialogProvider last: the price dialog reads the session and the API.
 */
export function Providers({ children }: { children: ReactNode }) {
  return (
    <I18nProvider>
      <WalletProvider>
        <BrowserRouter>
          <SessionProvider>
            <PriceDialogProvider>{children}</PriceDialogProvider>
          </SessionProvider>
        </BrowserRouter>
      </WalletProvider>
    </I18nProvider>
  );
}
