import { themes, tokens } from "../../brand/src/tokens";
import { brandUrls, type BrandEnvironment } from "./brand";
type Surface = "landing" | "console" | "admin";
/** Same-origin console path that returns the Access application token for this request. */
export const ACCESS_ASSERTION_PATH = "/__access/assertion";
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const STATIC_FILE_EXT_RE = /\/[^/]+\.[a-z0-9]{1,16}$/i;
const STATIC_ASSET_PREFIX_RE = /^\/(?:assets|brand|og)(?:\/|$)/i;

export function renderLightNotFoundHtml(homeHref = "/"): string {
  const safeHref = homeHref
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  return [
    "<!doctype html>",
    '<html lang="en" data-theme="light">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="color-scheme" content="light">',
    `<meta name="theme-color" content="${themes.light.bg}">`,
    "<title>404 — Page not found · Kumiro</title>",
    "</head>",
    `<body style='margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:${themes.light.bg};color:${themes.light.text};font-family:${tokens.body};'>`,
    `<main style='max-width:440px;width:100%;background:${themes.light.surface};border:1px solid ${themes.light.border};border-radius:${tokens.radiusLg};padding:32px;box-shadow:${tokens.shadowCard};'>`,
    `<p style='margin:0 0 8px;font-family:${tokens.mono};font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:${themes.light.accent};'>404 · Kumiro</p>`,
    `<h1 style='margin:0 0 10px;font-family:${tokens.display};font-size:24px;line-height:1.25;color:${themes.light.text};'>Page not found</h1>`,
    `<p style='margin:0 0 20px;font-size:14px;line-height:1.6;color:${themes.light.textMuted};'>The requested page could not be found.</p>`,
    `<a href="${safeHref}" style="display:inline-block;padding:10px 16px;border-radius:${tokens.radius};background:${themes.light.accent};color:${themes.light.accentFg};font-size:14px;font-weight:600;text-decoration:none;">Return to Kumiro</a>`,
    "</main>",
    "</body>",
    "</html>",
  ].join("");
}
const KNOWN_LANDING_ROUTES = new Set([
  "/",
  "/pricing",
  "/docs",
  "/security",
  "/changelog",
  "/privacy",
  "/terms",
  "/refund",
  "/legal/commerce",
  "/support",
  "/tokushoho",
  "/legal/privacy",
  "/legal/terms",
  "/legal/refund",
  "/status",
  "/for/dev",
  "/for/creator",
  "/for/commerce",
  "/for/research",
  "/for/support",
  "/for/agency",
]);
const LANDING_DOCS_SUBPATH = /^\/docs\/[A-Za-z0-9/_-]+$/;
const LANDING_REPLAY_SUBPATH = /^\/replay\/[A-Za-z0-9_-]+$/;
const LANDING_APP_SUBPATH = /^\/app(?:\/.*)?$/;
type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> };
  API?: { fetch(request: Request): Promise<Response> };
};
export function assetSurface(surface: Surface, env: BrandEnvironment = "prod-kumiro") {
  const urls = brandUrls(env),
    site = new URL(urls.SITE_URL),
    expected =
      surface === "landing"
        ? urls.SITE_URL
        : surface === "console"
          ? urls.CONSOLE_URL
          : urls.ADMIN_URL;
  const websocket = new URL(urls.API_URL);
  websocket.protocol = "wss:";
  const base = {
    "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
    "referrer-policy": "strict-origin-when-cross-origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "cross-origin-opener-policy": "same-origin",
  };
  const analyticsScript = surface === "landing" ? " https://static.cloudflareinsights.com" : "";
  const analyticsConnect = surface === "landing" ? " https://cloudflareinsights.com" : "";
  const cspDirectives = [
    "default-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    // Cloudflare Web Analytics (only on public landing).
    "script-src 'self'" + analyticsScript,
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self' " + urls.API_URL + " " + websocket.origin + analyticsConnect,
    "form-action 'self'",
    "frame-src 'none'",
  ];
  const csp = cspDirectives.join("; ");
  return {
    async fetch(request: Request, env: Env) {
      const url = new URL(request.url);
      if (surface === "landing" && url.protocol === "https:" && url.host === "www." + site.host)
        return new Response(null, {
          status: 301,
          headers: { ...base, location: site.origin + url.pathname + url.search },
        });
      if (url.origin !== expected) {
        return new Response(request.method === "HEAD" ? null : renderLightNotFoundHtml(expected), {
          status: 404,
          headers: {
            ...base,
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": csp,
            ...(surface !== "landing" ? { "cache-control": "private, no-store" } : {}),
          },
        });
      }
      // The console sits behind a Cloudflare Access application; the API host does not, so the
      // edge-injected application token is handed to same-origin script, which forwards it to
      // the API (which verifies signature, audience and the invited identity). No CORS headers:
      // other origins cannot read it.
      if (surface === "console" && url.pathname === ACCESS_ASSERTION_PATH) {
        const assertion = request.headers.get("cf-access-jwt-assertion");
        const valid = !!assertion && assertion.length <= 8192 && JWT_SHAPE.test(assertion);
        return new Response(
          request.method === "GET" ? JSON.stringify({ assertion: valid ? assertion : null }) : null,
          {
            status: request.method === "GET" ? (valid ? 200 : 404) : 405,
            headers: {
              ...base,
              "content-type": "application/json",
              "cache-control": "private, no-store",
              "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
            },
          },
        );
      }
      if (surface === "console" && (url.pathname === "/api" || url.pathname.startsWith("/api/"))) {
        if (!env.API) {
          return new Response(
            JSON.stringify({
              error: {
                code: "API_BINDING_UNCONFIGURED",
                message: "API service binding is not configured.",
              },
            }),
            {
              status: 503,
              headers: {
                ...base,
                "content-type": "application/json; charset=utf-8",
                "cache-control": "private, no-store",
              },
            },
          );
        }
        const upstreamPath = url.pathname.slice(4) || "/";
        const upstreamUrl = new URL(upstreamPath + url.search, urls.API_URL);
        const forwardHeaders = new Headers(request.headers);
        forwardHeaders.delete("host");
        forwardHeaders.delete("x-kumiro-bff");
        forwardHeaders.delete("x-forwarded-host");
        forwardHeaders.set("x-kumiro-bff", "1");
        forwardHeaders.set("x-forwarded-host", url.host);
        const hasBody =
          request.method !== "GET" && request.method !== "HEAD" && request.body !== null;
        const init: RequestInit & { duplex?: "half" } = {
          method: request.method,
          headers: forwardHeaders,
          redirect: "manual",
          ...(hasBody ? { body: request.body, duplex: "half" } : {}),
        };
        const upstreamRes = await env.API.fetch(new Request(upstreamUrl.toString(), init));
        if (upstreamRes.status === 101) {
          return upstreamRes;
        }
        const resHeaders = new Headers(upstreamRes.headers);
        if (!resHeaders.has("cache-control")) {
          resHeaders.set("cache-control", "private, no-store");
        }
        if (request.method === "HEAD" || upstreamRes.status === 204 || upstreamRes.status === 304) {
          await upstreamRes.body?.cancel().catch(() => {});
          return new Response(null, {
            status: upstreamRes.status,
            statusText: upstreamRes.statusText,
            headers: resHeaders,
          });
        }
        return new Response(upstreamRes.body, {
          status: upstreamRes.status,
          statusText: upstreamRes.statusText,
          headers: resHeaders,
        });
      }
      if (!["GET", "HEAD"].includes(request.method))
        return new Response(null, { status: 405, headers: { ...base, allow: "GET, HEAD" } });
      let asset = await env.ASSETS.fetch(request);
      const normalizedPath =
        url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") || "/" : "/";
      const isConsoleAppRoute = surface === "console" && /^\/app(?:\/|$)/.test(normalizedPath);
      const isStaticFile = !isConsoleAppRoute && STATIC_FILE_EXT_RE.test(normalizedPath);
      const isStaticAsset = isStaticFile || STATIC_ASSET_PREFIX_RE.test(normalizedPath);
      if (
        surface === "landing" &&
        asset.status === 404 &&
        !isStaticFile &&
        (KNOWN_LANDING_ROUTES.has(normalizedPath) ||
          LANDING_DOCS_SUBPATH.test(normalizedPath) ||
          LANDING_REPLAY_SUBPATH.test(normalizedPath) ||
          LANDING_APP_SUBPATH.test(normalizedPath))
      ) {
        await asset.body?.cancel().catch(() => {});
        asset = await env.ASSETS.fetch(new Request(new URL("/", url.origin), request));
      } else if (surface !== "landing" && asset.status === 404 && !isStaticAsset) {
        await asset.body?.cancel().catch(() => {});
        asset = await env.ASSETS.fetch(new Request(new URL("/", url.origin), request));
      }
      const headers = new Headers(asset.headers);
      for (const [k, v] of Object.entries(base)) headers.set(k, v);
      // Landing's generated _headers supplies the exact SHA-256 of its critical CSS.
      if (!headers.has("content-security-policy") || surface !== "landing")
        headers.set("content-security-policy", csp);
      let status = asset.status;
      if (surface === "landing" && /^\/(?:vi\/|ja\/)?404\/?$/.test(url.pathname)) status = 404;
      const isHtmlContent =
        headers.get("content-type")?.toLowerCase().includes("text/html") ?? false;
      const isHashedAsset = status === 200 && /^\/assets\//.test(url.pathname) && !isHtmlContent;
      if (isHashedAsset) {
        headers.set("cache-control", "public, max-age=31536000, immutable");
      } else if (surface !== "landing") {
        headers.set("cache-control", "private, no-store");
      }
      const allowConsoleOfflineHtml =
        surface === "console" && status === 200 && url.pathname === "/offline.html";
      if (
        (status === 404 && isStaticAsset) ||
        (surface !== "landing" && isStaticAsset && isHtmlContent && !allowConsoleOfflineHtml)
      ) {
        await asset.body?.cancel().catch(() => {});
        headers.set("content-type", "text/plain; charset=utf-8");
        headers.delete("content-length");
        headers.delete("etag");
        return new Response(request.method === "HEAD" ? null : "Not found", {
          status: 404,
          headers,
        });
      }
      if (status === 200 && !headers.has("content-type") && /\.m?js$/i.test(url.pathname)) {
        headers.set("content-type", "application/javascript; charset=utf-8");
      }
      if (status === 404 && !isStaticAsset && !isHtmlContent) {
        await asset.body?.cancel().catch(() => {});
        headers.set("content-type", "text/html; charset=utf-8");
        headers.set("content-security-policy", csp);
        headers.delete("content-length");
        headers.delete("etag");
        const homeHref = surface === "console" ? "/app" : "/";
        return new Response(request.method === "HEAD" ? null : renderLightNotFoundHtml(homeHref), {
          status: 404,
          headers,
        });
      }
      if (request.method === "HEAD" || status === 204 || status === 304) {
        await asset.body?.cancel().catch(() => {});
        return new Response(null, { status, headers });
      }
      return new Response(asset.body, { status, headers });
    },
  };
}
