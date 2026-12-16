import { FoundationStore } from "@ai-company/db";
import { DomainError, createId, isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { checkResourceLimit, denialBody } from "./entitlements";
import { generateGatewayToken, isGatewayRefreshToken, randomHex } from "./gateway-auth";
import { extractCookieSessionToken, resolveHttpPrincipal } from "./http-principal";
import { bumped, digest, limitedBody } from "./platform-control";
import { isUltraFlagEnabled } from "./ultra-flags";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import * as w7TeamEnterpriseGrowth from "./w7-team-enterprise-growth";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

const CLIENT_PREFIX = "cli_v2_";
const DEFAULT_SCOPE = "room.read room.message.send";

const DCR_TTL_DAYS = 7;
const AUTH_CODE_TTL_SEC = 300;
const DEVICE_CODE_TTL_SEC = 600;
const ACCESS_TOKEN_TTL_SEC = 3600;
const REFRESH_TOKEN_TTL_SEC = 30 * 86_400;
const DEVICE_POLL_INTERVAL_MS = 5_000;
const MAX_OAUTH_JSON_BYTES = 32_768;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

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

async function consentScopes(
  env: Env,
  orgId: string,
  employeeId: string,
  creatorId: string,
  rec: Record<string, unknown>,
  original?: string[],
) {
  const selected = selectConsentScopes(rec, original);
  if (!selected.length) return [];
  return allowedScopes(env, orgId, employeeId, creatorId, selected);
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
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash) return false;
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

function originOf(c: Ctx): string {
  const url = new URL(c.req.url);
  return `${url.protocol}//${url.host}`;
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
      for (const [k, v] of params.entries()) out[k] = v;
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
      if (k === "scope" && typeof v !== "string") return null;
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
  },
): Promise<{
  access_token: string;
  refresh_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
}> {
  const access = await generateGatewayToken("oauth_access");
  const refresh = await generateGatewayToken("oauth_refresh");
  const now = new Date();
  const createdAt = now.toISOString();
  const accessExp = new Date(now.getTime() + ACCESS_TOKEN_TTL_SEC * 1000).toISOString();
  const refreshExp = new Date(now.getTime() + REFRESH_TOKEN_TTL_SEC * 1000).toISOString();
  const scopesJson = JSON.stringify(params.scopes);
  const creatorId = params.createdByUserId ?? null;

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, client_id, name, expires_at, created_at, created_by_user_id)
       VALUES (?, ?, ?, ?, 'oauth_access', ?, ?, ?, ?, 'MCP OAuth Access', ?, ?, ?)`,
    ).bind(
      createId("tok"),
      params.orgId,
      params.actorType,
      params.actorId,
      access.prefix,
      access.hash,
      scopesJson,
      params.clientId,
      accessExp,
      createdAt,
      creatorId,
    ),
    env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, client_id, name, expires_at, created_at, created_by_user_id)
       VALUES (?, ?, ?, ?, 'oauth_refresh', ?, ?, ?, ?, 'MCP OAuth Refresh', ?, ?, ?)`,
    ).bind(
      createId("tok"),
      params.orgId,
      params.actorType,
      params.actorId,
      refresh.prefix,
      refresh.hash,
      scopesJson,
      params.clientId,
      refreshExp,
      createdAt,
      creatorId,
    ),
  ]);

  return {
    access_token: access.raw,
    refresh_token: refresh.raw,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_SEC,
    scope: params.scopes.join(" "),
  };
}

export function registerMcpOAuthRoutes(app: ApiApp): void {
  // RFC 9728 — OAuth 2.0 Protected Resource Metadata
  app.get("/.well-known/oauth-protected-resource", (c) => {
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
  });

  // RFC 8414 — OAuth 2.0 Authorization Server Metadata
  app.get("/.well-known/oauth-authorization-server", (c) => {
    const base = originOf(c);
    const oneClickEnabled = isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED");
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
      registration_endpoint: `${base}/oauth/mcp/register`,
      device_authorization_endpoint: `${base}/oauth/mcp/device`,
      response_types_supported: ["code"],
      grant_types_supported: [
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:device_code",
      ],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: SUPPORTED_SCOPES,
    });
  });

  // RFC 7591 — Dynamic Client Registration (IP rate-limited, 7d TTL)
  app.post("/oauth/mcp/register", async (c) => {
    const requestId = c.get("requestId");
    const cfIp = c.req.header("cf-connecting-ip");
    let ipHash: string | null = null;
    if (cfIp) {
      const ip = cfIp.split(",", 1)[0]?.trim() || "unknown";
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
    const redirectUris = Array.isArray(rec.redirect_uris) ? rec.redirect_uris : [];
    if (
      redirectUris.length === 0 ||
      redirectUris.length > 5 ||
      !redirectUris.every((u) => typeof u === "string" && isAllowedRedirectUri(u))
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
    const grantTypes = [
      "authorization_code",
      "refresh_token",
      "urn:ietf:params:oauth:grant-type:device_code",
    ];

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
    const client = await c.env.DB.prepare(
      `SELECT client_id, client_name, redirect_uris_json, expires_at FROM mcp_oauth_clients WHERE client_id = ?`,
    )
      .bind(clientId)
      .first<{
        client_id: string;
        client_name: string;
        redirect_uris_json: string;
        expires_at: string | null;
      }>();
    const nowIso = new Date().toISOString();
    if (!client || (client.expires_at && client.expires_at <= nowIso)) {
      return c.json(
        { error: "invalid_client", error_description: "Client is unknown or expired." },
        400,
      );
    }
    const allowedUris = JSON.parse(client.redirect_uris_json) as string[];
    if (!allowedUris.includes(redirectUri)) {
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
    const client = await c.env.DB.prepare(
      `SELECT client_id, client_name, redirect_uris_json, expires_at FROM mcp_oauth_clients WHERE client_id = ?`,
    )
      .bind(clientId)
      .first<{
        client_id: string;
        client_name: string;
        redirect_uris_json: string;
        expires_at: string | null;
      }>();
    const nowIso = new Date().toISOString();
    if (!client || (client.expires_at && client.expires_at <= nowIso)) {
      return c.json({ error: "invalid_client" }, 404);
    }
    const allowedUris = JSON.parse(client.redirect_uris_json) as string[];
    if (!allowedUris.includes(redirectUri)) {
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
    const authHeader = c.req.header("authorization");
    const cookieHeader = c.req.header("cookie");
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const hasCookieSession = Boolean(extractCookieSessionToken(cookieHeader));
    if (authHeader) {
      if (!/^hum_[0-9a-f]{64}$/.test(bearerToken)) {
        return c.json(
          { error: "access_denied", error_description: "Human session is required." },
          401,
        );
      }
    } else if (!hasCookieSession) {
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

    const client = await c.env.DB.prepare(
      `SELECT client_id, client_name, redirect_uris_json, expires_at FROM mcp_oauth_clients WHERE client_id = ?`,
    )
      .bind(clientId)
      .first<{
        client_id: string;
        client_name: string;
        redirect_uris_json: string;
        expires_at: string | null;
      }>();
    const nowIso = new Date().toISOString();
    if (!client || (client.expires_at && client.expires_at <= nowIso)) {
      return c.json(
        { error: "invalid_client", error_description: "Client is unknown or expired." },
        400,
      );
    }
    const allowedUris = JSON.parse(client.redirect_uris_json) as string[];
    if (!allowedUris.includes(redirectUri)) {
      return c.json(
        { error: "invalid_redirect_uri", error_description: "Redirect URI mismatch." },
        400,
      );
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

    const principal = await resolveHttpPrincipal(c.env, orgId, authHeader, undefined, "", {
      cookieHeader,
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf"),
      request: c.req.raw,
    });
    if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId) {
      if (principal.reason === "CSRF_INVALID") {
        return c.json(
          {
            error: "csrf_invalid",
            code: "CSRF_INVALID",
            error_description: "CSRF verification failed.",
          },
          403,
        );
      }
      return c.json(
        { error: "access_denied", error_description: "Human session is invalid." },
        401,
      );
    }
    const humanUserId = principal.actorId;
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
      const roomRow = await c.env.DB.prepare(
        `SELECT r.id,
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
          owner: string;
          room_role: string | null;
          hum_active: number;
          org_role: string | null;
        }>();

      if (!roomRow) {
        return c.json(
          {
            error: "not_found",
            code: "NOT_FOUND",
            error_description: "Target room was not found.",
          },
          404,
        );
      }

      const isOrgOwner = humanUserId === roomRow.owner || roomRow.org_role === "owner";
      const hasActiveRoomRole = roomRow.hum_active === 1 && Boolean(roomRow.room_role);
      if (!isOrgOwner && !hasActiveRoomRole) {
        return c.json(
          {
            error: "access_denied",
            code: "FORBIDDEN",
            error_description: "You do not have active membership in the target room.",
          },
          403,
        );
      }

      const w7RoomRbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        orgId,
        humanUserId,
        targetRoomId,
        "agent.invite",
      );
      if (!w7RoomRbac.allow) {
        return c.json(
          {
            error: "access_denied",
            code: w7RoomRbac.reason,
            error_description: "Role policy forbids inviting agents into this room.",
          },
          403,
        );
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
        return c.json(
          {
            error: denyStatus === 404 ? "not_found" : "access_denied",
            code: denyStatus === 404 ? "NOT_FOUND" : "FORBIDDEN",
            error_description: "agent.invite permission is required for the target room.",
          },
          denyStatus,
        );
      }
    }

    let resolvedEmployeeId = employeeId;
    let autoCreatedEmployeeId: string | null = null;
    let newlyJoinedRoom = false;

    const rollbackProvisionedState = async (stage: string) => {
      if (!autoCreatedEmployeeId && !newlyJoinedRoom) return;
      console.error(
        JSON.stringify({
          level: "error",
          scope: "mcp_oauth_oneclick_rollback",
          request_id: requestLogId,
          org_id: orgId,
          employee_id: resolvedEmployeeId,
          room_id: targetRoomId,
          stage,
        }),
      );
      if (newlyJoinedRoom && targetRoomId) {
        await c.env.ROOM.getByName(`room:${orgId}:${targetRoomId}`)
          .leave({
            orgId,
            roomId: targetRoomId,
            actorType: "human",
            actorId: humanUserId,
            employeeId: resolvedEmployeeId,
          })
          .catch(() => {});
      }
      if (autoCreatedEmployeeId) {
        await orgStub
          .removeOrphanEmployee({
            orgId,
            actorType: "human",
            actorId: humanUserId,
            employeeId: autoCreatedEmployeeId,
          })
          .catch(() => {});
        await c.env.DB.batch([
          c.env.DB.prepare(
            `DELETE FROM room_memberships WHERE org_id = ? AND employee_id = ?`,
          ).bind(orgId, autoCreatedEmployeeId),
          c.env.DB.prepare(`DELETE FROM employee_roles WHERE org_id = ? AND employee_id = ?`).bind(
            orgId,
            autoCreatedEmployeeId,
          ),
          c.env.DB.prepare(`DELETE FROM employees WHERE org_id = ? AND id = ?`).bind(
            orgId,
            autoCreatedEmployeeId,
          ),
        ]).catch(() => {});
      }
    };

    if (autoCreateRequested) {
      const w7OrgInvite = await enforceW7RoomRbacIfEnabled(
        c.env,
        orgId,
        humanUserId,
        null,
        "agent.invite",
      );
      if (!w7OrgInvite.allow) {
        return c.json(
          {
            error: "access_denied",
            code: w7OrgInvite.reason,
            error_description: "Role is not permitted to create AI employees.",
          },
          403,
        );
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
        return c.json(
          {
            error: "access_denied",
            code: "FORBIDDEN",
            error_description: "agent.invite permission required to auto-create an AI employee.",
          },
          403,
        );
      }

      if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
        const w7Eval = await evaluateW7ResourceCreation(c.env, orgId, "agents");
        if (!w7Eval.allow) {
          const status = w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402;
          return c.json(
            {
              error: w7Eval.code,
              code: w7Eval.code,
              error_description:
                w7Eval.code === "ORG_ABUSE_LOCKED"
                  ? "Organization billing is locked for abuse."
                  : "Plan limit reached for agents. Upgrade required.",
            },
            status,
          );
        }
      } else {
        const agentLimit = await checkResourceLimit(c.env, orgId, "agents");
        if (agentLimit) {
          const denied = denialBody(requestLogId, agentLimit);
          return c.json(
            {
              ...denied,
              error: agentLimit.code,
              code: agentLimit.code,
              error_description: denied.error.message,
            },
            402,
          );
        }
      }

      const store = new FoundationStore(c.env.DB);
      const verifiedDisplayName = sanitizeVerifiedClientEmployeeName(client.client_name);
      let createdEmployee;
      try {
        createdEmployee = await store.createEmployee(orgId, {
          displayName: verifiedDisplayName,
        });
      } catch (err) {
        const code = err instanceof DomainError ? err.code : "INVALID_INPUT";
        return c.json(
          {
            error: "invalid_request",
            code,
            error_description: "Could not provision AI employee.",
          },
          400,
        );
      }

      autoCreatedEmployeeId = createdEmployee.id;
      resolvedEmployeeId = createdEmployee.id;

      const adopted = await orgStub.adoptEmployee({
        orgId,
        actorType: "human",
        actorId: humanUserId,
        employeeId: createdEmployee.id,
      });
      if (adopted.decision !== "ALLOW") {
        await rollbackProvisionedState(`adopt:${adopted.reason}`);
        return c.json(
          {
            error: "access_denied",
            code: "FORBIDDEN",
            error_description: "Employee adoption was denied.",
          },
          403,
        );
      }

      const empRole = await store.getRoleByCode(orgId, "employee");
      if (!empRole) {
        await rollbackProvisionedState("missing_employee_role");
        return c.json(
          {
            error: "server_error",
            code: "INTERNAL",
            error_description: "Default employee role was not found.",
          },
          500,
        );
      }

      const roleAssigned = await orgStub.assignRole({
        orgId,
        actorType: "human",
        actorId: humanUserId,
        employeeId: createdEmployee.id,
        roleId: empRole.id,
      });
      if (roleAssigned.decision !== "ALLOW") {
        await rollbackProvisionedState(`assign_role:${roleAssigned.reason}`);
        return c.json(
          {
            error: "access_denied",
            code: "FORBIDDEN",
            error_description: "Default employee role assignment was denied.",
          },
          403,
        );
      }
    }

    const scopes = await allowedScopes(
      c.env,
      orgId,
      resolvedEmployeeId,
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
        employeeId: resolvedEmployeeId,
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
      newlyJoinedRoom = !joined.duplicate;
    }

    const rawCode = `kmr_code_${randomHex(24)}`;
    const codeHash = await sha256Hex(rawCode);
    const expiresAt = new Date(Date.now() + AUTH_CODE_TTL_SEC * 1000).toISOString();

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
    const body = await parseTokenBody(c);
    const clientId = body?.client_id?.trim() ?? "";
    if (!clientId) {
      return c.json({ error: "invalid_request", error_description: "client_id is required." }, 400);
    }
    const client = await c.env.DB.prepare(
      `SELECT client_id, expires_at FROM mcp_oauth_clients WHERE client_id = ?`,
    )
      .bind(clientId)
      .first<{ client_id: string; expires_at: string | null }>();
    const nowIso = new Date().toISOString();
    if (!client || (client.expires_at && client.expires_at <= nowIso)) {
      return c.json(
        { error: "invalid_client", error_description: "Client is unknown or expired." },
        400,
      );
    }

    const deviceCode = `kmr_dev_${randomHex(24)}`;
    const userCode = formatUserCode();
    const scopes = parseScope(body?.scope ?? DEFAULT_SCOPE);
    if (!scopes) return invalidScope(c);
    const expiresAt = new Date(Date.now() + DEVICE_CODE_TTL_SEC * 1000).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO mcp_oauth_grants
         (id, grant_kind, client_id, code_hash, user_code_hash, scopes_json, status, expires_at, created_at)
       VALUES (?, 'device_code', ?, ?, ?, ?, 'pending', ?, ?)`,
    )
      .bind(
        createId("grt"),
        clientId,
        await sha256Hex(deviceCode),
        await sha256Hex(userCode),
        JSON.stringify(scopes),
        expiresAt,
        nowIso,
      )
      .run();

    const webOrigin = (c.env.WEB_ORIGIN || originOf(c)).replace(/\/+$/, "");
    c.header("cache-control", "no-store");
    return c.json({
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: `${webOrigin}/app/device`,
      verification_uri_complete: `${webOrigin}/app/device?user_code=${encodeURIComponent(userCode)}`,
      expires_in: DEVICE_CODE_TTL_SEC,
      interval: 5,
    });
  });

  // Human approval for RFC 8628 Device Flow
  app.post("/oauth/mcp/device/approve", async (c) => {
    const auth = c.req.header("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!/^hum_[0-9a-f]{64}$/.test(token)) {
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

    if (!userCode || !isId(orgId, "org") || !isId(employeeId, "emp")) {
      return c.json(
        { error: "invalid_request", error_description: "user_code, org_id, employee_id required." },
        400,
      );
    }

    const verified = await c.env.ORGANIZATION.getByName(`org:${orgId}`).verifyHumanSession({
      orgId,
      token,
    });
    if (verified.decision !== "ALLOW" || !verified.userId) {
      return c.json(
        { error: "access_denied", error_description: "Human session is invalid." },
        401,
      );
    }
    const authz = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
      orgId,
      actorType: "human",
      actorId: verified.userId,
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
      `SELECT id, client_id, scopes_json, status, expires_at FROM mcp_oauth_grants
       WHERE grant_kind = 'device_code' AND user_code_hash = ?`,
    )
      .bind(userCodeHash)
      .first<{
        id: string;
        client_id: string;
        scopes_json: string;
        status: string;
        expires_at: string;
      }>();

    if (!grant || grant.status !== "pending" || grant.expires_at <= nowIso) {
      return c.json(
        { error: "invalid_grant", error_description: "Device code is invalid or expired." },
        400,
      );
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

    const original =
      grant.scopes_json === "[]" && !grant.client_id.startsWith(CLIENT_PREFIX)
        ? DEFAULT_SCOPE.split(" ")
        : storedScopes(grant.scopes_json);
    if (!original) return c.json({ error: "invalid_grant" }, 400);
    const chosenScopes = await consentScopes(
      c.env,
      orgId,
      employeeId,
      verified.userId,
      rec,
      original,
    );
    if (!chosenScopes) return c.json({ error: "access_denied" }, 403);
    if (!chosenScopes.length) return invalidScope(c);

    const approved = await c.env.DB.prepare(
      `UPDATE mcp_oauth_grants
       SET org_id = ?, actor_type = 'employee', actor_id = ?, scopes_json = ?, status = 'approved', created_by_user_id = ?
       WHERE id = ? AND status = 'pending'`,
    )
      .bind(orgId, employeeId, JSON.stringify(chosenScopes), verified.userId, grant.id)
      .run();

    if (approved.meta.changes !== 1) return c.json({ error: "invalid_grant" }, 400);
    return c.json({ ok: true, status: "approved", org_id: orgId, employee_id: employeeId });
  });

  // OAuth 2.1 Token Endpoint (authorization_code + device_code + rotating refresh_token)
  app.post("/oauth/mcp/token", async (c) => {
    const body = await parseTokenBody(c);
    if (!body) {
      return c.json(
        { error: "invalid_request", error_description: "Invalid token request body." },
        400,
      );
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
      });
      c.header("cache-control", "no-store");
      return c.json({
        ...pair,
        ...(grant.target_room_id ? { room_id: grant.target_room_id } : {}),
      });
    }

    if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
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
        `SELECT id, client_id, org_id, actor_type, actor_id, scopes_json, status, expires_at, created_by_user_id, last_polled_at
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
        }>();
      if (!grant || grant.client_id !== clientId) {
        return c.json({ error: "invalid_grant", error_description: "Unknown device_code." }, 400);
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
      });
      c.header("cache-control", "no-store");
      return c.json(pair);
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
        `SELECT id, org_id, actor_type, actor_id, client_id, scopes_json, expires_at, revoked_at, created_by_user_id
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
          scopes_json: string;
          expires_at: string | null;
          revoked_at: string | null;
          created_by_user_id: string | null;
        }>();
      if (!row || row.revoked_at || (row.expires_at && row.expires_at <= nowIso)) {
        return c.json(
          { error: "invalid_grant", error_description: "Refresh token is invalid or revoked." },
          400,
        );
      }
      const scopes = await tokenScopes(c.env, row, body.scope, true);
      if (scopes === "invalid_scope") return invalidScope(c);
      if (!scopes?.length) return c.json({ error: "invalid_grant" }, 400);
      // Rotate refresh token atomically
      const revoked = await c.env.DB.prepare(
        `UPDATE gateway_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`,
      )
        .bind(nowIso, row.id)
        .run();
      if (revoked.meta.changes !== 1) {
        return c.json(
          { error: "invalid_grant", error_description: "Refresh token already rotated." },
          400,
        );
      }
      const pair = await mintOAuthTokenPair(c.env, {
        orgId: row.org_id,
        actorType: row.actor_type,
        actorId: row.actor_id,
        clientId: row.client_id ?? "unknown",
        scopes,
        createdByUserId: row.created_by_user_id,
      });
      c.header("cache-control", "no-store");
      return c.json(pair);
    }

    return c.json(
      { error: "unsupported_grant_type", error_description: "Grant type is not supported." },
      400,
    );
  });
}
