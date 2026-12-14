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
function consoleNoIndex(): Plugin {
  let tags = "";
  let studio = false;
  return {
    name: "kumiro-console-noindex",
    configResolved({ env }) {
      if (env.VITE_SURFACE === "landing") return;
      tags = '<meta name="robots" content="noindex, nofollow" />';
      studio = ["1", "true"].includes(env.VITE_V7_UI_ENABLED ?? "");
      if (studio) tags += '\n    <meta name="kumiro-ui" content="v7" />';
    },
    transformIndexHtml(html) {
      // Document-level opt-outs override Studio's translate="yes" in browser translators.
      if (studio) {
        html = html
          .replace(/<meta name="google" content="notranslate"\s*\/?>/, "")
          .replace(/<(?:html\b|body\b|div id="root")[^>]*>/g, (tag) =>
            tag.replace(' translate="no"', "").replace(/\bnotranslate\b/, ""),
          );
      }
      return tags ? html.replace("<head>", `<head>\n    ${tags}`) : html;
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [react(), tailwindcss(), consoleNoIndex()],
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
