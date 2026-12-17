import type { Context } from "hono";
import { isUltraFlagEnabled } from "./ultra-flags";
import { isV7GatewayEnabled } from "./v7-flag";

type GuardContext = Context<{ Bindings: Env; Variables: { requestId: string } }>;

export type OriginDecision = "absent" | "match" | "reject";

const LOOPBACK_ORIGINS = new Set(["http://127.0.0.1:5173", "http://localhost:5173"]);
const API_LOOPBACK_ORIGINS = new Set(["http://127.0.0.1:8787", "http://localhost:8787"]);

const PUBLIC_DISCOVERY_PATHS = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/.well-known/agent-card.json",
  "/v1/openapi.json",
  "/v1/openapi-gpt.json",
  "/skill.md",
  "/llms.txt",
]);

const PUBLIC_PAIR_PATHS = new Set(["/v1/pair/claim", "/v1/pair/status"]);

const MCP_CIMD_CORS_PATHS = new Set([
  "/mcp",
  "/oauth/mcp/register",
  "/oauth/mcp/token",
  "/oauth/mcp/device",
  "/oauth/mcp/revoke",
]);

function isValidPublicBrowserOrigin(origin: string): boolean {
  if (typeof origin !== "string" || origin.length === 0 || origin.length > 256) {
    return false;
  }
  for (const ch of origin) {
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) {
      return false;
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin || parsed.username || parsed.password) {
    return false;
  }
  if (parsed.protocol === "https:") {
    return parsed.hostname.length > 0;
  }
  if (
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]")
  ) {
    return true;
  }
  return false;
}

function isMcpCimdOpenCorsPath(env: Env, path: string): boolean {
  return (
    MCP_CIMD_CORS_PATHS.has(path) &&
    isV7GatewayEnabled(env) &&
    isUltraFlagEnabled(env, "V11_MCP_2_CIMD_ENABLED")
  );
}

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

export function configuredApiOrigin(env: Env): string | null {
  const value = (env as unknown as { API_ORIGIN?: unknown }).API_ORIGIN;
  if (typeof value !== "string" || value.length > 200) {
    return null;
  }
  if (API_LOOPBACK_ORIGINS.has(value)) {
    return value;
  }
  if (/^https:\/\/[a-z0-9.-]+$/.test(value) && isValidPublicBrowserOrigin(value)) {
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

// Per-surface origin vars (WEB_ORIGIN, ADMIN_ORIGIN, LANDING_ORIGIN, plus API_ORIGIN for
// same-origin API requests) are the sole CORS allowlist; legacy CORS_ORIGINS is intentionally not
// consulted as a flat list so console/admin/landing isolation cannot be weakened across routes.
export function originDecision(c: GuardContext): OriginDecision {
  const origin = c.req.header("origin");
  if (!origin) {
    return "absent";
  }
  const vars = c.env as Env & { LANDING_ORIGIN?: string; ADMIN_ORIGIN?: string };
  const apiOrigin = configuredApiOrigin(c.env);
  const path = c.req.path;
  if (PUBLIC_DISCOVERY_PATHS.has(path) && (c.req.method === "GET" || c.req.method === "OPTIONS")) {
    return isValidPublicBrowserOrigin(origin) ? "match" : "reject";
  }
  if (PUBLIC_PAIR_PATHS.has(path) && (c.req.method === "POST" || c.req.method === "OPTIONS")) {
    return isValidPublicBrowserOrigin(origin) ? "match" : "reject";
  }
  if (isMcpCimdOpenCorsPath(c.env, path)) {
    return isValidPublicBrowserOrigin(origin) ? "match" : "reject";
  }
  if (path === "/billing/plans" && origin === vars.LANDING_ORIGIN && origin) return "match";
  if (
    path === "/auth/hint" &&
    (c.req.method === "GET" || c.req.method === "OPTIONS") &&
    typeof vars.LANDING_ORIGIN === "string" &&
    vars.LANDING_ORIGIN.length > 0 &&
    origin === vars.LANDING_ORIGIN
  ) {
    return "match";
  }
  if (isPublicLandingReadPath(path) && (c.req.method === "GET" || c.req.method === "OPTIONS")) {
    const webOrigin = configuredOrigin(c.env);
    if (
      (typeof vars.LANDING_ORIGIN === "string" &&
        vars.LANDING_ORIGIN.length > 0 &&
        origin === vars.LANDING_ORIGIN) ||
      (webOrigin !== null && origin === webOrigin) ||
      (apiOrigin !== null && origin === apiOrigin)
    ) {
      return "match";
    }
    return "reject";
  }
  if (
    path === "/v1/enterprise/contact-sales" ||
    path === "/v1/public/contact-sales" ||
    path === "/v1/analytics/funnel"
  ) {
    const webOrigin = configuredOrigin(c.env);
    const isPostOrOptions = c.req.method === "POST" || c.req.method === "OPTIONS";
    if (
      (isPostOrOptions &&
        typeof vars.LANDING_ORIGIN === "string" &&
        vars.LANDING_ORIGIN.length > 0 &&
        origin === vars.LANDING_ORIGIN) ||
      (webOrigin !== null && origin === webOrigin) ||
      (apiOrigin !== null && origin === apiOrigin)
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
      (webOrigin !== null && origin === webOrigin) ||
      (apiOrigin !== null && origin === apiOrigin)
    ) {
      return "match";
    }
    return "reject";
  }
  if (path === "/public/waitlist") {
    return typeof vars.LANDING_ORIGIN === "string" &&
      vars.LANDING_ORIGIN.length > 0 &&
      origin === vars.LANDING_ORIGIN
      ? "match"
      : "reject";
  }
  if (path === "/admin" || path.startsWith("/admin/")) {
    return typeof vars.ADMIN_ORIGIN === "string" &&
      vars.ADMIN_ORIGIN.length > 0 &&
      origin === vars.ADMIN_ORIGIN
      ? "match"
      : "reject";
  }
  const webOrigin = configuredOrigin(c.env);
  if (
    (webOrigin !== null && origin === webOrigin) ||
    (apiOrigin !== null && origin === apiOrigin)
  ) {
    return "match";
  }
  return "reject";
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
  const existingDisposition = c.finalized
    ? (c.res.headers.get("content-disposition") ?? "").trim().toLowerCase()
    : "";
  const existingCsp = c.finalized
    ? (c.res.headers.get("content-security-policy") ?? "").toLowerCase()
    : "";
  const hasSandboxDirective = existingCsp
    .split(";")
    .some((part) => part.trim().split(/\s+/)[0] === "sandbox");
  c.header(
    "content-security-policy",
    existingDisposition.startsWith("attachment") || hasSandboxDirective
      ? "default-src 'none'; frame-ancestors 'none'; sandbox"
      : "default-src 'none'; frame-ancestors 'none'",
  );
}

function appendVary(c: GuardContext, values: readonly string[]): void {
  const existingVary = c.finalized ? (c.res.headers.get("vary") ?? "") : "";
  const seenVary = new Set(
    existingVary
      .split(",")
      .map((v) => v.trim().toLowerCase())
      .filter((v) => v.length > 0),
  );
  for (const value of values) {
    const lower = value.toLowerCase();
    if (!seenVary.has(lower)) {
      seenVary.add(lower);
      c.header("vary", value, { append: true });
    }
  }
}

export function applyCors(c: GuardContext, decision: OriginDecision): Response | undefined {
  const varyValues =
    c.req.method === "OPTIONS"
      ? ["Origin", "Access-Control-Request-Method", "Access-Control-Request-Headers"]
      : ["Origin"];
  appendVary(c, varyValues);
  if (decision !== "match") {
    return c.body(null, 403);
  }
  const origin = c.req.header("origin") ?? "";
  const vars = c.env as Env & { LANDING_ORIGIN?: string };
  const isLandingPublicW7 =
    (c.req.path === "/v1/enterprise/contact-sales" ||
      c.req.path === "/v1/public/contact-sales" ||
      c.req.path === "/v1/analytics/funnel") &&
    typeof vars.LANDING_ORIGIN === "string" &&
    vars.LANDING_ORIGIN.length > 0 &&
    origin === vars.LANDING_ORIGIN;
  const isLandingBillingPlans =
    c.req.path === "/billing/plans" &&
    typeof vars.LANDING_ORIGIN === "string" &&
    vars.LANDING_ORIGIN.length > 0 &&
    origin === vars.LANDING_ORIGIN;
  c.header("access-control-allow-origin", origin);
  if (
    c.req.path !== "/public/waitlist" &&
    !isPublicLandingReadPath(c.req.path) &&
    !c.req.path.startsWith("/v1/shares/") &&
    !isLandingPublicW7 &&
    !isLandingBillingPlans &&
    !PUBLIC_DISCOVERY_PATHS.has(c.req.path) &&
    !PUBLIC_PAIR_PATHS.has(c.req.path) &&
    !isMcpCimdOpenCorsPath(c.env, c.req.path)
  ) {
    c.header("access-control-allow-credentials", "true");
  }
  c.header(
    "access-control-allow-headers",
    "authorization, dpop, content-type, idempotency-key, x-idempotency-key, x-employee-id, x-request-id, x-csrf-token, x-kumiro-raw-media, x-org-id, x-correlation-id, x-filename, x-task-id, x-checksum-sha256, x-artifact-size, last-event-id, x-share-password, x-marketplace-moderator-token, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, cf-access-jwt-assertion, x-mcp-subscription-id, x-d1-bookmark",
  );
  c.header("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  c.header(
    "access-control-expose-headers",
    "content-disposition, x-checksum-sha256, x-request-id, retry-after, x-ratelimit-limit, x-ratelimit-remaining, mcp-session-id, www-authenticate, x-d1-bookmark",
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
    const apiOrigin = configuredApiOrigin(env);
    if (apiOrigin) {
      connectSources.push(apiOrigin);
      connectSources.push(apiOrigin.replace(/^http(s?):/, "ws$1:"));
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
