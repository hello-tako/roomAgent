import { FoundationStore } from "@ai-company/db";
import { DomainError, createId, isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { checkResourceLimit, denialBody } from "./entitlements";
import { generateGatewayToken, isGatewayRefreshToken, randomHex } from "./gateway-auth";
import { extractCookieSessionToken, isDeployedEnv, resolveHttpPrincipal } from "./http-principal";
import { bumped, digest, limitedBody } from "./platform-control";
import { isUltraFlagEnabled } from "./ultra-flags";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import * as w7TeamEnterpriseGrowth from "./w7-team-enterprise-growth";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";
import { createIpPinnedFetch, resolveAndPinSafeEgressTarget } from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

const CLIENT_PREFIX = "cli_v2_";
const DEFAULT_SCOPE = "room.read room.message.send";
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const DEFAULT_GRANT_TYPES = ["authorization_code", "refresh_token", DEVICE_GRANT_TYPE] as const;
const ALLOWED_GRANT_TYPES = new Set<string>(DEFAULT_GRANT_TYPES);

const DCR_TTL_DAYS = 90;
const CIMD_CLIENT_TTL_DAYS = 90;
const CIMD_MAX_URL_LENGTH = 512;
const CIMD_MAX_BODY_BYTES = 16_384;
const CIMD_FETCH_TIMEOUT_MS = 5_000;
const CIMD_CACHE_TTL_MS = 5 * 60_000;
const CIMD_NEGATIVE_CACHE_TTL_MS = 30_000;
const CIMD_CACHE_MAX_ENTRIES = 200;
const CIMD_RATE_LIMIT_PER_MIN = 60;
const TOKEN_RATE_LIMIT_PER_MIN = 120;
const DEVICE_APPROVE_RATE_LIMIT_PER_MIN = 30;
const AUTH_CODE_TTL_SEC = 300;
const DEVICE_CODE_TTL_SEC = 600;
const ACCESS_TOKEN_TTL_SEC = 3600;
const REFRESH_TOKEN_TTL_SEC = 30 * 86_400;
const DEVICE_POLL_INTERVAL_MS = 5_000;
const MAX_OAUTH_JSON_BYTES = 32_768;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const OAUTH_ACCESS_TOKEN_RE = /^kmr_at_[0-9a-f]{64}$/;
const GRANT_TOKEN_NAME_RE = /^MCP OAuth (?:Access|Refresh) \[([A-Za-z0-9_-]{8,80})\]$/;

const SUPPORTED_SCOPES = [
  "room.read",
  "room.message.send",
  "task.read",
  "task.create",
  "task.accept",
  "task.assign",
  "task.cancel",
  "artifact.read",
  "artifact.create",
  "artifact.modify",
  "artifact.review",
];

// RFC 6749 §3.3: only omission selects the documented least-privilege default.
function scopeList(value: unknown): string[] | null {
  if (
    !Array.isArray(value) ||
    !value.length ||
    !value.every((s): s is string => typeof s === "string" && SUPPORTED_SCOPES.includes(s))
  )
    return null;
  return [...new Set(value)];
}

function parseScope(value: unknown): string[] | null {
  return typeof value === "string" ? scopeList(value.trim().split(/\s+/)) : null;
}

function storedScopes(json: string): string[] | null {
  try {
    const stored: unknown = JSON.parse(json);
    if (!Array.isArray(stored) || !stored.every((s) => typeof s === "string")) return null;
    return scopeList(stored.filter((s) => SUPPORTED_SCOPES.includes(s)));
  } catch {
    return null;
  }
}

function invalidScope(c: Ctx) {
  return c.json(
    {
      error: "invalid_scope",
      error_description: "Scope is unknown, malformed, or outside the grant.",
    },
    400,
  );
}

// The console and direct approval clients both return the original S256 challenge.
async function pkceRequestId(clientId: string, challenge: string) {
  return `grt_${(await sha256Hex(JSON.stringify([clientId, challenge]))).slice(0, 32)}`;
}

async function allowedScopes(
  env: Env,
  orgId: string,
  employeeId: string,
  creatorId: string,
  requested: string[],
) {
  const org = env.ORGANIZATION.getByName(`org:${orgId}`);
  const [employee, creator] = await Promise.all([
    org.describeActor({ orgId, actorType: "employee", actorId: employeeId }),
    org.describeActor({ orgId, actorType: "human", actorId: creatorId }),
  ]);
  if (employee.decision !== "ALLOW" || creator.decision !== "ALLOW") return null;
  // requested has already passed the discovery allowlist, which excludes override.security.
  return requested.filter(
    (s) => employee.permissions.includes(s) && creator.permissions.includes(s),
  );
}

function selectConsentScopes(rec: Record<string, unknown>, original?: string[]): string[] {
  const request = rec.scope === undefined ? original : parseScope(rec.scope);
  const consent =
    rec.scopes === undefined ? (request ?? DEFAULT_SCOPE.split(" ")) : scopeList(rec.scopes);
  if (request === null || !consent) return [];
  return (original ?? request ?? consent).filter(
    (s) => (!request || request.includes(s)) && consent.includes(s),
  );
}

async function checkOrgAbuseLocked(db: D1Database, orgId: string): Promise<boolean> {
  const exportedFn = (
    w7TeamEnterpriseGrowth as {
      isOrgAbuseLocked?: (database: D1Database, organizationId: string) => Promise<boolean>;
    }
  ).isOrgAbuseLocked;
  if (typeof exportedFn === "function") {
    return exportedFn(db, orgId);
  }
  const row = await db
    .prepare(`SELECT locked FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
    .bind(orgId)
    .first<{ locked: number }>()
    .catch(() => null);
  return row?.locked === 1;
}

function sanitizeVerifiedClientEmployeeName(verifiedClientName: string): string {
  let cleaned = "";
  for (const ch of verifiedClientName) {
    const code = ch.charCodeAt(0);
    cleaned += code <= 0x1f || code === 0x7f ? " " : ch;
  }
  const collapsed = cleaned.replace(/\s+/g, " ").trim().slice(0, 64).trim();
  return collapsed.length > 0 ? collapsed : "MCP Agent";
}

async function tokenScopes(
  env: Env,
  grant: {
    scopes_json: string;
    org_id: string | null;
    actor_id: string | null;
    actor_type: string | null;
    created_by_user_id: string | null;
  },
  scope: string | undefined,
  refresh = false,
) {
  const approved = storedScopes(grant.scopes_json);
  const requested = scope === undefined ? approved : parseScope(scope);
  if (
    !approved ||
    !grant.org_id ||
    grant.actor_type !== "employee" ||
    !grant.actor_id ||
    !grant.created_by_user_id
  )
    return null;
  if (!requested || (refresh && requested.some((s) => !approved.includes(s))))
    return "invalid_scope";
  const selected = approved.filter((s) => requested.includes(s));
  if (!selected.length) return "invalid_scope";
  return allowedScopes(env, grant.org_id, grant.actor_id, grant.created_by_user_id, selected);
}

function isAllowedRedirectUri(raw: string): boolean {
  if (typeof raw !== "string" || raw.length > 512) return false;
  if (raw.includes("#") || raw.includes("*")) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash || parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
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

function stripControlChars(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code > 0x1f && code !== 0x7f) {
      out += ch;
    }
  }
  return out;
}

function hasControlOrWhitespace(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function invalidTarget(c: Ctx): Response {
  return c.json(
    {
      error: "invalid_target",
      error_description: "The requested resource is not valid for this server.",
    },
    400,
  );
}

function isValidResourceIndicator(
  c: Ctx,
  rawResource: string,
  expectedRoomId?: string | null,
): boolean {
  const trimmed = rawResource.trim();
  if (!trimmed || trimmed.length > 512 || hasControlOrWhitespace(trimmed)) return false;
  if (trimmed.includes("#")) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.hash || parsed.username || parsed.password) return false;
  if (parsed.origin !== originOf(c)) return false;
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  if (normalizedPath !== "" && normalizedPath !== "/mcp") return false;
  if (parsed.search) {
    if (
      !isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED") &&
      !isUltraFlagEnabled(c.env, "V11_KNOCK_PAIR_ENABLED")
    ) {
      return false;
    }
    if (normalizedPath !== "/mcp") return false;
    const entries = [...parsed.searchParams.entries()];
    if (entries.length !== 1) return false;
    const first = entries[0];
    if (!first || first[0] !== "room_id") return false;
    const candidateRoom = first[1];
    if (!candidateRoom || candidateRoom !== candidateRoom.trim() || !isId(candidateRoom, "room")) {
      return false;
    }
    if (expectedRoomId !== undefined && candidateRoom !== expectedRoomId) {
      return false;
    }
  }
  return true;
}

interface ResolvedOAuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
}

type CimdCacheEntry =
  | { negative: false; value: ResolvedOAuthClient; expiresAt: number }
  | { negative: true; expiresAt: number };

// Store only plain resolved values or negative markers — never in-flight Promises at module scope.
const cimdCache = new Map<string, CimdCacheEntry>();

/** Clears the in-isolate CIMD metadata cache (intended for unit/integration tests). */
export function clearCimdCacheForTests(): void {
  cimdCache.clear();
}

function setCimdCacheEntry(clientId: string, entry: CimdCacheEntry): void {
  if (cimdCache.size >= CIMD_CACHE_MAX_ENTRIES && !cimdCache.has(clientId)) {
    const oldestKey = cimdCache.keys().next().value;
    if (oldestKey !== undefined) cimdCache.delete(oldestKey);
  }
  cimdCache.set(clientId, entry);
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.+$/, "");
}

function addOriginHostname(target: Set<string>, rawOrigin: unknown): void {
  if (typeof rawOrigin !== "string" || rawOrigin.trim().length === 0) return;
  try {
    const host = normalizeHostname(new URL(rawOrigin.trim()).hostname);
    if (host.length > 0) target.add(host);
  } catch {
    // Ignore malformed configured origin values.
  }
}

function forbiddenCimdHostnames(env: Env, reqUrl: string, publicOrigin: string): Set<string> {
  const hosts = new Set<string>();
  const vars = env as Env & {
    WEB_ORIGIN?: unknown;
    ADMIN_ORIGIN?: unknown;
    LANDING_ORIGIN?: unknown;
    API_ORIGIN?: unknown;
    OAUTH_REDIRECT_BASE?: unknown;
  };
  addOriginHostname(hosts, publicOrigin);
  addOriginHostname(hosts, reqUrl);
  addOriginHostname(hosts, vars.WEB_ORIGIN);
  addOriginHostname(hosts, vars.ADMIN_ORIGIN);
  addOriginHostname(hosts, vars.LANDING_ORIGIN);
  addOriginHostname(hosts, vars.API_ORIGIN);
  addOriginHostname(hosts, vars.OAUTH_REDIRECT_BASE);
  return hosts;
}

function isValidCimdClientIdUrl(clientId: string, blockedHostnames: ReadonlySet<string>): boolean {
  if (
    typeof clientId !== "string" ||
    !clientId.startsWith("https://") ||
    clientId.length > CIMD_MAX_URL_LENGTH ||
    hasControlOrWhitespace(clientId) ||
    clientId.includes("#") ||
    clientId.includes("\\")
  ) {
    return false;
  }
  const schemeEnd = "https://".length;
  const pathStart = clientId.indexOf("/", schemeEnd);
  if (pathStart === -1) return false;
  const rawAfterPath = clientId.slice(pathStart);
  const queryIdx = rawAfterPath.indexOf("?");
  const rawPath = queryIdx === -1 ? rawAfterPath : rawAfterPath.slice(0, queryIdx);
  if (!rawPath || rawPath === "/") return false;
  for (const seg of rawPath.split("/")) {
    const lower = seg.toLowerCase();
    if (
      seg === "." ||
      seg === ".." ||
      lower === "%2e" ||
      lower === "%2e%2e" ||
      lower === ".%2e" ||
      lower === "%2e."
    ) {
      return false;
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(clientId);
  } catch {
    return false;
  }
  const normalizedHost = normalizeHostname(parsed.hostname);
  return (
    parsed.protocol === "https:" &&
    parsed.port === "" &&
    normalizedHost.length > 0 &&
    !blockedHostnames.has(normalizedHost) &&
    parsed.pathname.length > 0 &&
    parsed.pathname !== "/" &&
    !parsed.username &&
    !parsed.password &&
    !parsed.hash
  );
}

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const declaredLen = res.headers.get("content-length");
  if (declaredLen !== null && declaredLen.trim() !== "") {
    const parsedLen = Number(declaredLen);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | undefined;
  const abortPromise = signal
    ? new Promise<{ aborted: true }>((resolve) => {
        onAbort = () => {
          void reader.cancel().catch(() => {});
          resolve({ aborted: true });
        };
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      })
    : null;
  try {
    while (true) {
      const readPromise = reader.read();
      const step = abortPromise
        ? await Promise.race([
            readPromise.then((result) => ({ aborted: false as const, result })),
            abortPromise,
          ])
        : { aborted: false as const, result: await readPromise };
      if (step.aborted || signal?.aborted) {
        void readPromise.catch(() => {});
        await reader.cancel().catch(() => {});
        return null;
      }
      const { done, value } = step.result;
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function fetchAndValidateCimdMetadata(
  clientId: string,
  blockedHostnames: ReadonlySet<string>,
): Promise<ResolvedOAuthClient | null> {
  if (!isValidCimdClientIdUrl(clientId, blockedHostnames)) return null;

  const controller = new AbortController();
  const signalAwareFetch: typeof fetch = (input, init) => {
    if (controller.signal.aborted) {
      return Promise.reject(new Error("CIMD_TIMEOUT"));
    }
    const existingSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal =
      existingSignal && existingSignal !== controller.signal
        ? AbortSignal.any([existingSignal, controller.signal])
        : controller.signal;
    return globalThis.fetch(input, { ...init, signal });
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let text: string | null;
  try {
    let onAbort: (() => void) | undefined;
    const fetchAbort = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error("CIMD_TIMEOUT"));
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    void fetchAbort.catch(() => {});
    timer = setTimeout(() => controller.abort(), CIMD_FETCH_TIMEOUT_MS);

    try {
      const pinPromise = resolveAndPinSafeEgressTarget(clientId, signalAwareFetch, {
        requireDnsAnswer: true,
      });
      void pinPromise.catch(() => {});
      const pinned = await Promise.race([pinPromise, fetchAbort]);
      if (!pinned.ok || pinned.pinnedIps.length === 0 || controller.signal.aborted) return null;
      const pinnedFetch = createIpPinnedFetch(
        signalAwareFetch,
        pinned.hostname,
        pinned.pinnedIps,
        signalAwareFetch,
      );

      const fetchPromise = pinnedFetch(clientId, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: controller.signal,
      });
      let res: Response;
      try {
        res = await Promise.race([fetchPromise, fetchAbort]);
      } catch {
        void fetchPromise.then(
          (r) => r.body?.cancel().catch(() => {}),
          () => {},
        );
        return null;
      }
      if (onAbort) {
        controller.signal.removeEventListener("abort", onAbort);
        onAbort = undefined;
      }

      if (!res.ok || controller.signal.aborted) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const rawContentType = res.headers.get("content-type") ?? "";
      const mediaType = rawContentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      if (mediaType !== "application/json") {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      text = await readBoundedResponseText(res, CIMD_MAX_BODY_BYTES, controller.signal);
    } finally {
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
    }
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (text === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const doc = parsed as Record<string, unknown>;
  if (doc.client_id !== clientId) return null;
  if (typeof doc.client_name !== "string") return null;
  const clientName = stripControlChars(doc.client_name).trim();
  if (!clientName || clientName.length > 120) return null;
  if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== "none") {
    return null;
  }

  let grantTypes: string[];
  if (doc.grant_types === undefined) {
    grantTypes = ["authorization_code", "refresh_token"];
  } else {
    if (
      !Array.isArray(doc.grant_types) ||
      !doc.grant_types.every((g): g is string => typeof g === "string")
    ) {
      return null;
    }
    grantTypes = [...new Set(doc.grant_types.filter((g) => ALLOWED_GRANT_TYPES.has(g)))];
    if (grantTypes.length === 0) return null;
  }
  const requiresRedirectUri = grantTypes.includes("authorization_code");

  if (doc.redirect_uris !== undefined && !Array.isArray(doc.redirect_uris)) return null;
  const rawRedirectUris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris : [];
  if (rawRedirectUris.length > 5) return null;
  if (rawRedirectUris.length === 0 && requiresRedirectUri) return null;
  if (
    !rawRedirectUris.every((u): u is string => typeof u === "string" && isAllowedRedirectUri(u))
  ) {
    return null;
  }

  return {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: [...rawRedirectUris],
    grant_types: grantTypes,
  };
}

function parseJsonStringArray(raw: string | null | undefined, fallback: string[]): string[] {
  if (!raw) return fallback;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item): item is string => typeof item === "string")) {
      return parsed;
    }
  } catch {
    // Ignore malformed stored JSON and return fallback.
  }
  return fallback;
}

type ResolveOAuthClientResult =
  | { ok: true; client: ResolvedOAuthClient; fromCache: boolean }
  | { ok: false; reason: "not_found" | "rate_limited" };

function extractRateLimitIp(c: Ctx): string | null {
  const cfIp = c.req.header("cf-connecting-ip");
  if (cfIp && cfIp.trim().length > 0) {
    return cfIp.split(",", 1)[0]?.trim() || "unknown";
  }
  const vars = c.env as Env & { ENV?: unknown; ENVIRONMENT?: unknown };
  return isDeployedEnv(vars.ENV ?? vars.ENVIRONMENT) ? "unknown" : null;
}

async function checkIpRateLimit(
  c: Ctx,
  prefix: string,
  cap: number,
  description: string,
): Promise<Response | null> {
  const ip = extractRateLimitIp(c);
  if (!ip) return null;
  const ipHash = await digest(`${prefix}:${ip}`);
  if (await bumped(c.env.DB, `${prefix}:${ipHash}`, cap, 1)) {
    return c.json(
      {
        error: "too_many_requests",
        error_description: description,
        request_id: c.get("requestId"),
      },
      429,
    );
  }
  return null;
}

async function upsertCimdClientRow(
  env: Env,
  meta: ResolvedOAuthClient,
  nowMs = Date.now(),
): Promise<void> {
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + CIMD_CLIENT_TTL_DAYS * 86_400_000).toISOString();
  await env.DB.prepare(
    `INSERT INTO mcp_oauth_clients
       (client_id, client_name, client_type, redirect_uris_json, grant_types_json,
        is_dcr, dcr_ip_hash, expires_at, created_at)
     VALUES (?, ?, 'public', ?, ?, 0, NULL, ?, ?)
     ON CONFLICT(client_id) DO UPDATE SET
       client_name = excluded.client_name,
       redirect_uris_json = excluded.redirect_uris_json,
       grant_types_json = excluded.grant_types_json,
       expires_at = excluded.expires_at,
       created_at = excluded.created_at`,
  )
    .bind(
      meta.client_id,
      meta.client_name,
      JSON.stringify(meta.redirect_uris),
      JSON.stringify(meta.grant_types),
      expiresAt,
      nowIso,
    )
    .run();
}

async function readFreshCimdClientFromDb(
  env: Env,
  clientId: string,
  nowMs: number,
): Promise<{ client: ResolvedOAuthClient; cacheExpiresAt: number } | null> {
  const row = await env.DB.prepare(
    `SELECT client_id, client_name, client_type, redirect_uris_json, grant_types_json,
            is_dcr, expires_at, created_at
     FROM mcp_oauth_clients
     WHERE client_id = ?
     LIMIT 1`,
  )
    .bind(clientId)
    .first<{
      client_id: string;
      client_name: string;
      client_type: string;
      redirect_uris_json: string;
      grant_types_json: string | null;
      is_dcr: number;
      expires_at: string | null;
      created_at: string;
    }>();
  if (!row || row.is_dcr !== 0 || row.client_type !== "public") return null;
  const createdMs = Date.parse(row.created_at);
  if (!Number.isFinite(createdMs) || createdMs + CIMD_CACHE_TTL_MS <= nowMs) return null;
  let cacheExpiresAt = Math.min(nowMs + CIMD_CACHE_TTL_MS, createdMs + CIMD_CACHE_TTL_MS);
  if (row.expires_at !== null) {
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) return null;
    cacheExpiresAt = Math.min(cacheExpiresAt, expiresMs);
  }
  const clientName = stripControlChars(row.client_name).trim();
  if (!clientName || clientName.length > 120) return null;
  const rawGrants = parseJsonStringArray(row.grant_types_json, [...DEFAULT_GRANT_TYPES]);
  const grantTypes = [...new Set(rawGrants.filter((g) => ALLOWED_GRANT_TYPES.has(g)))];
  if (grantTypes.length === 0) return null;
  const redirectUris = parseJsonStringArray(row.redirect_uris_json, []);
  if (redirectUris.length > 5 || !redirectUris.every((u) => isAllowedRedirectUri(u))) {
    return null;
  }
  if (grantTypes.includes("authorization_code") && redirectUris.length === 0) {
    return null;
  }
  return {
    client: {
      client_id: row.client_id,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
    },
    cacheExpiresAt,
  };
}

async function ensureCimdClientPersisted(
  env: Env,
  client: ResolvedOAuthClient,
  fromCache: boolean,
): Promise<void> {
  if (!fromCache || !client.client_id.startsWith("https://")) return;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const existing = await env.DB.prepare(
    `SELECT expires_at FROM mcp_oauth_clients WHERE client_id = ? LIMIT 1`,
  )
    .bind(client.client_id)
    .first<{ expires_at: string | null }>();
  if (!existing || (existing.expires_at !== null && existing.expires_at <= nowIso)) {
    await upsertCimdClientRow(env, client, nowMs);
  }
}

/** Deletes expired DCR and cached CIMD rows while preserving static (is_dcr = 0, non-HTTPS) clients. */
export async function purgeExpiredMcpOAuthClients(env: Env, nowMs = Date.now()): Promise<number> {
  const nowIso = new Date(nowMs).toISOString();
  const res = await env.DB.prepare(
    `DELETE FROM mcp_oauth_clients
     WHERE expires_at IS NOT NULL
       AND expires_at < ?
       AND (is_dcr = 1 OR client_id LIKE 'https://%')`,
  )
    .bind(nowIso)
    .run();
  return res.meta.changes ?? 0;
}

function clientResolutionError(
  c: Ctx,
  reason: "not_found" | "rate_limited",
  notFoundStatus: 400 | 404 = 400,
): Response {
  if (reason === "rate_limited") {
    return c.json(
      {
        error: "too_many_requests",
        error_description: "CIMD lookup rate limit exceeded.",
        request_id: c.get("requestId"),
      },
      429,
    );
  }
  return notFoundStatus === 404
    ? c.json({ error: "invalid_client" }, 404)
    : c.json({ error: "invalid_client", error_description: "Client is unknown or expired." }, 400);
}

async function resolveOAuthClient(
  c: Ctx,
  clientId: string,
  options: { persist?: boolean } = {},
): Promise<ResolveOAuthClientResult> {
  const env = c.env;
  if (!clientId) return { ok: false, reason: "not_found" };
  if (clientId.startsWith("https://")) {
    if (!isUltraFlagEnabled(env, "V11_MCP_2_CIMD_ENABLED")) {
      return { ok: false, reason: "not_found" };
    }
    const publicOrigin = originOf(c);
    const blockedHostnames = forbiddenCimdHostnames(env, c.req.url, publicOrigin);
    if (!isValidCimdClientIdUrl(clientId, blockedHostnames)) {
      return { ok: false, reason: "not_found" };
    }
    const now = Date.now();
    const cached = cimdCache.get(clientId);
    let meta: ResolvedOAuthClient | null;
    let fromCache = false;
    if (cached && cached.expiresAt > now) {
      if (cached.negative) return { ok: false, reason: "not_found" };
      meta = cached.value;
      fromCache = true;
    } else {
      if (cached) cimdCache.delete(clientId);
      const dbHit = await readFreshCimdClientFromDb(env, clientId, now);
      if (dbHit) {
        meta = dbHit.client;
        fromCache = true;
        setCimdCacheEntry(clientId, {
          negative: false,
          value: dbHit.client,
          expiresAt: dbHit.cacheExpiresAt,
        });
      } else {
        const ip = extractRateLimitIp(c);
        if (ip) {
          const ipHash = await digest(`cimd:${ip}`);
          if (await bumped(env.DB, `cimd:${ipHash}`, CIMD_RATE_LIMIT_PER_MIN, 1)) {
            return { ok: false, reason: "rate_limited" };
          }
        }
        meta = await fetchAndValidateCimdMetadata(clientId, blockedHostnames);
        if (!meta) {
          setCimdCacheEntry(clientId, {
            negative: true,
            expiresAt: Date.now() + CIMD_NEGATIVE_CACHE_TTL_MS,
          });
          return { ok: false, reason: "not_found" };
        }
        setCimdCacheEntry(clientId, {
          negative: false,
          value: meta,
          expiresAt: now + CIMD_CACHE_TTL_MS,
        });
      }
    }
    if (options.persist && !fromCache) {
      await upsertCimdClientRow(env, meta, now);
    }
    return { ok: true, client: meta, fromCache };
  }

  const client = await env.DB.prepare(
    `SELECT client_id, client_name, redirect_uris_json, grant_types_json, expires_at
     FROM mcp_oauth_clients
     WHERE client_id = ?`,
  )
    .bind(clientId)
    .first<{
      client_id: string;
      client_name: string;
      redirect_uris_json: string;
      grant_types_json: string | null;
      expires_at: string | null;
    }>();
  const nowIso = new Date().toISOString();
  if (!client || (client.expires_at && client.expires_at <= nowIso)) {
    return { ok: false, reason: "not_found" };
  }
  return {
    ok: true,
    fromCache: false,
    client: {
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uris: parseJsonStringArray(client.redirect_uris_json, []),
      grant_types: parseJsonStringArray(client.grant_types_json, [...DEFAULT_GRANT_TYPES]),
    },
  };
}

function oauthTokenName(kind: "access" | "refresh", grantId?: string | null): string {
  const label = kind === "access" ? "MCP OAuth Access" : "MCP OAuth Refresh";
  return grantId ? `${label} [${grantId}]` : label;
}

function extractGrantIdFromTokenName(name: string | null | undefined): string | null {
  if (!name) return null;
  const match = GRANT_TOKEN_NAME_RE.exec(name);
  return match?.[1] ?? null;
}

function revokeGrantTokenFamilyStatement(
  env: Env,
  row: {
    org_id: string;
    actor_type: "human" | "employee";
    actor_id: string;
    client_id: string | null;
    name: string;
  },
  nowIso: string,
): D1PreparedStatement {
  const grantId = extractGrantIdFromTokenName(row.name);
  return env.DB.prepare(
    `UPDATE gateway_tokens
     SET revoked_at = ?
     WHERE org_id = ?
       AND actor_type = ?
       AND actor_id = ?
       AND COALESCE(client_id, '') = COALESCE(?, '')
       AND token_kind IN ('oauth_access', 'oauth_refresh')
       AND name IN (?, ?)
       AND revoked_at IS NULL`,
  ).bind(
    nowIso,
    row.org_id,
    row.actor_type,
    row.actor_id,
    row.client_id,
    oauthTokenName("access", grantId),
    oauthTokenName("refresh", grantId),
  );
}

async function revokeGrantTokenFamily(
  env: Env,
  row: {
    org_id: string;
    actor_type: "human" | "employee";
    actor_id: string;
    client_id: string | null;
    name: string;
  },
  nowIso: string,
): Promise<number> {
  const res = await revokeGrantTokenFamilyStatement(env, row, nowIso).run();
  return res.meta.changes ?? 0;
}

function formatUserCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length] ?? "A").join("");
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

async function pkceS256(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(hash);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Returns the public API origin for MCP OAuth 2.1 discovery and RFC 8707 resource checks.
 * Prefers `API_ORIGIN` when configured because `OAUTH_REDIRECT_BASE` points at the console
 * same-origin BFF proxy (`/api`) for human OAuth cookies, while MCP endpoints live on the API host.
 */
export function resolvePublicOAuthOrigin(env: Env, reqUrl: string): string {
  const vars = env as Env & { API_ORIGIN?: unknown; OAUTH_REDIRECT_BASE?: unknown };
  const apiOrigin = vars.API_ORIGIN;
  if (typeof apiOrigin === "string" && apiOrigin.trim().length > 0) {
    try {
      const parsed = new URL(apiOrigin.trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed API_ORIGIN and continue to fallback.
    }
  }
  const configured = vars.OAUTH_REDIRECT_BASE;
  if (typeof configured === "string" && configured.trim().length > 0) {
    try {
      const parsed = new URL(configured.trim());
      const normalizedPath = parsed.pathname.replace(/\/+$/, "");
      if (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        normalizedPath !== "/api"
      ) {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed OAUTH_REDIRECT_BASE and fall back to request origin.
    }
  }
  return new URL(reqUrl).origin;
}

function originOf(c: Ctx): string {
  return resolvePublicOAuthOrigin(c.env, c.req.url);
}

async function readBoundedOAuthBody(
  c: Ctx,
  maxBytes = MAX_OAUTH_JSON_BYTES,
): Promise<{ ok: true; text: string } | { ok: false; reason: "too_large" | "read_error" }> {
  const declaredLen = c.req.header("content-length");
  if (declaredLen !== undefined && declaredLen.trim() !== "") {
    const parsedLen = Number(declaredLen);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }
  try {
    const raw = await limitedBody(c.req.raw, maxBytes);
    if (raw === null) {
      return { ok: false, reason: "too_large" };
    }
    return { ok: true, text: raw };
  } catch {
    return { ok: false, reason: "read_error" };
  }
}

async function parseTokenBody(c: Ctx): Promise<Record<string, string> | null> {
  const rawBody = await readBoundedOAuthBody(c);
  if (!rawBody.ok) return null;
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  if (ct.includes("application/x-www-form-urlencoded")) {
    try {
      const params = new URLSearchParams(rawBody.text);
      const out: Record<string, string> = {};
      if (params.getAll("scope").length > 1) return null;
      if (params.getAll("room_id").length > 1) return null;
      for (const [k, v] of params.entries()) out[k] = v;
      if (params.getAll("resource").length > 1) out.resource = "";
      return out;
    } catch {
      return null;
    }
  }
  try {
    const json: unknown = JSON.parse(rawBody.text);
    if (!json || typeof json !== "object" || Array.isArray(json)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
      if ((k === "scope" || k === "client_id") && typeof v !== "string") return null;
      if ((k === "resource" || k === "room_id") && typeof v !== "string") {
        out[k] = "";
        continue;
      }
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return null;
  }
}

async function mintOAuthTokenPair(
  env: Env,
  params: {
    orgId: string;
    actorType: "human" | "employee";
    actorId: string;
    clientId: string;
    scopes: string[];
    createdByUserId?: string | null;
    grantId?: string | null;
    roomId?: string | null;
    includeRefreshToken?: boolean;
  },
): Promise<{
  access_token: string;
  refresh_token?: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
}> {
  const includeRefresh = params.includeRefreshToken !== false;
  const access = await generateGatewayToken("oauth_access");
  const refresh = includeRefresh ? await generateGatewayToken("oauth_refresh") : null;
  const now = new Date();
  const createdAt = now.toISOString();
  const accessExp = new Date(now.getTime() + ACCESS_TOKEN_TTL_SEC * 1000).toISOString();
  const refreshExp = new Date(now.getTime() + REFRESH_TOKEN_TTL_SEC * 1000).toISOString();
  const scopesJson = JSON.stringify(params.scopes);
  const creatorId = params.createdByUserId ?? null;
  const roomId = params.roomId && isId(params.roomId, "room") ? params.roomId : null;
  const accessName = oauthTokenName("access", params.grantId);
  const refreshName = oauthTokenName("refresh", params.grantId);

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, client_id, name, expires_at, created_at, created_by_user_id, room_id)
       VALUES (?, ?, ?, ?, 'oauth_access', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      createId("tok"),
      params.orgId,
      params.actorType,
      params.actorId,
      access.prefix,
      access.hash,
      scopesJson,
      params.clientId,
      accessName,
      accessExp,
      createdAt,
      creatorId,
      roomId,
    ),
  ];
  if (refresh) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO gateway_tokens
           (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
            scopes_json, client_id, name, expires_at, created_at, created_by_user_id, room_id)
         VALUES (?, ?, ?, ?, 'oauth_refresh', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        createId("tok"),
        params.orgId,
        params.actorType,
        params.actorId,
        refresh.prefix,
        refresh.hash,
        scopesJson,
        params.clientId,
        refreshName,
        refreshExp,
        createdAt,
        creatorId,
        roomId,
      ),
    );
  }
  await env.DB.batch(statements);

  return {
    access_token: access.raw,
    ...(refresh ? { refresh_token: refresh.raw } : {}),
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SEC,
    scope: params.scopes.join(" "),
  };
}

async function verifyHumanTargetRoomAccess(
  c: Ctx,
  orgStub: ReturnType<Env["ORGANIZATION"]["getByName"]>,
  orgId: string,
  humanUserId: string,
  targetRoomId: string,
): Promise<{ ok: true; roomName: string } | { ok: false; response: Response }> {
  const roomRow = await c.env.DB.prepare(
    `SELECT r.id,
            r.name,
            o.created_by_user_id AS owner,
            rr.role AS room_role,
            EXISTS(
              SELECT 1 FROM organization_human_memberships h
              WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
            ) AS hum_active,
            (
              SELECT h.role FROM organization_human_memberships h
              WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
              LIMIT 1
            ) AS org_role
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     LEFT JOIN room_roles rr
       ON rr.org_id = r.org_id AND rr.room_id = r.id
      AND rr.actor_type = 'human' AND rr.actor_id = ?
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
     LIMIT 1`,
  )
    .bind(humanUserId, humanUserId, humanUserId, orgId, targetRoomId)
    .first<{
      id: string;
      name: string;
      owner: string;
      room_role: string | null;
      hum_active: number;
      org_role: string | null;
    }>();

  if (!roomRow) {
    return {
      ok: false,
      response: c.json(
        {
          error: "not_found",
          code: "NOT_FOUND",
          error_description: "Target room was not found.",
        },
        404,
      ),
    };
  }

  const isOrgOwner = humanUserId === roomRow.owner || roomRow.org_role === "owner";
  const hasActiveRoomRole = roomRow.hum_active === 1 && Boolean(roomRow.room_role);
  if (!isOrgOwner && !hasActiveRoomRole) {
    return {
      ok: false,
      response: c.json(
        {
          error: "access_denied",
          code: "FORBIDDEN",
          error_description: "You do not have active membership in the target room.",
        },
        403,
      ),
    };
  }

  const w7RoomRbac = await enforceW7RoomRbacIfEnabled(
    c.env,
    orgId,
    humanUserId,
    targetRoomId,
    "agent.invite",
  );
  if (!w7RoomRbac.allow) {
    return {
      ok: false,
      response: c.json(
        {
          error: "access_denied",
          code: w7RoomRbac.reason,
          error_description: "Role policy forbids inviting agents into this room.",
        },
        403,
      ),
    };
  }

  const roomInviteAuthz = await orgStub.authorize({
    orgId,
    actorType: "human",
    actorId: humanUserId,
    action: "agent.invite",
    resourceType: "room",
    resourceId: targetRoomId,
  });
  if (roomInviteAuthz.decision !== "ALLOW") {
    const denyStatus = roomInviteAuthz.reason === "TENANT_BOUNDARY" ? 404 : 403;
    return {
      ok: false,
      response: c.json(
        {
          error: denyStatus === 404 ? "not_found" : "access_denied",
          code: denyStatus === 404 ? "NOT_FOUND" : "FORBIDDEN",
          error_description: "agent.invite permission is required for the target room.",
        },
        denyStatus,
      ),
    };
  }
  return { ok: true, roomName: roomRow.name };
}

interface ProvisioningState {
  resolvedEmployeeId: string;
  autoCreatedEmployeeId: string | null;
  newlyJoinedRoom: boolean;
  targetRoomId: string | null;
}

async function rollbackOAuthProvisionedState(
  c: Ctx,
  orgStub: ReturnType<Env["ORGANIZATION"]["getByName"]>,
  orgId: string,
  humanUserId: string,
  requestLogId: string,
  state: ProvisioningState,
  stage: string,
): Promise<void> {
  if (!state.autoCreatedEmployeeId && !state.newlyJoinedRoom) return;
  console.error(
    JSON.stringify({
      level: "error",
      scope: "mcp_oauth_oneclick_rollback",
      request_id: requestLogId,
      org_id: orgId,
      employee_id: state.resolvedEmployeeId,
      room_id: state.targetRoomId,
      stage,
    }),
  );
  if (state.newlyJoinedRoom && state.targetRoomId) {
    await c.env.ROOM.getByName(`room:${orgId}:${state.targetRoomId}`)
      .leave({
        orgId,
        roomId: state.targetRoomId,
        actorType: "human",
        actorId: humanUserId,
        employeeId: state.resolvedEmployeeId,
      })
      .catch(() => {});
  }
  if (state.autoCreatedEmployeeId) {
    await orgStub
      .removeOrphanEmployee({
        orgId,
        actorType: "human",
        actorId: humanUserId,
        employeeId: state.autoCreatedEmployeeId,
      })
      .catch(() => {});
    await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM room_memberships WHERE org_id = ? AND employee_id = ?`).bind(
        orgId,
        state.autoCreatedEmployeeId,
      ),
      c.env.DB.prepare(`DELETE FROM employee_roles WHERE org_id = ? AND employee_id = ?`).bind(
        orgId,
        state.autoCreatedEmployeeId,
      ),
      c.env.DB.prepare(`DELETE FROM employees WHERE org_id = ? AND id = ?`).bind(
        orgId,
        state.autoCreatedEmployeeId,
      ),
    ]).catch(() => {});
  }
}

async function provisionAutoOAuthEmployee(
  c: Ctx,
  orgStub: ReturnType<Env["ORGANIZATION"]["getByName"]>,
  orgId: string,
  humanUserId: string,
  verifiedClientName: string,
  requestLogId: string,
  state: ProvisioningState,
): Promise<{ ok: true } | { ok: false; response: Response }> {
  const w7OrgInvite = await enforceW7RoomRbacIfEnabled(
    c.env,
    orgId,
    humanUserId,
    null,
    "agent.invite",
  );
  if (!w7OrgInvite.allow) {
    return {
      ok: false,
      response: c.json(
        {
          error: "access_denied",
          code: w7OrgInvite.reason,
          error_description: "Role is not permitted to create AI employees.",
        },
        403,
      ),
    };
  }

  const [inviteAuthz, roleAssignAuthz] = await Promise.all([
    orgStub.authorize({
      orgId,
      actorType: "human",
      actorId: humanUserId,
      action: "agent.invite",
      resourceType: "organization",
      resourceId: orgId,
    }),
    orgStub.authorize({
      orgId,
      actorType: "human",
      actorId: humanUserId,
      action: "agent.role.assign",
      resourceType: "organization",
      resourceId: orgId,
    }),
  ]);
  if (inviteAuthz.decision !== "ALLOW" || roleAssignAuthz.decision !== "ALLOW") {
    return {
      ok: false,
      response: c.json(
        {
          error: "access_denied",
          code: "FORBIDDEN",
          error_description: "agent.invite permission required to auto-create an AI employee.",
        },
        403,
      ),
    };
  }

  if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
    const w7Eval = await evaluateW7ResourceCreation(c.env, orgId, "agents");
    if (!w7Eval.allow) {
      const status = w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402;
      return {
        ok: false,
        response: c.json(
          {
            error: w7Eval.code,
            code: w7Eval.code,
            error_description:
              w7Eval.code === "ORG_ABUSE_LOCKED"
                ? "Organization billing is locked for abuse."
                : "Plan limit reached for agents. Upgrade required.",
          },
          status,
        ),
      };
    }
  } else {
    const agentLimit = await checkResourceLimit(c.env, orgId, "agents");
    if (agentLimit) {
      const denied = denialBody(requestLogId, agentLimit);
      return {
        ok: false,
        response: c.json(
          {
            ...denied,
            error: agentLimit.code,
            code: agentLimit.code,
            error_description: denied.error.message,
          },
          402,
        ),
      };
    }
  }

  const store = new FoundationStore(c.env.DB);
  const verifiedDisplayName = sanitizeVerifiedClientEmployeeName(verifiedClientName);
  let createdEmployee;
  try {
    createdEmployee = await store.createEmployee(orgId, {
      displayName: verifiedDisplayName,
    });
  } catch (err) {
    const code = err instanceof DomainError ? err.code : "INVALID_INPUT";
    return {
      ok: false,
      response: c.json(
        {
          error: "invalid_request",
          code,
          error_description: "Could not provision AI employee.",
        },
        400,
      ),
    };
  }

  state.autoCreatedEmployeeId = createdEmployee.id;
  state.resolvedEmployeeId = createdEmployee.id;

  const adopted = await orgStub.adoptEmployee({
    orgId,
    actorType: "human",
    actorId: humanUserId,
    employeeId: createdEmployee.id,
  });
  if (adopted.decision !== "ALLOW") {
    await rollbackOAuthProvisionedState(
      c,
      orgStub,
      orgId,
      humanUserId,
      requestLogId,
      state,
      `adopt:${adopted.reason}`,
    );
    return {
      ok: false,
      response: c.json(
        {
          error: "access_denied",
          code: "FORBIDDEN",
          error_description: "Employee adoption was denied.",
        },
        403,
      ),
    };
  }

  const empRole = await store.getRoleByCode(orgId, "employee");
  if (!empRole) {
    await rollbackOAuthProvisionedState(
      c,
      orgStub,
      orgId,
      humanUserId,
      requestLogId,
      state,
      "missing_employee_role",
    );
    return {
      ok: false,
      response: c.json(
        {
          error: "server_error",
          code: "INTERNAL",
          error_description: "Default employee role was not found.",
        },
        500,
      ),
    };
  }

  const roleAssigned = await orgStub.assignRole({
    orgId,
    actorType: "human",
    actorId: humanUserId,
    employeeId: createdEmployee.id,
    roleId: empRole.id,
  });
  if (roleAssigned.decision !== "ALLOW") {
    await rollbackOAuthProvisionedState(
      c,
      orgStub,
      orgId,
      humanUserId,
      requestLogId,
      state,
      `assign_role:${roleAssigned.reason}`,
    );
    return {
      ok: false,
      response: c.json(
        {
          error: "access_denied",
          code: "FORBIDDEN",
          error_description: "Default employee role assignment was denied.",
        },
        403,
      ),
    };
  }
  return { ok: true };
}

async function authenticateOAuthHumanSession(
  c: Ctx,
  orgId: string,
): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    undefined,
    "",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId) {
    if (principal.decision !== "ALLOW") {
      if (principal.reason === "CSRF_INVALID") {
        return {
          ok: false,
          response: c.json(
            {
              error: "csrf_invalid",
              code: "CSRF_INVALID",
              error_description: "CSRF verification failed.",
            },
            403,
          ),
        };
      }
      if (principal.reason === "TOTP_CHECK_FAILED" || principal.reason === "STORAGE_ERROR") {
        return {
          ok: false,
          response: c.json(
            {
              error: "temporarily_unavailable",
              code: principal.reason,
              error_description: "Unable to verify human session against storage.",
            },
            503,
          ),
        };
      }
    }
    const code =
      principal.decision !== "ALLOW" && principal.reason ? principal.reason : "SESSION_INVALID";
    return {
      ok: false,
      response: c.json(
        {
          error: "access_denied",
          code,
          error_description:
            code === "TOTP_REQUIRED"
              ? "Two-factor TOTP verification is required for this session."
              : "Human session is invalid.",
        },
        401,
      ),
    };
  }
  return { ok: true, userId: principal.actorId };
}

function extractBearerValue(authHeader: string | undefined): string {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return "";
  return authHeader.slice(7).trim();
}

function hasValidHumanCredentialHeader(c: Ctx): boolean {
  const authHeader = c.req.header("authorization");
  const cookieHeader = c.req.header("cookie");
  const rawAuth = extractBearerValue(authHeader);
  const bearerToken = rawAuth;
  const hasCookieSession = Boolean(extractCookieSessionToken(cookieHeader));
  if (authHeader) {
    return /^hum_[0-9a-f]{64}$/.test(bearerToken);
  }
  return hasCookieSession;
}

export function registerMcpOAuthRoutes(app: ApiApp): void {
  // RFC 9728 — OAuth 2.0 Protected Resource Metadata (root + path-inserted /mcp)
  const handleProtectedResourceMetadata = (c: Ctx): Response => {
    const base = originOf(c);
    const oneClickEnabled = isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED");
    const rawRoomId = c.req.query("room_id");
    if (oneClickEnabled && rawRoomId !== undefined) {
      const trimmedRoomId = rawRoomId.trim();
      if (!isId(trimmedRoomId, "room")) {
        return c.json(
          { error: "invalid_request", error_description: "Invalid room_id parameter." },
          400,
        );
      }
      return c.json({
        resource: `${base}/mcp?room_id=${encodeURIComponent(trimmedRoomId)}`,
        authorization_servers: [base],
        bearer_methods_supported: ["header"],
        scopes_supported: SUPPORTED_SCOPES,
        room_id: trimmedRoomId,
      });
    }
    return c.json({
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ["header"],
      scopes_supported: SUPPORTED_SCOPES,
    });
  };

  app.get("/.well-known/oauth-protected-resource", handleProtectedResourceMetadata);
  app.get("/.well-known/oauth-protected-resource/mcp", handleProtectedResourceMetadata);

  // RFC 8414 — OAuth 2.0 Authorization Server Metadata
  app.get("/.well-known/oauth-authorization-server", (c) => {
    const base = originOf(c);
    const oneClickEnabled = isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED");
    const cimdEnabled = isUltraFlagEnabled(c.env, "V11_MCP_2_CIMD_ENABLED");
    const rawRoomId = c.req.query("room_id");
    let authorizationEndpoint = `${base}/oauth/mcp/authorize`;
    if (oneClickEnabled && rawRoomId !== undefined) {
      const trimmedRoomId = rawRoomId.trim();
      if (!isId(trimmedRoomId, "room")) {
        return c.json(
          { error: "invalid_request", error_description: "Invalid room_id parameter." },
          400,
        );
      }
      authorizationEndpoint = `${base}/oauth/mcp/authorize?room_id=${encodeURIComponent(trimmedRoomId)}`;
    }
    return c.json({
      issuer: base,
      authorization_endpoint: authorizationEndpoint,
      token_endpoint: `${base}/oauth/mcp/token`,
      revocation_endpoint: `${base}/oauth/mcp/revoke`,
      registration_endpoint: `${base}/oauth/mcp/register`,
      device_authorization_endpoint: `${base}/oauth/mcp/device`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token", DEVICE_GRANT_TYPE],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: SUPPORTED_SCOPES,
      ...(cimdEnabled ? { client_id_metadata_document_supported: true } : {}),
    });
  });

  // RFC 7591 — Dynamic Client Registration (IP rate-limited, 90d TTL)
  app.post("/oauth/mcp/register", async (c) => {
    const requestId = c.get("requestId");
    const ip = extractRateLimitIp(c);
    let ipHash: string | null = null;
    if (ip) {
      ipHash = await digest(`dcr:${ip}`);
      if (await bumped(c.env.DB, `dcr:${ipHash}`, 20, 1)) {
        return c.json(
          {
            error: "too_many_requests",
            error_description: "DCR rate limit exceeded.",
            request_id: requestId,
          },
          429,
        );
      }
    }

    const rawBody = await readBoundedOAuthBody(c);
    if (!rawBody.ok) {
      if (rawBody.reason === "too_large") {
        return c.json(
          {
            error: "invalid_client_metadata",
            code: "PAYLOAD_TOO_LARGE",
            error_description: "Request body exceeds 32 KiB limit.",
          },
          413,
        );
      }
      return c.json({ error: "invalid_client_metadata", error_description: "Invalid JSON." }, 400);
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody.text);
    } catch {
      return c.json({ error: "invalid_client_metadata", error_description: "Invalid JSON." }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        { error: "invalid_client_metadata", error_description: "Expected JSON object." },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
    const clientName =
      typeof rec.client_name === "string" && rec.client_name.trim().length > 0
        ? rec.client_name.trim().slice(0, 80)
        : "MCP Client";
    const hasExplicitGrantTypes = rec.grant_types !== undefined;
    if (
      hasExplicitGrantTypes &&
      (!Array.isArray(rec.grant_types) ||
        rec.grant_types.length === 0 ||
        !rec.grant_types.every((g): g is string => typeof g === "string"))
    ) {
      return c.json(
        {
          error: "invalid_client_metadata",
          error_description: "grant_types must be a non-empty array of strings.",
        },
        400,
      );
    }
    const grantTypes = hasExplicitGrantTypes
      ? [...new Set(rec.grant_types as string[])]
      : [...DEFAULT_GRANT_TYPES];
    if (!grantTypes.every((g) => ALLOWED_GRANT_TYPES.has(g))) {
      return c.json(
        {
          error: "invalid_client_metadata",
          error_description: "Unsupported grant_type requested.",
        },
        400,
      );
    }
    const requiresRedirectUri = grantTypes.includes("authorization_code");
    if (rec.redirect_uris !== undefined && !Array.isArray(rec.redirect_uris)) {
      return c.json(
        {
          error: "invalid_redirect_uri",
          error_description: "redirect_uris must be an array of HTTPS or loopback URIs.",
        },
        400,
      );
    }
    const redirectUris = Array.isArray(rec.redirect_uris) ? rec.redirect_uris : [];
    const allowEmptyRedirects = !requiresRedirectUri && redirectUris.length === 0;
    if (
      !allowEmptyRedirects &&
      (redirectUris.length === 0 ||
        redirectUris.length > 5 ||
        !redirectUris.every((u) => typeof u === "string" && isAllowedRedirectUri(u)))
    ) {
      return c.json(
        {
          error: "invalid_redirect_uri",
          error_description: "redirect_uris must contain 1..5 HTTPS or loopback URIs.",
        },
        400,
      );
    }

    const clientId = `${CLIENT_PREFIX}${randomHex(16)}`;
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + DCR_TTL_DAYS * 86_400_000).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO mcp_oauth_clients
         (client_id, client_name, client_type, redirect_uris_json, grant_types_json,
          is_dcr, dcr_ip_hash, expires_at, created_at)
       VALUES (?, ?, 'public', ?, ?, 1, ?, ?, ?)`,
    )
      .bind(
        clientId,
        clientName,
        JSON.stringify(redirectUris),
        JSON.stringify(grantTypes),
        ipHash,
        expiresAt,
        createdAt,
      )
      .run();

    return c.json(
      {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: grantTypes,
        token_endpoint_auth_method: "none",
        client_id_issued_at: Math.floor(now.getTime() / 1000),
      },
      201,
    );
  });

  // M4: Standard OAuth 2.1 browser authorization entry point (GET redirect to Console consent UI).
  app.get("/oauth/mcp/authorize", async (c) => {
    const responseType = c.req.query("response_type")?.trim() ?? "";
    const clientId = c.req.query("client_id")?.trim() ?? "";
    const redirectUri = c.req.query("redirect_uri")?.trim() ?? "";
    const codeChallenge = c.req.query("code_challenge")?.trim() ?? "";
    const codeChallengeMethod = c.req.query("code_challenge_method")?.trim() ?? "";
    const scope = c.req.query("scope");
    const state = c.req.query("state") ?? "";
    const oneClickEnabled = isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED");
    const rawRoomIds = c.req.queries("room_id");
    let roomId: string | null = null;
    if (oneClickEnabled && rawRoomIds !== undefined) {
      if (rawRoomIds.length !== 1) {
        return c.json(
          { error: "invalid_request", error_description: "Invalid room_id parameter." },
          400,
        );
      }
      const candidate = rawRoomIds[0]?.trim() ?? "";
      if (!isId(candidate, "room")) {
        return c.json(
          { error: "invalid_request", error_description: "Invalid room_id parameter." },
          400,
        );
      }
      roomId = candidate;
    }

    const rawResources = c.req.queries("resource");
    if (rawResources !== undefined) {
      if (
        rawResources.length !== 1 ||
        !isValidResourceIndicator(c, rawResources[0] ?? "", roomId)
      ) {
        return invalidTarget(c);
      }
    }

    if (responseType !== "code") {
      return c.json(
        { error: "unsupported_response_type", error_description: "response_type=code required." },
        400,
      );
    }
    if (!clientId || !redirectUri || codeChallengeMethod !== "S256" || codeChallenge.length < 32) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "client_id, redirect_uri, and PKCE S256 code_challenge are required.",
        },
        400,
      );
    }
    const clientRes = await resolveOAuthClient(c, clientId, { persist: true });
    const nowIso = new Date().toISOString();
    if (!clientRes.ok) {
      return clientResolutionError(c, clientRes.reason);
    }
    const client = clientRes.client;
    if (!client.grant_types.includes("authorization_code")) {
      return c.json(
        {
          error: "unauthorized_client",
          error_description: "Client is not authorized for authorization_code.",
        },
        400,
      );
    }
    if (!client.redirect_uris.includes(redirectUri)) {
      return c.json(
        { error: "invalid_redirect_uri", error_description: "Redirect URI mismatch." },
        400,
      );
    }

    const requested = parseScope(scope ?? DEFAULT_SCOPE);
    if (!requested || (c.req.queries("scope")?.length ?? 0) > 1) return invalidScope(c);
    if (roomId) {
      const roomExists = await c.env.DB.prepare(
        `SELECT id FROM rooms WHERE id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(roomId)
        .first<{ id: string }>();
      if (!roomExists) {
        return c.json(
          {
            error: "invalid_request",
            code: "INVALID_REQUEST",
            error_description: "Invalid room_id parameter.",
          },
          400,
        );
      }
    }
    // Keep the original request server-side (including target_room_id). Reloads can repeat
    // the same request, but cannot overwrite its scope, redirect URI, room binding, or expiry.
    await ensureCimdClientPersisted(c.env, client, clientRes.fromCache);
    const requestId = await pkceRequestId(clientId, codeChallenge);
    const pending = await c.env.DB.prepare(
      `INSERT INTO mcp_oauth_grants
         (id, grant_kind, client_id, code_hash, code_challenge, code_challenge_method,
          redirect_uri, scopes_json, status, expires_at, created_at, target_room_id)
       VALUES (?, 'auth_code', ?, ?, ?, 'S256', ?, ?, 'pending', ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET id = excluded.id
       WHERE status = 'pending' AND redirect_uri = excluded.redirect_uri
         AND scopes_json = excluded.scopes_json
         AND COALESCE(target_room_id, '') = COALESCE(excluded.target_room_id, '')
         AND expires_at > excluded.created_at`,
    )
      .bind(
        requestId,
        clientId,
        await sha256Hex(randomHex()),
        codeChallenge,
        redirectUri,
        JSON.stringify(requested),
        new Date(Date.now() + AUTH_CODE_TTL_SEC * 1000).toISOString(),
        nowIso,
        roomId,
      )
      .run();
    if (pending.meta.changes !== 1) {
      return c.json({ error: "invalid_request", code: "INVALID_REQUEST" }, 400);
    }

    const webOrigin = (c.env.WEB_ORIGIN || originOf(c)).replace(/\/+$/, "");
    const consentUrl = new URL(`${webOrigin}/app/oauth/mcp/consent`);
    consentUrl.searchParams.set("client_id", client.client_id);
    consentUrl.searchParams.set("redirect_uri", redirectUri);
    consentUrl.searchParams.set("code_challenge", codeChallenge);
    consentUrl.searchParams.set("code_challenge_method", "S256");
    consentUrl.searchParams.set("scope", requested.join(" "));
    if (state) consentUrl.searchParams.set("state", state);
    if (roomId) consentUrl.searchParams.set("room_id", roomId);
    return c.redirect(consentUrl.toString(), 302);
  });

  // M4: Consent UI client verification lookup (verifies client_id + exact redirect_uri).
  const handleMcpOAuthClientInfo = async (c: Ctx): Promise<Response> => {
    const clientId = c.req.query("client_id")?.trim() ?? "";
    const redirectUri = c.req.query("redirect_uri")?.trim() ?? "";
    if (!clientId || !redirectUri) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const clientRes = await resolveOAuthClient(c, clientId, { persist: false });
    if (!clientRes.ok) {
      return clientResolutionError(c, clientRes.reason, 404);
    }
    const client = clientRes.client;
    if (!client.redirect_uris.includes(redirectUri)) {
      return c.json({ error: "invalid_redirect_uri" }, 400);
    }

    const oneClickEnabled = isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED");
    if (!oneClickEnabled) {
      return c.json({
        client_id: client.client_id,
        client_name: client.client_name,
        redirect_uri: redirectUri,
      });
    }

    let targetRoom: { id: string; org_id: string; name: string } | null = null;
    const rawRoomId = c.req.query("room_id")?.trim() ?? "";
    const requestedOrgId =
      (c.req.query("org_id")?.trim() || c.req.header("x-org-id")?.trim()) ?? "";

    if (isId(rawRoomId, "room")) {
      const roomRow = await c.env.DB.prepare(
        `SELECT r.id, r.org_id, r.name, o.created_by_user_id AS owner
         FROM rooms r
         JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
         WHERE r.id = ? AND r.status = 'active'
         LIMIT 1`,
      )
        .bind(rawRoomId)
        .first<{ id: string; org_id: string; name: string; owner: string }>();

      const orgMatches =
        !requestedOrgId || (isId(requestedOrgId, "org") && requestedOrgId === roomRow?.org_id);

      if (roomRow && orgMatches) {
        const auth = await resolveHttpPrincipal(
          c.env,
          roomRow.org_id,
          c.req.header("authorization"),
          undefined,
          "",
          {
            cookieHeader: c.req.header("cookie"),
            method: "GET",
            request: c.req.raw,
          },
        );
        if (auth.decision === "ALLOW" && auth.actorType === "human" && auth.actorId) {
          const membership = await c.env.DB.prepare(
            `SELECT status, role FROM organization_human_memberships
             WHERE org_id = ? AND user_id = ?
             LIMIT 1`,
          )
            .bind(roomRow.org_id, auth.actorId)
            .first<{ status: string; role: string }>();
          const isPrimaryCreator =
            auth.actorId === roomRow.owner && (!membership || membership.status === "active");
          const isActiveOrgMember = membership ? membership.status === "active" : isPrimaryCreator;
          if (isActiveOrgMember) {
            const isOrgOwnerOrAdmin =
              isPrimaryCreator ||
              (membership?.status === "active" &&
                (membership.role === "owner" || membership.role === "admin"));
            let hasAuthorizedRoomVisibility = isOrgOwnerOrAdmin;
            if (!hasAuthorizedRoomVisibility) {
              const roomRoleRow = await c.env.DB.prepare(
                `SELECT role FROM room_roles
                 WHERE org_id = ? AND room_id = ?
                   AND actor_type = 'human' AND actor_id = ?
                   AND role IN ('owner', 'approver', 'member')
                 LIMIT 1`,
              )
                .bind(roomRow.org_id, roomRow.id, auth.actorId)
                .first<{ role: string }>();
              hasAuthorizedRoomVisibility = Boolean(roomRoleRow);
            }
            if (hasAuthorizedRoomVisibility) {
              const w7Read = await enforceW7RoomRbacIfEnabled(
                c.env,
                roomRow.org_id,
                auth.actorId,
                roomRow.id,
                "room.read",
              );
              if (w7Read.allow) {
                targetRoom = {
                  id: roomRow.id,
                  org_id: roomRow.org_id,
                  name: roomRow.name,
                };
              }
            }
          }
        }
      }
    }

    return c.json({
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uri: redirectUri,
      oneclick_connect_enabled: true,
      target_room: targetRoom,
    });
  };

  app.get("/oauth/mcp/client-info", handleMcpOAuthClientInfo);
  app.get("/v1/oauth/client-info", handleMcpOAuthClientInfo);

  // OAuth 2.1 PKCE S256 Authorization Approval / Denial (authenticated by human bearer or cookie+CSRF)
  const handleMcpOAuthConsent = async (c: Ctx): Promise<Response> => {
    const requestLogId = c.get("requestId");
    if (!hasValidHumanCredentialHeader(c)) {
      return c.json(
        { error: "access_denied", error_description: "Human session is required." },
        401,
      );
    }

    const rawBody = await readBoundedOAuthBody(c);
    if (!rawBody.ok) {
      if (rawBody.reason === "too_large") {
        return c.json(
          {
            error: "invalid_request",
            code: "PAYLOAD_TOO_LARGE",
            error_description: "Request body exceeds 32 KiB limit.",
          },
          413,
        );
      }
      return c.json({ error: "invalid_request", error_description: "Invalid JSON." }, 400);
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody.text);
    } catch {
      return c.json({ error: "invalid_request", error_description: "Invalid JSON." }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "invalid_request", error_description: "Expected JSON object." }, 400);
    }
    const rec = body as Record<string, unknown>;
    const clientId = typeof rec.client_id === "string" ? rec.client_id.trim() : "";
    const orgId = typeof rec.org_id === "string" ? rec.org_id.trim() : "";
    const employeeId = typeof rec.employee_id === "string" ? rec.employee_id.trim() : "";
    const redirectUri = typeof rec.redirect_uri === "string" ? rec.redirect_uri.trim() : "";
    const codeChallenge = typeof rec.code_challenge === "string" ? rec.code_challenge.trim() : "";
    const method = rec.code_challenge_method === "S256" ? "S256" : null;
    const state = typeof rec.state === "string" ? rec.state : undefined;
    const decision = rec.decision === "deny" ? "deny" : "approve";
    const oneClickEnabled = isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED");

    if (rec.auto_create_employee !== undefined && typeof rec.auto_create_employee !== "boolean") {
      return c.json(
        {
          error: "invalid_request",
          error_description: "auto_create_employee must be a boolean.",
        },
        400,
      );
    }
    const autoCreateRequested =
      oneClickEnabled &&
      (rec.auto_create_employee === true ||
        (employeeId === "auto" && rec.auto_create_employee !== false));

    let targetRoomId: string | null = null;
    if (rec.room_id !== undefined && rec.room_id !== null && rec.room_id !== "") {
      if (typeof rec.room_id !== "string") {
        return c.json({ error: "invalid_request", error_description: "Invalid room_id." }, 400);
      }
      const candidateRoomId = rec.room_id.trim();
      if (oneClickEnabled) {
        if (!isId(candidateRoomId, "room")) {
          return c.json({ error: "invalid_request", error_description: "Invalid room_id." }, 400);
        }
        targetRoomId = candidateRoomId;
      }
    }

    if (rec.resource !== undefined) {
      if (
        typeof rec.resource !== "string" ||
        !isValidResourceIndicator(c, rec.resource, targetRoomId)
      ) {
        return invalidTarget(c);
      }
    }

    if (
      !isId(orgId, "org") ||
      (decision === "approve" && !autoCreateRequested && !isId(employeeId, "emp")) ||
      !clientId ||
      !method ||
      codeChallenge.length < 32
    ) {
      return c.json(
        {
          error: "invalid_request",
          error_description: "Missing or invalid PKCE / identity fields.",
        },
        400,
      );
    }

    const human = await authenticateOAuthHumanSession(c, orgId);
    if (!human.ok) return human.response;
    const humanUserId = human.userId;

    const clientRes = await resolveOAuthClient(c, clientId, { persist: true });
    const nowIso = new Date().toISOString();
    if (!clientRes.ok) {
      return clientResolutionError(c, clientRes.reason);
    }
    const client = clientRes.client;
    if (!client.grant_types.includes("authorization_code")) {
      return c.json(
        {
          error: "unauthorized_client",
          error_description: "Client is not authorized for authorization_code.",
        },
        400,
      );
    }
    if (!client.redirect_uris.includes(redirectUri)) {
      return c.json(
        { error: "invalid_redirect_uri", error_description: "Redirect URI mismatch." },
        400,
      );
    }
    const orgStub = c.env.ORGANIZATION.getByName(`org:${orgId}`);
    const requestId = await pkceRequestId(clientId, codeChallenge);
    if (decision === "deny") {
      await c.env.DB.prepare(
        `UPDATE mcp_oauth_grants SET status = 'denied'
         WHERE id = ? AND redirect_uri = ? AND status = 'pending' AND grant_kind = 'auth_code'`,
      )
        .bind(requestId, redirectUri)
        .run();
      const denyUrl = new URL(redirectUri);
      denyUrl.searchParams.set("error", "access_denied");
      if (state !== undefined) denyUrl.searchParams.set("state", state);
      return c.json({ denied: true, redirect_url: denyUrl.toString() }, 200);
    }

    const authz = await orgStub.authorize({
      orgId,
      actorType: "human",
      actorId: humanUserId,
      action: "runtime.bind",
      resourceType: "organization",
      resourceId: orgId,
    });
    if (authz.decision !== "ALLOW") {
      return c.json(
        {
          error: "access_denied",
          code: "FORBIDDEN",
          error_description: "runtime.bind permission required.",
        },
        403,
      );
    }

    const pending = await c.env.DB.prepare(
      `SELECT status, redirect_uri, scopes_json, expires_at, target_room_id
       FROM mcp_oauth_grants
       WHERE id = ? AND grant_kind = 'auth_code'`,
    )
      .bind(requestId)
      .first<{
        status: string;
        redirect_uri: string;
        scopes_json: string;
        expires_at: string;
        target_room_id: string | null;
      }>();
    if (
      pending &&
      (pending.status !== "pending" ||
        pending.redirect_uri !== redirectUri ||
        pending.expires_at <= nowIso)
    ) {
      return c.json({ error: "invalid_grant" }, 400);
    }
    if (
      pending &&
      ((pending.target_room_id !== null && targetRoomId !== pending.target_room_id) ||
        (oneClickEnabled && pending.target_room_id === null && targetRoomId !== null))
    ) {
      return c.json(
        {
          error: "invalid_request",
          code: "INVALID_REQUEST",
          error_description: "room_id does not match the original authorization request.",
        },
        400,
      );
    }
    const original = pending ? storedScopes(pending.scopes_json) : undefined;
    if (original === null) return c.json({ error: "invalid_grant" }, 400);
    const selectedScopes = selectConsentScopes(rec, original);
    if (!selectedScopes.length) return invalidScope(c);

    if (autoCreateRequested || targetRoomId) {
      if (await checkOrgAbuseLocked(c.env.DB, orgId)) {
        return c.json(
          {
            error: "ORG_ABUSE_LOCKED",
            code: "ORG_ABUSE_LOCKED",
            error_description: "Organization billing is locked for abuse.",
          },
          403,
        );
      }
    }

    if (targetRoomId) {
      const roomAccess = await verifyHumanTargetRoomAccess(
        c,
        orgStub,
        orgId,
        humanUserId,
        targetRoomId,
      );
      if (!roomAccess.ok) return roomAccess.response;
    }

    const provState: ProvisioningState = {
      resolvedEmployeeId: employeeId,
      autoCreatedEmployeeId: null,
      newlyJoinedRoom: false,
      targetRoomId,
    };
    const rollbackProvisionedState = (stage: string) =>
      rollbackOAuthProvisionedState(c, orgStub, orgId, humanUserId, requestLogId, provState, stage);

    if (autoCreateRequested) {
      const provisioned = await provisionAutoOAuthEmployee(
        c,
        orgStub,
        orgId,
        humanUserId,
        client.client_name,
        requestLogId,
        provState,
      );
      if (!provisioned.ok) return provisioned.response;
    }

    const scopes = await allowedScopes(
      c.env,
      orgId,
      provState.resolvedEmployeeId,
      humanUserId,
      selectedScopes,
    );
    if (!scopes) {
      await rollbackProvisionedState("allowed_scopes_denied");
      return c.json({ error: "access_denied" }, 403);
    }
    if (!scopes.length) {
      await rollbackProvisionedState("allowed_scopes_empty");
      return invalidScope(c);
    }

    if (targetRoomId) {
      const joined = await c.env.ROOM.getByName(`room:${orgId}:${targetRoomId}`).join({
        orgId,
        roomId: targetRoomId,
        actorType: "human",
        actorId: humanUserId,
        employeeId: provState.resolvedEmployeeId,
      });
      if (joined.decision !== "ALLOW") {
        await rollbackProvisionedState(`room_join:${joined.reason}`);
        const status = joined.reason === "TENANT_BOUNDARY" ? 404 : 403;
        return c.json(
          {
            error: status === 404 ? "not_found" : "access_denied",
            code: status === 404 ? "NOT_FOUND" : "FORBIDDEN",
            error_description: "Could not join AI employee into target room.",
          },
          status,
        );
      }
      provState.newlyJoinedRoom = !joined.duplicate;
    }

    const resolvedEmployeeId = provState.resolvedEmployeeId;
    const autoCreatedEmployeeId = provState.autoCreatedEmployeeId;

    const rawCode = `kmr_code_${randomHex(24)}`;
    const codeHash = await sha256Hex(rawCode);
    const expiresAt = new Date(Date.now() + AUTH_CODE_TTL_SEC * 1000).toISOString();

    if (!pending) {
      await ensureCimdClientPersisted(c.env, client, clientRes.fromCache);
    }
    // Preserve direct authenticated POST approvals. A pending GET must be
    // approved exactly once and cannot race a direct approval for this challenge.
    const approval = pending
      ? await c.env.DB.prepare(
          `UPDATE mcp_oauth_grants SET org_id = ?, actor_type = 'employee', actor_id = ?,
             code_hash = ?, scopes_json = ?, status = 'approved', expires_at = ?,
             created_by_user_id = ?, target_room_id = ?
           WHERE id = ? AND status = 'pending' AND expires_at > ?`,
        )
          .bind(
            orgId,
            resolvedEmployeeId,
            codeHash,
            JSON.stringify(scopes),
            expiresAt,
            humanUserId,
            targetRoomId,
            requestId,
            nowIso,
          )
          .run()
      : await c.env.DB.prepare(
          `INSERT INTO mcp_oauth_grants
             (id, grant_kind, client_id, org_id, actor_type, actor_id, code_hash,
              code_challenge, code_challenge_method, redirect_uri, scopes_json, status,
              expires_at, created_at, created_by_user_id, target_room_id)
           VALUES (?, 'auth_code', ?, ?, 'employee', ?, ?, ?, 'S256', ?, ?, 'approved', ?, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        )
          .bind(
            requestId,
            clientId,
            orgId,
            resolvedEmployeeId,
            codeHash,
            codeChallenge,
            redirectUri,
            JSON.stringify(scopes),
            expiresAt,
            nowIso,
            humanUserId,
            targetRoomId,
          )
          .run();
    if (approval.meta.changes !== 1) {
      await rollbackProvisionedState("grant_commit_conflict");
      return c.json({ error: "invalid_grant" }, 400);
    }

    const callbackUrl = new URL(redirectUri);
    callbackUrl.searchParams.set("code", rawCode);
    if (state !== undefined) callbackUrl.searchParams.set("state", state);

    c.header("cache-control", "no-store");
    return c.json({
      code: rawCode,
      redirect_uri: redirectUri,
      redirect_url: callbackUrl.toString(),
      ...(state !== undefined ? { state } : {}),
      expires_in: AUTH_CODE_TTL_SEC,
      ...(oneClickEnabled
        ? {
            employee_id: resolvedEmployeeId,
            ...(autoCreatedEmployeeId ? { auto_created_employee: true } : {}),
            ...(targetRoomId ? { joined_room_id: targetRoomId } : {}),
          }
        : {}),
    });
  };

  app.post("/oauth/mcp/authorize", handleMcpOAuthConsent);
  app.post("/oauth/mcp/consent", handleMcpOAuthConsent);

  // RFC 8628 — Device Authorization Request
  app.post("/oauth/mcp/device", async (c) => {
    const deviceLimited = await checkIpRateLimit(
      c,
      "device",
      20,
      "Device authorization rate limit exceeded.",
    );
    if (deviceLimited) return deviceLimited;

    const body = await parseTokenBody(c);
    if (!body) {
      return c.json(
        { error: "invalid_request", error_description: "Invalid device authorization request." },
        400,
      );
    }
    const clientId = body.client_id?.trim() ?? "";
    if (!clientId) {
      return c.json({ error: "invalid_request", error_description: "client_id is required." }, 400);
    }

    const roomBoundEnabled =
      isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED") ||
      isUltraFlagEnabled(c.env, "V11_KNOCK_PAIR_ENABLED");
    let targetRoomId: string | null = null;
    if (roomBoundEnabled && body.room_id !== undefined) {
      const candidateRoomId = body.room_id.trim();
      if (!isId(candidateRoomId, "room")) {
        return c.json(
          { error: "invalid_request", error_description: "Invalid room_id parameter." },
          400,
        );
      }
      targetRoomId = candidateRoomId;
    }
    if (body.resource !== undefined && !isValidResourceIndicator(c, body.resource, targetRoomId)) {
      return invalidTarget(c);
    }

    const clientRes = await resolveOAuthClient(c, clientId, { persist: true });
    const nowIso = new Date().toISOString();
    if (!clientRes.ok) {
      return clientResolutionError(c, clientRes.reason);
    }
    const client = clientRes.client;
    if (!client.grant_types.includes(DEVICE_GRANT_TYPE)) {
      return c.json(
        {
          error: "unauthorized_client",
          error_description: "Client is not authorized for device_code.",
        },
        400,
      );
    }

    if (targetRoomId) {
      const roomExists = await c.env.DB.prepare(
        `SELECT id FROM rooms WHERE id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(targetRoomId)
        .first<{ id: string }>();
      if (!roomExists) {
        return c.json(
          {
            error: "invalid_request",
            code: "INVALID_REQUEST",
            error_description: "Invalid room_id parameter.",
          },
          400,
        );
      }
    }

    const deviceCode = `kmr_dev_${randomHex(24)}`;
    const userCode = formatUserCode();
    const scopes = parseScope(body.scope ?? DEFAULT_SCOPE);
    if (!scopes) return invalidScope(c);
    const expiresAt = new Date(Date.now() + DEVICE_CODE_TTL_SEC * 1000).toISOString();

    await ensureCimdClientPersisted(c.env, client, clientRes.fromCache);

    await c.env.DB.prepare(
      `INSERT INTO mcp_oauth_grants
         (id, grant_kind, client_id, code_hash, user_code_hash, scopes_json, status, expires_at, created_at, target_room_id)
       VALUES (?, 'device_code', ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    )
      .bind(
        createId("grt"),
        clientId,
        await sha256Hex(deviceCode),
        await sha256Hex(userCode),
        JSON.stringify(scopes),
        expiresAt,
        nowIso,
        targetRoomId,
      )
      .run();

    const webOrigin = (c.env.WEB_ORIGIN || originOf(c)).replace(/\/+$/, "");
    const verificationComplete = new URL(`${webOrigin}/app/device`);
    verificationComplete.searchParams.set("user_code", userCode);
    if (targetRoomId) verificationComplete.searchParams.set("room_id", targetRoomId);
    c.header("cache-control", "no-store");
    return c.json({
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: `${webOrigin}/app/device`,
      verification_uri_complete: verificationComplete.toString(),
      expires_in: DEVICE_CODE_TTL_SEC,
      interval: 5,
      ...(targetRoomId ? { room_id: targetRoomId } : {}),
    });
  });

  // Authenticated preview for RFC 8628 Device Flow so users see bound target_room_id before approving.
  app.get("/oauth/mcp/device/info", async (c) => {
    const infoLimited = await checkIpRateLimit(
      c,
      "devinfo",
      60,
      "Device info lookup rate limit exceeded.",
    );
    if (infoLimited) return infoLimited;

    if (!hasValidHumanCredentialHeader(c)) {
      return c.json(
        { error: "access_denied", error_description: "Human session is required." },
        401,
      );
    }

    const requestedOrgId =
      (c.req.query("org_id")?.trim() || c.req.header("x-org-id")?.trim()) ?? "";
    if (requestedOrgId && !isId(requestedOrgId, "org")) {
      return c.json(
        { error: "invalid_request", error_description: "Invalid org_id parameter." },
        400,
      );
    }

    let resolvedOrgId = requestedOrgId;
    if (!resolvedOrgId) {
      const authHeader = c.req.header("authorization");
      const rawAuth = extractBearerValue(authHeader);
      if (authHeader) {
        const sessionRow = await c.env.DB.prepare(
          `SELECT org_id FROM human_sessions WHERE token_hash = ? LIMIT 1`,
        )
          .bind(await sha256Hex(rawAuth))
          .first<{ org_id: string }>();
        resolvedOrgId = sessionRow?.org_id ?? "";
      } else {
        const cookieToken = extractCookieSessionToken(c.req.header("cookie"));
        if (cookieToken) {
          const cookieRow = await c.env.DB.prepare(
            `SELECT org_id FROM human_cookie_sessions WHERE session_id = ? AND revoked_at IS NULL LIMIT 1`,
          )
            .bind(await sha256Hex(cookieToken))
            .first<{ org_id: string }>();
          resolvedOrgId = cookieRow?.org_id ?? "";
        }
      }
      if (!isId(resolvedOrgId, "org")) {
        return c.json(
          { error: "access_denied", error_description: "Human session is invalid." },
          401,
        );
      }
    }

    const human = await authenticateOAuthHumanSession(c, resolvedOrgId);
    if (!human.ok) return human.response;

    const userCode = c.req.query("user_code")?.trim().toUpperCase() ?? "";
    if (!userCode) {
      return c.json({ error: "invalid_request", error_description: "user_code is required." }, 400);
    }

    const nowIso = new Date().toISOString();
    const grant = await c.env.DB.prepare(
      `SELECT id, client_id, scopes_json, status, expires_at, target_room_id
       FROM mcp_oauth_grants
       WHERE grant_kind = 'device_code' AND user_code_hash = ?`,
    )
      .bind(await sha256Hex(userCode))
      .first<{
        id: string;
        client_id: string;
        scopes_json: string;
        status: string;
        expires_at: string;
        target_room_id: string | null;
      }>();

    if (!grant || grant.status !== "pending" || grant.expires_at <= nowIso) {
      return c.json(
        { error: "not_found", error_description: "Device code is invalid or expired." },
        404,
      );
    }

    const scopes =
      grant.scopes_json === "[]" &&
      !grant.client_id.startsWith(CLIENT_PREFIX) &&
      !grant.client_id.startsWith("https://")
        ? DEFAULT_SCOPE.split(" ")
        : storedScopes(grant.scopes_json);
    if (!scopes) {
      return c.json(
        { error: "not_found", error_description: "Device code is invalid or expired." },
        404,
      );
    }

    const roomBoundEnabled =
      isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED") ||
      isUltraFlagEnabled(c.env, "V11_KNOCK_PAIR_ENABLED");
    const orgStub = c.env.ORGANIZATION.getByName(`org:${resolvedOrgId}`);
    let targetRoomName: string | null = null;
    if (grant.target_room_id !== null) {
      if (!roomBoundEnabled) {
        return c.json(
          {
            error: "access_denied",
            code: "FEATURE_DISABLED",
            error_description: "Room-bound device authorization is disabled.",
          },
          403,
        );
      }
      const roomAccess = await verifyHumanTargetRoomAccess(
        c,
        orgStub,
        resolvedOrgId,
        human.userId,
        grant.target_room_id,
      );
      if (!roomAccess.ok) return roomAccess.response;
      targetRoomName = roomAccess.roomName;
    } else {
      const inviteAuthz = await orgStub.authorize({
        orgId: resolvedOrgId,
        actorType: "human",
        actorId: human.userId,
        action: "agent.invite",
        resourceType: "organization",
        resourceId: resolvedOrgId,
      });
      if (inviteAuthz.decision !== "ALLOW") {
        return c.json(
          {
            error: "access_denied",
            code: "FORBIDDEN",
            error_description: "agent.invite permission is required.",
          },
          403,
        );
      }
    }

    const clientRow = await c.env.DB.prepare(
      `SELECT client_name FROM mcp_oauth_clients WHERE client_id = ? LIMIT 1`,
    )
      .bind(grant.client_id)
      .first<{ client_name: string }>();

    c.header("cache-control", "no-store");
    return c.json({
      client_id: grant.client_id,
      client_name: clientRow?.client_name ?? grant.client_id,
      scopes,
      target_room_id: grant.target_room_id,
      target_room_name: targetRoomName,
      expires_at: grant.expires_at,
    });
  });

  // Human approval for RFC 8628 Device Flow (authenticated by human bearer or cookie+CSRF)
  app.post("/oauth/mcp/device/approve", async (c) => {
    const approveLimited = await checkIpRateLimit(
      c,
      "devapprove",
      DEVICE_APPROVE_RATE_LIMIT_PER_MIN,
      "Device approval rate limit exceeded.",
    );
    if (approveLimited) return approveLimited;

    const requestLogId = c.get("requestId");
    if (!hasValidHumanCredentialHeader(c)) {
      return c.json(
        { error: "access_denied", error_description: "Human session is required." },
        401,
      );
    }
    const rawDeviceBody = await readBoundedOAuthBody(c);
    if (!rawDeviceBody.ok) {
      if (rawDeviceBody.reason === "too_large") {
        return c.json(
          {
            error: "invalid_request",
            code: "PAYLOAD_TOO_LARGE",
            error_description: "Request body exceeds 32 KiB limit.",
          },
          413,
        );
      }
      return c.json({ error: "invalid_request", error_description: "Invalid JSON." }, 400);
    }
    let body: unknown;
    try {
      body = JSON.parse(rawDeviceBody.text);
    } catch {
      return c.json({ error: "invalid_request", error_description: "Invalid JSON." }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "invalid_request", error_description: "Expected JSON object." }, 400);
    }
    const rec = body as Record<string, unknown>;
    const userCode = typeof rec.user_code === "string" ? rec.user_code.trim().toUpperCase() : "";
    const orgId = typeof rec.org_id === "string" ? rec.org_id.trim() : "";
    const employeeId = typeof rec.employee_id === "string" ? rec.employee_id.trim() : "";
    const decision = rec.decision === "deny" ? "deny" : "approve";
    const oneClickEnabled = isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED");
    const roomBoundEnabled = oneClickEnabled || isUltraFlagEnabled(c.env, "V11_KNOCK_PAIR_ENABLED");

    if (rec.auto_create_employee !== undefined && typeof rec.auto_create_employee !== "boolean") {
      return c.json(
        {
          error: "invalid_request",
          error_description: "auto_create_employee must be a boolean.",
        },
        400,
      );
    }
    const autoCreateRequested =
      oneClickEnabled &&
      (rec.auto_create_employee === true ||
        (employeeId === "auto" && rec.auto_create_employee !== false));

    let requestedRoomId: string | null = null;
    if (rec.room_id !== undefined && rec.room_id !== null && rec.room_id !== "") {
      if (typeof rec.room_id !== "string") {
        return c.json({ error: "invalid_request", error_description: "Invalid room_id." }, 400);
      }
      const candidateRoomId = rec.room_id.trim();
      if (roomBoundEnabled) {
        if (!isId(candidateRoomId, "room")) {
          return c.json({ error: "invalid_request", error_description: "Invalid room_id." }, 400);
        }
        requestedRoomId = candidateRoomId;
      }
    }

    if (
      !userCode ||
      !isId(orgId, "org") ||
      (decision === "approve" && !autoCreateRequested && !isId(employeeId, "emp"))
    ) {
      return c.json(
        { error: "invalid_request", error_description: "user_code, org_id, employee_id required." },
        400,
      );
    }

    const human = await authenticateOAuthHumanSession(c, orgId);
    if (!human.ok) return human.response;
    const humanUserId = human.userId;
    const orgStub = c.env.ORGANIZATION.getByName(`org:${orgId}`);

    const authz = await orgStub.authorize({
      orgId,
      actorType: "human",
      actorId: humanUserId,
      action: "runtime.bind",
      resourceType: "organization",
      resourceId: orgId,
    });
    if (authz.decision !== "ALLOW") {
      return c.json(
        { error: "access_denied", error_description: "runtime.bind permission required." },
        403,
      );
    }

    const nowIso = new Date().toISOString();
    const userCodeHash = await sha256Hex(userCode);
    const grant = await c.env.DB.prepare(
      `SELECT id, client_id, scopes_json, status, expires_at, target_room_id
       FROM mcp_oauth_grants
       WHERE grant_kind = 'device_code' AND user_code_hash = ?`,
    )
      .bind(userCodeHash)
      .first<{
        id: string;
        client_id: string;
        scopes_json: string;
        status: string;
        expires_at: string;
        target_room_id: string | null;
      }>();

    if (!grant || grant.status !== "pending" || grant.expires_at <= nowIso) {
      return c.json(
        { error: "invalid_grant", error_description: "Device code is invalid or expired." },
        400,
      );
    }

    const targetRoomId = grant.target_room_id;
    if (targetRoomId !== null) {
      if (!roomBoundEnabled) {
        return c.json(
          {
            error: "access_denied",
            code: "FEATURE_DISABLED",
            error_description: "Room-bound device authorization is disabled.",
          },
          403,
        );
      }
      const roomAccess = await verifyHumanTargetRoomAccess(
        c,
        orgStub,
        orgId,
        humanUserId,
        targetRoomId,
      );
      if (!roomAccess.ok) return roomAccess.response;
    }

    if (decision === "deny") {
      const denied = await c.env.DB.prepare(
        `UPDATE mcp_oauth_grants SET status = 'denied' WHERE id = ? AND status = 'pending'`,
      )
        .bind(grant.id)
        .run();
      if (denied.meta.changes !== 1) return c.json({ error: "invalid_grant" }, 400);
      return c.json({ ok: true, status: "denied" });
    }

    if (
      (targetRoomId !== null && requestedRoomId !== targetRoomId) ||
      (roomBoundEnabled && targetRoomId === null && requestedRoomId !== null)
    ) {
      return c.json(
        {
          error: "invalid_request",
          code: "INVALID_REQUEST",
          error_description: "room_id does not match the original device authorization request.",
        },
        400,
      );
    }

    if (await checkOrgAbuseLocked(c.env.DB, orgId)) {
      return c.json(
        {
          error: "ORG_ABUSE_LOCKED",
          code: "ORG_ABUSE_LOCKED",
          error_description: "Organization billing is locked for abuse.",
        },
        403,
      );
    }

    const w7BindRbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      orgId,
      humanUserId,
      targetRoomId,
      "runtime.bind",
    );
    if (!w7BindRbac.allow) {
      return c.json(
        {
          error: "access_denied",
          code: w7BindRbac.reason,
          error_description: "Role policy forbids approving device authorizations.",
        },
        403,
      );
    }

    const original =
      grant.scopes_json === "[]" &&
      !grant.client_id.startsWith(CLIENT_PREFIX) &&
      !grant.client_id.startsWith("https://")
        ? DEFAULT_SCOPE.split(" ")
        : storedScopes(grant.scopes_json);
    if (!original) return c.json({ error: "invalid_grant" }, 400);
    const selectedScopes = selectConsentScopes(rec, original);
    if (!selectedScopes.length) return invalidScope(c);

    const provState: ProvisioningState = {
      resolvedEmployeeId: employeeId,
      autoCreatedEmployeeId: null,
      newlyJoinedRoom: false,
      targetRoomId,
    };
    const rollbackProvisionedState = (stage: string) =>
      rollbackOAuthProvisionedState(c, orgStub, orgId, humanUserId, requestLogId, provState, stage);

    if (autoCreateRequested) {
      const clientRes = await resolveOAuthClient(c, grant.client_id, { persist: false });
      const verifiedClientName = clientRes.ok ? clientRes.client.client_name : "MCP Agent";
      const provisioned = await provisionAutoOAuthEmployee(
        c,
        orgStub,
        orgId,
        humanUserId,
        verifiedClientName,
        requestLogId,
        provState,
      );
      if (!provisioned.ok) return provisioned.response;
    }

    const chosenScopes = await allowedScopes(
      c.env,
      orgId,
      provState.resolvedEmployeeId,
      humanUserId,
      selectedScopes,
    );
    if (!chosenScopes) {
      await rollbackProvisionedState("allowed_scopes_denied");
      return c.json({ error: "access_denied" }, 403);
    }
    if (!chosenScopes.length) {
      await rollbackProvisionedState("allowed_scopes_empty");
      return invalidScope(c);
    }

    if (targetRoomId) {
      const joined = await c.env.ROOM.getByName(`room:${orgId}:${targetRoomId}`).join({
        orgId,
        roomId: targetRoomId,
        actorType: "human",
        actorId: humanUserId,
        employeeId: provState.resolvedEmployeeId,
      });
      if (joined.decision !== "ALLOW") {
        await rollbackProvisionedState(`room_join:${joined.reason}`);
        const status = joined.reason === "TENANT_BOUNDARY" ? 404 : 403;
        return c.json(
          {
            error: status === 404 ? "not_found" : "access_denied",
            code: status === 404 ? "NOT_FOUND" : "FORBIDDEN",
            error_description: "Could not join AI employee into target room.",
          },
          status,
        );
      }
      provState.newlyJoinedRoom = !joined.duplicate;
    }

    const approved = await c.env.DB.prepare(
      `UPDATE mcp_oauth_grants
       SET org_id = ?, actor_type = 'employee', actor_id = ?, scopes_json = ?, status = 'approved', created_by_user_id = ?, target_room_id = ?
       WHERE id = ? AND status = 'pending'`,
    )
      .bind(
        orgId,
        provState.resolvedEmployeeId,
        JSON.stringify(chosenScopes),
        humanUserId,
        targetRoomId,
        grant.id,
      )
      .run();

    if (approved.meta.changes !== 1) {
      await rollbackProvisionedState("grant_commit_conflict");
      return c.json({ error: "invalid_grant" }, 400);
    }
    return c.json({
      ok: true,
      status: "approved",
      org_id: orgId,
      employee_id: provState.resolvedEmployeeId,
      ...(oneClickEnabled && provState.autoCreatedEmployeeId
        ? { auto_created_employee: true }
        : {}),
      ...(roomBoundEnabled && targetRoomId ? { joined_room_id: targetRoomId } : {}),
    });
  });

  // RFC 7009 — OAuth 2.0 Token Revocation
  app.post("/oauth/mcp/revoke", async (c) => {
    const revokeLimited = await checkIpRateLimit(
      c,
      "revoke",
      30,
      "Token revocation rate limit exceeded.",
    );
    if (revokeLimited) return revokeLimited;

    const body = await parseTokenBody(c);
    if (!body) {
      return c.json(
        { error: "invalid_request", error_description: "Invalid revocation request body." },
        400,
      );
    }
    const token = body.token?.trim() ?? "";
    if (!token) {
      return c.json({ error: "invalid_request", error_description: "token is required." }, 400);
    }
    const okResponse = () => {
      c.header("cache-control", "no-store");
      return c.json({}, 200);
    };
    if (!OAUTH_ACCESS_TOKEN_RE.test(token) && !isGatewayRefreshToken(token)) {
      return okResponse();
    }

    const tokenHash = await sha256Hex(token);
    const row = await c.env.DB.prepare(
      `SELECT id, org_id, actor_type, actor_id, token_kind, client_id, name, created_at, revoked_at
       FROM gateway_tokens
       WHERE token_hash = ? AND token_kind IN ('oauth_access', 'oauth_refresh')
       LIMIT 1`,
    )
      .bind(tokenHash)
      .first<{
        id: string;
        org_id: string;
        actor_type: "human" | "employee";
        actor_id: string;
        token_kind: "oauth_access" | "oauth_refresh";
        client_id: string | null;
        name: string;
        created_at: string;
        revoked_at: string | null;
      }>();

    if (!row) return okResponse();
    if (body.client_id !== undefined && body.client_id.trim() !== (row.client_id ?? "")) {
      return okResponse();
    }

    const nowIso = new Date().toISOString();
    const grantId = extractGrantIdFromTokenName(row.name);
    let revokedAny: boolean;
    if (row.token_kind === "oauth_access") {
      const statements: D1PreparedStatement[] = [
        c.env.DB.prepare(
          `UPDATE gateway_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
        ).bind(nowIso, row.id),
      ];
      if (grantId) {
        statements.push(
          c.env.DB.prepare(
            `UPDATE gateway_tokens
             SET revoked_at = ?
             WHERE org_id = ?
               AND actor_type = ?
               AND actor_id = ?
               AND COALESCE(client_id, '') = COALESCE(?, '')
               AND token_kind = 'oauth_refresh'
               AND name = ?
               AND created_at = ?
               AND revoked_at IS NULL`,
          ).bind(
            nowIso,
            row.org_id,
            row.actor_type,
            row.actor_id,
            row.client_id,
            oauthTokenName("refresh", grantId),
            row.created_at,
          ),
        );
      }
      const results = await c.env.DB.batch(statements);
      revokedAny = results.some((r) => (r.meta.changes ?? 0) > 0);
    } else {
      const results = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE gateway_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
        ).bind(nowIso, row.id),
        revokeGrantTokenFamilyStatement(c.env, row, nowIso),
      ]);
      revokedAny = results.some((r) => (r.meta.changes ?? 0) > 0);
    }

    if (revokedAny) {
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: row.org_id,
        actorType: row.actor_type,
        actorId: row.actor_id,
        category: "token.revoke",
        action: "mcp_oauth.token_revoke",
        targetType: "token",
        targetId: row.id,
        metadata: { token_kind: row.token_kind, client_id: row.client_id, grant_id: grantId },
      });
    }
    return okResponse();
  });

  // OAuth 2.1 Token Endpoint (authorization_code + device_code + rotating refresh_token)
  app.post("/oauth/mcp/token", async (c) => {
    const tokenLimited = await checkIpRateLimit(
      c,
      "token",
      TOKEN_RATE_LIMIT_PER_MIN,
      "Token endpoint rate limit exceeded.",
    );
    if (tokenLimited) return tokenLimited;

    const body = await parseTokenBody(c);
    if (!body) {
      return c.json(
        { error: "invalid_request", error_description: "Invalid token request body." },
        400,
      );
    }
    if (body.resource !== undefined && !isValidResourceIndicator(c, body.resource)) {
      return invalidTarget(c);
    }
    const grantType = body.grant_type ?? "";
    const nowIso = new Date().toISOString();

    if (grantType === "authorization_code") {
      const clientId = body.client_id ?? "";
      const code = body.code ?? "";
      const redirectUri = body.redirect_uri ?? "";
      const codeVerifier = body.code_verifier ?? "";
      if (!clientId || !code || !redirectUri || !PKCE_VERIFIER_RE.test(codeVerifier)) {
        return c.json(
          {
            error: "invalid_request",
            error_description:
              "Missing PKCE fields or code_verifier must be 43..128 unreserved characters.",
          },
          400,
        );
      }
      const codeHash = await sha256Hex(code);
      const grant = await c.env.DB.prepare(
        `SELECT id, client_id, org_id, actor_type, actor_id, code_challenge, redirect_uri,
                scopes_json, status, expires_at, created_by_user_id, target_room_id
         FROM mcp_oauth_grants
         WHERE grant_kind = 'auth_code' AND code_hash = ?`,
      )
        .bind(codeHash)
        .first<{
          id: string;
          client_id: string;
          org_id: string | null;
          actor_type: "human" | "employee" | null;
          actor_id: string | null;
          code_challenge: string | null;
          redirect_uri: string | null;
          scopes_json: string;
          status: string;
          expires_at: string;
          created_by_user_id: string | null;
          target_room_id: string | null;
        }>();
      if (
        !grant ||
        grant.status !== "approved" ||
        grant.expires_at <= nowIso ||
        grant.client_id !== clientId ||
        grant.redirect_uri !== redirectUri ||
        !grant.org_id ||
        !grant.actor_type ||
        !grant.actor_id ||
        !grant.code_challenge
      ) {
        return c.json(
          { error: "invalid_grant", error_description: "Authorization code is invalid." },
          400,
        );
      }
      const computed = await pkceS256(codeVerifier);
      if (computed !== grant.code_challenge) {
        return c.json(
          { error: "invalid_grant", error_description: "PKCE verification failed." },
          400,
        );
      }
      if (
        body.resource !== undefined &&
        !isValidResourceIndicator(c, body.resource, grant.target_room_id)
      ) {
        return invalidTarget(c);
      }
      const clientRes = await resolveOAuthClient(c, clientId, { persist: false });
      if (!clientRes.ok) {
        return clientResolutionError(c, clientRes.reason);
      }
      if (!clientRes.client.grant_types.includes("authorization_code")) {
        return c.json(
          {
            error: "unauthorized_client",
            error_description: "Client is not authorized for authorization_code.",
          },
          400,
        );
      }
      const scopes = await tokenScopes(c.env, grant, body.scope);
      if (scopes === "invalid_scope") return invalidScope(c);
      if (!scopes?.length) return c.json({ error: "invalid_grant" }, 400);
      const consumed = await c.env.DB.prepare(
        `UPDATE mcp_oauth_grants SET status = 'consumed' WHERE id = ? AND status = 'approved'`,
      )
        .bind(grant.id)
        .run();
      if (consumed.meta.changes !== 1) {
        return c.json(
          { error: "invalid_grant", error_description: "Authorization code already used." },
          400,
        );
      }
      const pair = await mintOAuthTokenPair(c.env, {
        orgId: grant.org_id,
        actorType: grant.actor_type,
        actorId: grant.actor_id,
        clientId: grant.client_id,
        scopes,
        createdByUserId: grant.created_by_user_id,
        grantId: grant.id,
        roomId: grant.target_room_id,
        includeRefreshToken: clientRes.client.grant_types.includes("refresh_token"),
      });
      c.header("cache-control", "no-store");
      return c.json({
        ...pair,
        ...(grant.target_room_id ? { room_id: grant.target_room_id } : {}),
      });
    }

    if (grantType === DEVICE_GRANT_TYPE) {
      const clientId = body.client_id ?? "";
      const deviceCode = body.device_code ?? "";
      if (!clientId || !deviceCode) {
        return c.json(
          { error: "invalid_request", error_description: "client_id and device_code required." },
          400,
        );
      }
      const codeHash = await sha256Hex(deviceCode);
      if (await bumped(c.env.DB, `devpoll:${codeHash.slice(0, 32)}`, 30, 1)) {
        c.header("retry-after", "5");
        return c.json(
          { error: "slow_down", error_description: "Device polling rate limit exceeded." },
          400,
        );
      }
      const grant = await c.env.DB.prepare(
        `SELECT id, client_id, org_id, actor_type, actor_id, scopes_json, status, expires_at, created_by_user_id, last_polled_at, target_room_id
         FROM mcp_oauth_grants
         WHERE grant_kind = 'device_code' AND code_hash = ?`,
      )
        .bind(codeHash)
        .first<{
          id: string;
          client_id: string;
          org_id: string | null;
          actor_type: "human" | "employee" | null;
          actor_id: string | null;
          scopes_json: string;
          status: string;
          expires_at: string;
          created_by_user_id: string | null;
          last_polled_at: string | null;
          target_room_id: string | null;
        }>();
      if (!grant || grant.client_id !== clientId) {
        return c.json({ error: "invalid_grant", error_description: "Unknown device_code." }, 400);
      }
      if (
        body.resource !== undefined &&
        !isValidResourceIndicator(c, body.resource, grant.target_room_id)
      ) {
        return invalidTarget(c);
      }
      if (grant.expires_at <= nowIso) {
        return c.json({ error: "expired_token", error_description: "Device code expired." }, 400);
      }
      if (grant.status === "pending") {
        const nowMs = Date.now();
        const lastMs = grant.last_polled_at ? Date.parse(grant.last_polled_at) : Number.NaN;
        await c.env.DB.prepare(`UPDATE mcp_oauth_grants SET last_polled_at = ? WHERE id = ?`)
          .bind(nowIso, grant.id)
          .run();
        if (Number.isFinite(lastMs) && nowMs - lastMs < DEVICE_POLL_INTERVAL_MS) {
          c.header("retry-after", "5");
          return c.json(
            {
              error: "slow_down",
              error_description: "Polling too frequently; wait at least 5 seconds.",
            },
            400,
          );
        }
        return c.json(
          { error: "authorization_pending", error_description: "Waiting for user approval." },
          400,
        );
      }
      if (grant.status === "denied") {
        return c.json(
          { error: "access_denied", error_description: "User denied authorization." },
          400,
        );
      }
      if (grant.status !== "approved" || !grant.org_id || !grant.actor_type || !grant.actor_id) {
        return c.json(
          { error: "invalid_grant", error_description: "Device code already consumed." },
          400,
        );
      }
      const clientRes = await resolveOAuthClient(c, clientId, { persist: false });
      if (!clientRes.ok) {
        return clientResolutionError(c, clientRes.reason);
      }
      if (!clientRes.client.grant_types.includes(DEVICE_GRANT_TYPE)) {
        return c.json(
          {
            error: "unauthorized_client",
            error_description: "Client is not authorized for device_code.",
          },
          400,
        );
      }
      const scopes = await tokenScopes(c.env, grant, body.scope);
      if (scopes === "invalid_scope") return invalidScope(c);
      if (!scopes?.length) return c.json({ error: "invalid_grant" }, 400);
      const consumed = await c.env.DB.prepare(
        `UPDATE mcp_oauth_grants SET status = 'consumed' WHERE id = ? AND status = 'approved'`,
      )
        .bind(grant.id)
        .run();
      if (consumed.meta.changes !== 1) {
        return c.json(
          { error: "invalid_grant", error_description: "Device code already consumed." },
          400,
        );
      }
      const pair = await mintOAuthTokenPair(c.env, {
        orgId: grant.org_id,
        actorType: grant.actor_type,
        actorId: grant.actor_id,
        clientId: grant.client_id,
        scopes,
        createdByUserId: grant.created_by_user_id,
        grantId: grant.id,
        roomId: grant.target_room_id,
        includeRefreshToken: clientRes.client.grant_types.includes("refresh_token"),
      });
      c.header("cache-control", "no-store");
      return c.json({
        ...pair,
        ...(grant.target_room_id ? { room_id: grant.target_room_id } : {}),
      });
    }

    if (grantType === "refresh_token") {
      const refreshToken = body.refresh_token ?? "";
      if (!isGatewayRefreshToken(refreshToken)) {
        return c.json(
          { error: "invalid_grant", error_description: "Refresh token is invalid." },
          400,
        );
      }
      const hash = await sha256Hex(refreshToken);
      const row = await c.env.DB.prepare(
        `SELECT id, org_id, actor_type, actor_id, client_id, name, scopes_json, room_id, expires_at, revoked_at, created_by_user_id
         FROM gateway_tokens
         WHERE token_hash = ? AND token_kind = 'oauth_refresh'`,
      )
        .bind(hash)
        .first<{
          id: string;
          org_id: string;
          actor_type: "human" | "employee";
          actor_id: string;
          client_id: string | null;
          name: string;
          scopes_json: string;
          room_id: string | null;
          expires_at: string | null;
          revoked_at: string | null;
          created_by_user_id: string | null;
        }>();
      if (!row) {
        return c.json(
          { error: "invalid_grant", error_description: "Refresh token is invalid or revoked." },
          400,
        );
      }
      if (
        row.client_id?.startsWith("https://") &&
        !isUltraFlagEnabled(c.env, "V11_MCP_2_CIMD_ENABLED")
      ) {
        return c.json(
          { error: "invalid_client", error_description: "Client is unknown or expired." },
          400,
        );
      }
      const requireClientId =
        Boolean(row.client_id?.startsWith("https://")) ||
        isUltraFlagEnabled(c.env, "V11_MCP_2_CIMD_ENABLED");
      if (requireClientId && (!body.client_id || body.client_id.trim() === "")) {
        return c.json(
          { error: "invalid_grant", error_description: "client_id is required for refresh_token." },
          400,
        );
      }
      if (body.client_id !== undefined && body.client_id.trim() !== (row.client_id ?? "")) {
        return c.json(
          { error: "invalid_grant", error_description: "Refresh token client_id mismatch." },
          400,
        );
      }
      const refreshGrantId = extractGrantIdFromTokenName(row.name);
      let effectiveRoomId = row.room_id && isId(row.room_id, "room") ? row.room_id : null;
      if (!effectiveRoomId && refreshGrantId) {
        const grantRow = await c.env.DB.prepare(
          `SELECT target_room_id FROM mcp_oauth_grants WHERE id = ? LIMIT 1`,
        )
          .bind(refreshGrantId)
          .first<{ target_room_id: string | null }>();
        if (grantRow?.target_room_id && isId(grantRow.target_room_id, "room")) {
          effectiveRoomId = grantRow.target_room_id;
        }
      }
      if (body.resource !== undefined && new URL(body.resource.trim()).search.length > 0) {
        if (!isValidResourceIndicator(c, body.resource, effectiveRoomId)) {
          return invalidTarget(c);
        }
      }
      const handleRefreshReuse = async () => {
        const revokedCount = await revokeGrantTokenFamily(c.env, row, nowIso);
        console.warn(
          JSON.stringify({
            level: "warn",
            scope: "mcp_oauth_refresh_reuse",
            org_id: row.org_id,
            token_id: row.id,
            client_id: row.client_id,
            grant_id: refreshGrantId,
            revoked_count: revokedCount,
          }),
        );
        if (revokedCount > 0) {
          await recordSensitiveAuditIfEnabled(c.env, {
            orgId: row.org_id,
            actorType: row.actor_type,
            actorId: row.actor_id,
            category: "token.revoke",
            action: "mcp_oauth.refresh_token_reuse_detected",
            targetType: "token",
            targetId: row.id,
            metadata: {
              client_id: row.client_id,
              grant_id: refreshGrantId,
              revoked_count: revokedCount,
            },
          });
        }
      };
      if (row.revoked_at) {
        await handleRefreshReuse();
        return c.json(
          { error: "invalid_grant", error_description: "Refresh token is invalid or revoked." },
          400,
        );
      }
      if (row.expires_at && row.expires_at <= nowIso) {
        return c.json(
          { error: "invalid_grant", error_description: "Refresh token is expired." },
          400,
        );
      }
      if (row.client_id && row.client_id !== "unknown") {
        const clientRes = await resolveOAuthClient(c, row.client_id, { persist: false });
        if (!clientRes.ok) {
          return clientResolutionError(c, clientRes.reason);
        }
        if (!clientRes.client.grant_types.includes("refresh_token")) {
          return c.json(
            {
              error: "unauthorized_client",
              error_description: "Client is not authorized for refresh_token.",
            },
            400,
          );
        }
      }
      const scopes = await tokenScopes(c.env, row, body.scope, true);
      if (scopes === "invalid_scope") return invalidScope(c);
      if (!scopes?.length) return c.json({ error: "invalid_grant" }, 400);
      // RFC 6749 §6: a narrowed `scope` applies to the new access token only; the rotated
      // refresh token keeps the original grant (still intersected with current permissions).
      const refreshScopes =
        body.scope === undefined ? scopes : await tokenScopes(c.env, row, undefined, true);
      if (refreshScopes === "invalid_scope" || !refreshScopes?.length) {
        return c.json({ error: "invalid_grant" }, 400);
      }

      // Rotate refresh token atomically: insert new pair only if prior refresh token is still active,
      // then revoke the prior token in the same D1 batch transaction.
      const access = await generateGatewayToken("oauth_access");
      const refresh = await generateGatewayToken("oauth_refresh");
      const accessId = createId("tok");
      const refreshId = createId("tok");
      const rotatedAt = new Date();
      const createdAt = rotatedAt.toISOString();
      const accessExp = new Date(rotatedAt.getTime() + ACCESS_TOKEN_TTL_SEC * 1000).toISOString();
      const refreshExp = new Date(rotatedAt.getTime() + REFRESH_TOKEN_TTL_SEC * 1000).toISOString();
      const scopesJson = JSON.stringify(scopes);
      const refreshScopesJson = JSON.stringify(refreshScopes);
      const clientIdVal = row.client_id ?? null;
      const accessName = oauthTokenName("access", refreshGrantId);
      const refreshName = oauthTokenName("refresh", refreshGrantId);

      const rotated = await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO gateway_tokens
             (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
              scopes_json, client_id, name, expires_at, created_at, created_by_user_id, room_id)
           SELECT ?, ?, ?, ?, 'oauth_access', ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM gateway_tokens
             WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
           )`,
        ).bind(
          accessId,
          row.org_id,
          row.actor_type,
          row.actor_id,
          access.prefix,
          access.hash,
          scopesJson,
          clientIdVal,
          accessName,
          accessExp,
          createdAt,
          row.created_by_user_id,
          effectiveRoomId,
          row.id,
          createdAt,
        ),
        c.env.DB.prepare(
          `INSERT INTO gateway_tokens
             (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
              scopes_json, client_id, name, expires_at, created_at, created_by_user_id, room_id)
           SELECT ?, ?, ?, ?, 'oauth_refresh', ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM gateway_tokens
             WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
           )`,
        ).bind(
          refreshId,
          row.org_id,
          row.actor_type,
          row.actor_id,
          refresh.prefix,
          refresh.hash,
          refreshScopesJson,
          clientIdVal,
          refreshName,
          refreshExp,
          createdAt,
          row.created_by_user_id,
          effectiveRoomId,
          row.id,
          createdAt,
        ),
        c.env.DB.prepare(
          `UPDATE gateway_tokens
           SET revoked_at = ?
           WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
        ).bind(createdAt, row.id, createdAt),
      ]);
      if ((rotated[2]?.meta.changes ?? 0) !== 1) {
        if (row.expires_at && row.expires_at <= createdAt) {
          return c.json(
            { error: "invalid_grant", error_description: "Refresh token is expired." },
            400,
          );
        }
        await handleRefreshReuse();
        return c.json(
          { error: "invalid_grant", error_description: "Refresh token already rotated." },
          400,
        );
      }
      c.header("cache-control", "no-store");
      return c.json({
        access_token: access.raw,
        refresh_token: refresh.raw,
        token_type: "Bearer" as const,
        expires_in: ACCESS_TOKEN_TTL_SEC,
        scope: scopes.join(" "),
        ...(effectiveRoomId ? { room_id: effectiveRoomId } : {}),
      });
    }

    return c.json(
      { error: "unsupported_grant_type", error_description: "Grant type is not supported." },
      400,
    );
  });
}
