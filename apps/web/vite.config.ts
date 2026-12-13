import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { brandEnvironment, brandUrls } from "../../packages/domain/src/brand";

const api = "http://127.0.0.1:8787";

/**
 * One source tree, two deployable surfaces. `VITE_SURFACE=landing` builds kumiro.dev
 * (marketing + legal), anything else builds the console (console.kumiro.dev). The other
 * surface is dropped at build time, so the console never ships the Three.js hero.
 */
/** The console is private: keep it out of search indexes. */
const consoleNoIndex: Plugin = {
  name: "kumiro-console-noindex",
  transformIndexHtml(html) {
    return process.env.VITE_SURFACE === "landing"
      ? html
      : html.replace("<head>", '<head>\n    <meta name="robots" content="noindex, nofollow" />');
  },
};

export default defineConfig(({ command }) => ({
  plugins: [react(), tailwindcss(), consoleNoIndex],
  // Only this build's origins are compiled in (not the whole brand table).
  define: {
    __KUMIRO_ORIGINS__: JSON.stringify(
      brandUrls(brandEnvironment(process.env.VITE_BRAND_ENV, command === "serve")),
    ),
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1400,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (
            /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(react|react-dom|react-router|react-router-dom|scheduler)\//.test(
              id,
            )
          )
            return "vendor-react";
          return undefined;
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/orgs": { target: api, ws: true },
      "/oauth": api,
      "/billing": api,
      "/health": api,
    },
  },
}));
