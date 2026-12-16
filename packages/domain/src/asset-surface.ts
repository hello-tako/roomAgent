import { brandUrls, type BrandEnvironment } from "./brand";
type Surface = "landing" | "console" | "admin";
/** Same-origin console path that returns the Access application token for this request. */
export const ACCESS_ASSERTION_PATH = "/__access/assertion";
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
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
type Env = { ASSETS: { fetch(request: Request): Promise<Response> } };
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
      if (url.origin !== expected) return new Response("Not found", { status: 404, headers: base });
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
      if (!["GET", "HEAD"].includes(request.method))
        return new Response(null, { status: 405, headers: { ...base, allow: "GET, HEAD" } });
      let asset = await env.ASSETS.fetch(request);
      const normalizedPath = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : "/";
      if (
        surface === "landing" &&
        asset.status === 404 &&
        (KNOWN_LANDING_ROUTES.has(normalizedPath) || LANDING_DOCS_SUBPATH.test(normalizedPath))
      ) {
        asset = await env.ASSETS.fetch(new Request(new URL("/", url.origin), request));
      }
      const headers = new Headers(asset.headers);
      for (const [k, v] of Object.entries(base)) headers.set(k, v);
      // Landing's generated _headers supplies the exact SHA-256 of its critical CSS.
      if (!headers.has("content-security-policy") || surface !== "landing")
        headers.set("content-security-policy", csp);
      if (surface !== "landing") headers.set("cache-control", "private, no-store");
      let status = asset.status;
      if (surface === "landing" && /^\/(?:vi\/|ja\/)?404\/?$/.test(url.pathname)) status = 404;
      if (
        surface !== "landing" &&
        /\/[^/]+\.[a-z0-9]{1,8}$/i.test(url.pathname) &&
        headers.get("content-type")?.includes("text/html")
      )
        return new Response(null, { status: 404, headers });
      return new Response(request.method === "HEAD" ? null : asset.body, { status, headers });
    },
  };
}
