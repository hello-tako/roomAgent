import { brandUrls, type BrandEnvironment } from "./brand";
type Surface = "landing" | "console" | "admin";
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
  };
  const csp = [
    "default-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self' " + urls.API_URL + " " + websocket.origin,
    "form-action 'self'",
    "frame-src 'none'",
  ].join("; ");
  return {
    async fetch(request: Request, env: Env) {
      const url = new URL(request.url);
      if (surface === "landing" && url.protocol === "https:" && url.host === "www." + site.host)
        return new Response(null, {
          status: 301,
          headers: { ...base, location: site.origin + url.pathname + url.search },
        });
      if (url.origin !== expected) return new Response("Not found", { status: 404, headers: base });
      if (!["GET", "HEAD"].includes(request.method))
        return new Response(null, { status: 405, headers: { ...base, allow: "GET, HEAD" } });
      const asset = await env.ASSETS.fetch(request),
        headers = new Headers(asset.headers);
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
