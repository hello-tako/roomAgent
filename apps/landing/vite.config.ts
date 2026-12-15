import { mkdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig, type ConfigEnv, type Plugin, type UserConfig } from "vite";
import base from "../web/vite.config";
import { brandEnvironment, brandUrls } from "../../packages/domain/src/brand";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

const BASE_LANDING_ROUTES = [
  "/",
  "/pricing",
  "/docs",
  "/security",
  "/changelog",
  "/support",
  "/privacy",
  "/terms",
  "/refund",
  "/legal/commerce",
] as const;

const PERSONA_LANDING_ROUTES = [
  "/for/dev",
  "/for/creator",
  "/for/commerce",
  "/for/research",
  "/for/support",
  "/for/agency",
] as const;

const personaRoutesEnabled = ["1", "true"].includes(
  process.env.VITE_W6_PERSONA_LANDING_ENABLED ?? "",
);

const publicStatusEnabled = ["1", "true"].includes(process.env.VITE_W8_PUBLIC_STATUS_ENABLED ?? "");

/** Public discovery files for the landing host, stamped with the build's site origin. */
export const LANDING_ROUTES = [
  ...BASE_LANDING_ROUTES,
  ...(publicStatusEnabled ? ["/status"] : []),
  ...(personaRoutesEnabled ? PERSONA_LANDING_ROUTES : []),
] as const;

function discovery(site: string): Plugin {
  return {
    name: "kumiro-landing-discovery",
    writeBundle(options) {
      if (!options.dir) return;
      mkdirSync(join(options.dir, "support"), { recursive: true });
      copyFileSync(join(options.dir, "index.html"), join(options.dir, "support/index.html"));
    },
    transformIndexHtml(html) {
      if (/rel=["']canonical["']/i.test(html)) {
        return html;
      }
      return html.replace("</head>", `    <link rel="canonical" href="${site}/" />\n  </head>`);
    },
    generateBundle() {
      const urls = LANDING_ROUTES.map(
        (p) => `  <url><loc>${site}${p === "/" ? "/" : p}</loc></url>`,
      ).join("\n");
      this.emitFile({
        type: "asset",
        fileName: "robots.txt",
        source: `User-agent: *\nAllow: /\nSitemap: ${site}/sitemap.xml\n`,
      });
      this.emitFile({
        type: "asset",
        fileName: "sitemap.xml",
        source: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
      });
    },
  };
}

// The landing surface is built from the shared app in apps/web with VITE_SURFACE=landing.
process.env.VITE_SURFACE = "landing";
const env = brandEnvironment(process.env.VITE_BRAND_ENV, false);

export default defineConfig((configEnv: ConfigEnv) =>
  mergeConfig((base as (e: ConfigEnv) => UserConfig)(configEnv), {
    root: here("../web"),
    envDir: here("../web"),
    plugins: [discovery(brandUrls(env).SITE_URL)],
    build: { outDir: here("dist"), emptyOutDir: true },
  }),
);
