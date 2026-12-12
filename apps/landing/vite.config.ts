import { KUMIRO_MARK as K } from "./src/brand-marks";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Connect } from "vite";
import { config } from "./src/static/config";
import { locales, type Locale } from "./src/static/copy";
import { discovery, htmlPath, loc, page, routes, type Inputs } from "./src/static/site";

const root = fileURLToPath(new URL(".", import.meta.url));
const file = (p: string) => readFileSync(resolve(root, p), "utf8");
const fontFiles: Record<string, string> = {
  "fonts/display.woff2": "../../packages/brand/fonts/space-grotesk-bold.woff2",
  "fonts/display-OFL.txt": "../../packages/brand/fonts/OFL.txt",
  "fonts/mono.woff2":
    "node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2",
  "fonts/mono-OFL.txt": "node_modules/@fontsource/jetbrains-mono/LICENSE",
  "fonts/inter-400.woff2": "node_modules/@fontsource/inter/files/inter-latin-400-normal.woff2",
  "fonts/inter-600.woff2": "node_modules/@fontsource/inter/files/inter-latin-600-normal.woff2",
  "fonts/inter-800.woff2": "node_modules/@fontsource/inter/files/inter-latin-800-normal.woff2",
  "fonts/inter-OFL.txt": "node_modules/@fontsource/inter/LICENSE",
};
const css = (
  file("../../packages/brand/src/tokens.css")
    .replace("../fonts/space-grotesk-bold.woff2", "/fonts/display.woff2")
    .replace("font-display: swap", "font-display: optional") + file("src/static/surface.css")
)
  .replace(/\s+/g, " ")
  .replace(/\s*([{}:;,])\s*/g, "$1")
  .trim();
const hash = createHash("sha256").update(css).digest("base64");
export default defineConfig(({ mode }) => {
  const c = config({
    ...loadEnv(mode, root, ["VITE_", "PUBLIC_", "BRAND_ENV", "API_URL", "SITE_URL"]),
    ...process.env,
  });
  const facts = discovery(c),
    mapping = new Map<string, { l: Locale; p: string }>();
  for (const l of locales) for (const p of routes) mapping.set(loc(l, p), { l, p });
  const input = (): Inputs => ({
    quick: file("../../docs/quickstart-mcp.md"),
    bridge: file("../../docs/bridge.md"),
    changelog: file("../../CHANGELOG.md"),
    privacy: file("../../docs/legal/privacy.md"),
    terms: file("../../docs/legal/terms.md"),
    refund: file("../../docs/legal/refund.md"),
    commerce: file("../../docs/legal/commerce.md"),
    css,
    mark:
      '<svg width="33" height="33" viewBox="' +
      K.viewBox +
      '" role="img" aria-label="Kumiro"><rect width="1360" height="1360" rx="300" fill="' +
      K.bg +
      '"/><g transform="' +
      K.transform +
      '" fill="' +
      K.fg +
      '"><path d="' +
      K.d +
      '"/></g><circle cx="' +
      K.dotCx +
      '" cy="' +
      K.dotCy +
      '" r="' +
      K.dotR +
      '" fill="' +
      K.dot +
      '"/></svg>',
  });
  const headers: Record<string, string> = {
    "Content-Security-Policy":
      "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; script-src 'self'" +
      (c.key ? " https://challenges.cloudflare.com" : "") +
      "; style-src 'self' 'sha256-" +
      hash +
      "'; img-src 'self'; font-src 'self'; form-action " +
      c.api +
      "; connect-src 'self' " +
      c.api +
      (c.key
        ? " https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com"
        : "; frame-src 'none'"),
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  };
  const manifest =
    "/*\n" +
    Object.entries(headers)
      .map(([k, v]) => "  " + k + ": " + v)
      .join("\n") +
    "\n";
  const reportHeaders = (res: Parameters<Connect.NextHandleFunction>[1]) => {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  };
  const middleware =
    (preview: boolean): Connect.NextHandleFunction =>
    (req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      const pathname = (req.url || "/").split("?")[0]!;
      if (pathname.includes("..") || pathname.includes("%") || pathname.includes("\\"))
        return next();
      const clean =
        pathname
          .replace(/\/index\.html$/, "/")
          .replace(/\.html$/, "")
          .replace(/\/+$/, "") || "/";
      const item = mapping.get(clean),
        name = pathname.slice(1);
      reportHeaders(res);
      if (Object.hasOwn(facts, name)) {
        res.setHeader(
          "Content-Type",
          name.endsWith(".xml") ? "application/xml; charset=utf-8" : "text/plain; charset=utf-8",
        );
        res.end(req.method === "HEAD" ? undefined : facts[name as keyof typeof facts]);
        return;
      }
      if (Object.hasOwn(fontFiles, name)) {
        res.setHeader(
          "Content-Type",
          name.endsWith(".woff2") ? "font/woff2" : "text/plain; charset=utf-8",
        );
        res.end(req.method === "HEAD" ? undefined : readFileSync(resolve(root, fontFiles[name]!)));
        return;
      }
      if (
        !item &&
        (pathname.startsWith("/@") ||
          pathname.startsWith("/node_modules/") ||
          pathname.startsWith("/src/") ||
          pathname.startsWith("/assets/") ||
          (existsSync(resolve(root, "public", name)) && name !== ""))
      )
        return next();
      const l =
        item?.l ||
        (clean === "/vi" || clean.startsWith("/vi/")
          ? "vi"
          : clean === "/ja" || clean.startsWith("/ja/")
            ? "ja"
            : "en");
      const p = item?.p || "/404";
      res.statusCode = p === "/404" ? 404 : 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      const output = resolve(root, "dist", htmlPath(loc(l, p)));
      res.end(
        req.method === "HEAD"
          ? undefined
          : preview && existsSync(output)
            ? readFileSync(output)
            : page(l, p, c, input()),
      );
    };
  return {
    appType: "mpa",
    server: { host: "127.0.0.1", port: 5174 },
    plugins: [
      {
        name: "kumiro-static-surfaces",
        configureServer(server) {
          server.middlewares.use(middleware(false));
        },
        configurePreviewServer(server) {
          server.middlewares.use(middleware(true));
        },
        transformIndexHtml: { order: "post", handler: () => page("en", "/", c, input()) },
        generateBundle() {
          const data = input();
          for (const [route, { l, p }] of mapping)
            if (route !== "/")
              this.emitFile({
                type: "asset",
                fileName: htmlPath(route),
                source: page(l, p, c, data),
              });
          for (const [fileName, source] of Object.entries(facts))
            this.emitFile({ type: "asset", fileName, source });
          this.emitFile({ type: "asset", fileName: "_headers", source: manifest });
          for (const [fileName, source] of Object.entries(fontFiles))
            this.emitFile({ type: "asset", fileName, source: readFileSync(resolve(root, source)) });
        },
      },
    ],
  };
});
