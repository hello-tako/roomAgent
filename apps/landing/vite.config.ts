import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig, type ConfigEnv, type Plugin, type UserConfig } from "vite";
import base from "../web/vite.config";
import { brandEnvironment, brandUrls } from "../../packages/domain/src/brand";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

const BASE_LANDING_ROUTES = [
  "/",
  "/join",
  "/pricing",
  "/docs",
  "/docs/agents",
  "/docs/agents/muse",
  "/docs/agents/cue",
  "/docs/agents/hark",
  "/docs/agents/grokbot",
  "/docs/agents/dots",
  "/docs/agents/claude-duet",
  "/docs/agents/openclaw",
  "/docs/agents/hermes",
  "/docs/agents/claude-code",
  "/docs/agents/codex",
  "/docs/agents/gemini-cli",
  "/docs/agents/cursor",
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

export function resolveLandingRoutes(
  envVars: Record<string, string | undefined> = process.env,
): readonly string[] {
  const personaEnabled = ["1", "true"].includes(envVars.VITE_W6_PERSONA_LANDING_ENABLED ?? "");
  const statusEnabled = ["1", "true"].includes(envVars.VITE_W8_PUBLIC_STATUS_ENABLED ?? "");
  return [
    ...BASE_LANDING_ROUTES,
    ...(statusEnabled ? ["/status"] : []),
    ...(personaEnabled ? PERSONA_LANDING_ROUTES : []),
  ];
}

/** Public discovery files for the landing host, stamped with the build's site origin. */
export const LANDING_ROUTES = resolveLandingRoutes();

export function stampDiscoveryHtml(html: string, siteOrigin: string): string {
  const site = siteOrigin.replace(/\/$/, "");
  let out = html
    .replace(
      /(<meta\b[^>]*\b(?:property|name)=["'](?:og:image|twitter:image)["'][^>]*\bcontent=["'])\/brand\/og-image\.png(["'][^>]*>)/gi,
      `$1${site}/brand/og-image.png$2`,
    )
    .replace(
      /(<meta\b[^>]*\bcontent=["'])\/brand\/og-image\.png(["'][^>]*\b(?:property|name)=["'](?:og:image|twitter:image)["'][^>]*>)/gi,
      `$1${site}/brand/og-image.png$2`,
    );
  if (!/\bname=["']twitter:image["']/i.test(out)) {
    out = out.replace(
      /(<meta\b[^>]*\bname=["']twitter:card["'][^>]*>)/i,
      `$1\n    <meta name="twitter:image" content="${site}/brand/og-image.png" />`,
    );
  }
  if (!/\brel=["']canonical["']/i.test(out)) {
    out = out.replace("</head>", `    <link rel="canonical" href="${site}/" />\n  </head>`);
  }
  return out;
}

export function rewriteRouteCanonical(html: string, canonicalHref: string): string {
  if (/<link\b[^>]*\brel=["']canonical["'][^>]*>/i.test(html)) {
    return html.replace(
      /<link\b[^>]*\brel=["']canonical["'][^>]*>/i,
      `<link rel="canonical" href="${canonicalHref}" />`,
    );
  }
  return html.replace("</head>", `    <link rel="canonical" href="${canonicalHref}" />\n  </head>`);
}

export function discovery(siteOrigin: string, routes: readonly string[] = LANDING_ROUTES): Plugin {
  const site = siteOrigin.replace(/\/$/, "");
  return {
    name: "kumiro-landing-discovery",
    writeBundle(options) {
      if (!options.dir) return;
      const rootHtml = readFileSync(join(options.dir, "index.html"), "utf8");
      for (const routePath of routes) {
        if (routePath === "/") continue;
        const relDir = routePath.replace(/^\/+/, "");
        const targetDir = join(options.dir, relDir);
        mkdirSync(targetDir, { recursive: true });
        const routeHtml = rewriteRouteCanonical(rootHtml, `${site}${routePath}`);
        writeFileSync(join(targetDir, "index.html"), routeHtml, "utf8");
      }
    },
    transformIndexHtml(html) {
      return stampDiscoveryHtml(html, site);
    },
    generateBundle() {
      const urls = routes
        .map((p) => `  <url><loc>${site}${p === "/" ? "/" : p}</loc></url>`)
        .join("\n");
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
