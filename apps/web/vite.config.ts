import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { securityHeadersPlugin } from "./deploy/headersPlugin";
import { securityHeaders } from "./deploy/securityHeaders";

/**
 * Libraries loaded at startup, each in its own chunk: they change far less often than the app, so a new deploy
 * leaves them in the browser's cache. Modules imported dynamically (RainbowKit's locales and wallet icons, viem's
 * optional parts) are left to Rollup, so they keep loading only when needed.
 */
const VENDOR_CHUNKS: [RegExp, string][] = [
  [/\/node_modules\/@rainbow-me\//, "rainbowkit"],
  // wagmi and viem together: split, they form a cycle (wagmi -> viem -> wagmi) that Rollup can't order.
  [/\/node_modules\/(wagmi|@wagmi|viem|ox|abitype|@noble|@scure|@adraffy)\//, "web3"],
  [/\/node_modules\/(react|react-dom|scheduler|react-router)\//, "react"],
  [/\/node_modules\/@tanstack\//, "query"],
];

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, import.meta.dirname, "VITE_");
  return {
  // The security headers read the same VITE_* variables as the bundle of this mode (deploy/headersPlugin.ts).
  plugins: [react(), tailwindcss(), securityHeadersPlugin(env)],
  // `vite preview` serves the build with the headers a host would send, so e2e/csp.e2e.ts tests the real policy.
  preview: { headers: securityHeaders(env, { reportOnly: process.env.CSP_REPORT_ONLY === "true" }) },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id, { getModuleInfo }) {
          if (!id.includes("/node_modules/")) return undefined;
          if ((getModuleInfo(id)?.dynamicImporters.length ?? 0) > 0) return undefined;
          return VENDOR_CHUNKS.find(([pattern]) => pattern.test(id))?.[1];
        },
      },
    },
  },
};
});
