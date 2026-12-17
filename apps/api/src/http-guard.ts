import type { Context } from "hono";

type GuardContext = Context<{ Bindings: Env; Variables: { requestId: string } }>;

export type OriginDecision = "absent" | "match" | "reject";

const LOOPBACK_ORIGINS = new Set(["http://127.0.0.1:5173", "http://localhost:5173"]);

export function configuredOrigin(env: Env): string | null {
  const value = (env as unknown as { WEB_ORIGIN?: unknown }).WEB_ORIGIN;
  if (typeof value !== "string" || value.length > 200) {
    return null;
  }
  if (LOOPBACK_ORIGINS.has(value)) {
    return value;
  }
  if (/^https:\/\/[a-z0-9.-]+$/.test(value)) {
    return value;
  }
  return null;
}

function isPublicLandingReadPath(path: string): boolean {
  return (
    path === "/v1/status/public" ||
    path === "/v1/changelog/public" ||
    path.startsWith("/v1/public/replays/")
  );
}

export function originDecision(c: GuardContext): OriginDecision {
  const origin = c.req.header("origin");
  if (!origin) {
    return "absent";
  }
  const vars = c.env as Env & { LANDING_ORIGIN?: string; ADMIN_ORIGIN?: string };
  const path = c.req.path;
  if (path === "/billing/plans" && origin === vars.LANDING_ORIGIN && origin) return "match";
  if (isPublicLandingReadPath(path) && (c.req.method === "GET" || c.req.method === "OPTIONS")) {
    const webOrigin = configuredOrigin(c.env);
    if (
      (typeof vars.LANDING_ORIGIN === "string" &&
        vars.LANDING_ORIGIN.length > 0 &&
        origin === vars.LANDING_ORIGIN) ||
      (webOrigin !== null && origin === webOrigin)
    ) {
      return "match";
    }
    return "reject";
  }
  if (path === "/v1/enterprise/contact-sales" || path === "/v1/analytics/funnel") {
    const webOrigin = configuredOrigin(c.env);
    const isPostOrOptions = c.req.method === "POST" || c.req.method === "OPTIONS";
    if (
      (isPostOrOptions &&
        typeof vars.LANDING_ORIGIN === "string" &&
        vars.LANDING_ORIGIN.length > 0 &&
        origin === vars.LANDING_ORIGIN) ||
      (webOrigin !== null && origin === webOrigin)
    ) {
      return "match";
    }
    return "reject";
  }
  if (path.startsWith("/v1/shares/")) {
    const webOrigin = configuredOrigin(c.env);
    if (
      (typeof vars.LANDING_ORIGIN === "string" &&
        vars.LANDING_ORIGIN.length > 0 &&
        origin === vars.LANDING_ORIGIN) ||
      (webOrigin !== null && origin === webOrigin)
    ) {
      return "match";
    }
    return "reject";
  }
  const allowed =
    path === "/public/waitlist"
      ? vars.LANDING_ORIGIN
      : path === "/admin" || path.startsWith("/admin/")
        ? vars.ADMIN_ORIGIN
        : configuredOrigin(c.env);
  return allowed !== null && origin === allowed ? "match" : "reject";
}

export function securityHeaders(c: GuardContext): void {
  c.header("x-content-type-options", "nosniff");
  c.header("permissions-policy", "camera=(), microphone=(), geolocation=()");
  let httpsNonLocal = false;
  try {
    const parsed = new URL(c.req.url);
    httpsNonLocal =
      parsed.protocol === "https:" &&
      parsed.hostname !== "localhost" &&
      parsed.hostname !== "127.0.0.1" &&
      parsed.hostname !== "[::1]";
  } catch {
    // Ignore invalid request URL.
  }
  if ((c.env as Env & { ENV?: string }).ENV === "prod-kumiro" || httpsNonLocal) {
    c.header("strict-transport-security", "max-age=63072000; includeSubDomains; preload");
  }
  c.header("referrer-policy", "no-referrer");
  c.header("x-frame-options", "DENY");
  c.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
}

export function applyCors(c: GuardContext, decision: OriginDecision): Response | undefined {
  if (decision !== "match") {
    return c.body(null, 403);
  }
  const origin = c.req.header("origin") ?? "";
  const vars = c.env as Env & { LANDING_ORIGIN?: string };
  const isLandingPublicW7 =
    (c.req.path === "/v1/enterprise/contact-sales" || c.req.path === "/v1/analytics/funnel") &&
    typeof vars.LANDING_ORIGIN === "string" &&
    vars.LANDING_ORIGIN.length > 0 &&
    origin === vars.LANDING_ORIGIN;
  c.header("access-control-allow-origin", origin);
  c.header("vary", "origin");
  if (
    c.req.path !== "/public/waitlist" &&
    !isPublicLandingReadPath(c.req.path) &&
    !c.req.path.startsWith("/v1/shares/") &&
    !isLandingPublicW7
  ) {
    c.header("access-control-allow-credentials", "true");
  }
  c.header(
    "access-control-allow-headers",
    "authorization, dpop, content-type, idempotency-key, x-idempotency-key, x-employee-id, x-request-id, x-csrf-token, x-org-id, x-correlation-id, x-filename, x-task-id, x-checksum-sha256, x-artifact-size, last-event-id, x-share-password, x-marketplace-moderator-token, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, cf-access-jwt-assertion",
  );
  c.header("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  c.header(
    "access-control-expose-headers",
    "content-disposition, x-checksum-sha256, x-request-id, retry-after, x-ratelimit-limit, x-ratelimit-remaining, mcp-session-id",
  );
  c.header("access-control-max-age", "600");
  if (c.req.method === "OPTIONS") {
    return c.body(null, 204);
  }
  return undefined;
}

export function requestHostname(header: string | undefined): string {
  if (!header) {
    return "";
  }
  if (header.startsWith("[")) {
    const end = header.indexOf("]");
    return end > 1 ? header.slice(1, end) : "";
  }
  const separator = header.lastIndexOf(":");
  if (separator > 0 && /^\d+$/.test(header.slice(separator + 1))) {
    return header.slice(0, separator);
  }
  return header;
}

export type SecuritySurface = "landing" | "console" | "admin";

/** Builds a strict Content-Security-Policy string for a web surface without unsafe inline scripts/styles. */
export function buildSurfaceCsp(surface: SecuritySurface, env?: Env): string {
  const connectSources = ["'self'"];
  const scriptSources = ["'self'"];

  if (env) {
    const webOrigin = configuredOrigin(env);
    if (webOrigin) {
      connectSources.push(webOrigin);
    }
    const vars = env as Env & {
      API_ORIGIN?: unknown;
      LANDING_ORIGIN?: unknown;
      ADMIN_ORIGIN?: unknown;
    };
    if (typeof vars.API_ORIGIN === "string" && /^https:\/\/[a-z0-9.-]+$/.test(vars.API_ORIGIN)) {
      connectSources.push(vars.API_ORIGIN);
      connectSources.push(vars.API_ORIGIN.replace(/^https:/, "wss:"));
    }
  }

  if (surface === "landing") {
    scriptSources.push("https://static.cloudflareinsights.com");
    connectSources.push("https://cloudflareinsights.com");
  }

  return [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "form-action 'self'",
    `script-src ${scriptSources.join(" ")}`,
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${[...new Set(connectSources)].join(" ")}`,
  ].join("; ");
}

/** Returns strict surface-specific security headers (CSP, nosniff, referrer-policy, frame denial). */
export function strictSurfaceSecurityHeaders(
  surface: SecuritySurface,
  env?: Env,
): Record<string, string> {
  return {
    "content-security-policy": buildSurfaceCsp(surface, env),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "cross-origin-opener-policy": "same-origin",
  };
}

/** Applies strict surface security headers and HSTS (when applicable) onto a Hono response context. */
export function applyStrictSurfaceHeaders(c: GuardContext, surface: SecuritySurface): void {
  securityHeaders(c);
  const headers = strictSurfaceSecurityHeaders(surface, c.env);
  for (const [name, value] of Object.entries(headers)) {
    c.header(name, value);
  }
}
