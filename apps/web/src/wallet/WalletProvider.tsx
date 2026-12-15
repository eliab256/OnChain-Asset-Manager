import { lightTheme, RainbowKitProvider, type Locale as RainbowLocale } from "@rainbow-me/rainbowkit";
import "@rainbow-me/rainbowkit/styles.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { WagmiProvider } from "wagmi";
import { createQueryClient } from "../api/queryClient";
import { useI18n } from "../i18n/context";
import { SiweProvider } from "../session/siwe";
import type { Locale } from "../i18n/context";
import { DEFAULT_CHAIN_ID } from "./chains";
import { wagmiConfig } from "./config";

// RainbowKit has no Italian: it falls back to English.
const RAINBOW_LOCALE: Record<Locale, RainbowLocale> = { en: "en-US", es: "es-419", it: "en-US" };

// The brand purple of the logo (--color-brand-600 in index.css).
const theme = lightTheme({ accentColor: "#7050a8", borderRadius: "medium" });

export function WalletProvider({ children }: { children: ReactNode }) {
  const { locale } = useI18n();
  const [queryClient] = useState(createQueryClient);
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <SiweProvider>
          <RainbowKitProvider theme={theme} locale={RAINBOW_LOCALE[locale]} initialChain={DEFAULT_CHAIN_ID} appInfo={{ appName: "OnChain Asset Manager" }}>
            {children}
          </RainbowKitProvider>
        </SiweProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
