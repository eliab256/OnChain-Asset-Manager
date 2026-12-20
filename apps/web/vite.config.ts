import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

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
export default defineConfig({
  plugins: [react(), tailwindcss()],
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
});
