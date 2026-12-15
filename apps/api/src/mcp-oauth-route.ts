import { createId, isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { bumped, digest } from "./platform-control";
import { generateGatewayToken, isGatewayRefreshToken, randomHex } from "./gateway-auth";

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

async function consentScopes(
  env: Env,
  orgId: string,
  employeeId: string,
  creatorId: string,
  rec: Record<string, unknown>,
  original?: string[],
) {
  const request = rec.scope === undefined ? original : parseScope(rec.scope);
  const consent =
    rec.scopes === undefined ? (request ?? DEFAULT_SCOPE.split(" ")) : scopeList(rec.scopes);
  if (request === null || !consent) return [];
  const selected = (original ?? request ?? consent).filter(
    (s) => (!request || request.includes(s)) && consent.includes(s),
  );
  return allowedScopes(env, orgId, employeeId, creatorId, selected);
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

async function parseTokenBody(c: Ctx): Promise<Record<string, string> | null> {
  const ct = (c.req.header("content-type") ?? "").toLowerCase();
  if (ct.includes("application/x-www-form-urlencoded")) {
    try {
      const text = await c.req.text();
      const params = new URLSearchParams(text);
      const out: Record<string, string> = {};
      if (params.getAll("scope").length > 1) return null;
      for (const [k, v] of params.entries()) out[k] = v;
      return out;
    } catch {
      return null;
    }
  }
  try {
    const json: unknown = await c.req.json();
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
    refreshScopes?: string[];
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
  const accessScopesJson = JSON.stringify(params.scopes);
  const refreshScopesJson = JSON.stringify(params.refreshScopes ?? params.scopes);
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
      accessScopesJson,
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
      refreshScopesJson,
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
    return c.json({
      issuer: base,
      authorization_endpoint: `${base}/oauth/mcp/authorize`,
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

    let body: unknown;
    try {
      body = await c.req.json();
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
    // Keep the original request server-side. Reloads can repeat the same request,
    // but cannot overwrite its scope, redirect URI or expiry.
    const requestId = await pkceRequestId(clientId, codeChallenge);
    const pending = await c.env.DB.prepare(
      `INSERT INTO mcp_oauth_grants
         (id, grant_kind, client_id, code_hash, code_challenge, code_challenge_method,
          redirect_uri, scopes_json, status, expires_at, created_at)
       VALUES (?, 'auth_code', ?, ?, ?, 'S256', ?, ?, 'pending', ?, ?)
       ON CONFLICT(id) DO UPDATE SET id = excluded.id
       WHERE status = 'pending' AND redirect_uri = excluded.redirect_uri
         AND scopes_json = excluded.scopes_json AND expires_at > excluded.created_at`,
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
      )
      .run();
    if (pending.meta.changes !== 1) return c.json({ error: "invalid_request" }, 400);

    const webOrigin = (c.env.WEB_ORIGIN || originOf(c)).replace(/\/+$/, "");
    const consentUrl = new URL(`${webOrigin}/app/oauth/mcp/consent`);
    consentUrl.searchParams.set("client_id", client.client_id);
    consentUrl.searchParams.set("redirect_uri", redirectUri);
    consentUrl.searchParams.set("code_challenge", codeChallenge);
    consentUrl.searchParams.set("code_challenge_method", "S256");
    consentUrl.searchParams.set("scope", requested.join(" "));
    if (state) consentUrl.searchParams.set("state", state);
    return c.redirect(consentUrl.toString(), 302);
  });

  // M4: Consent UI client verification lookup (verifies client_id + exact redirect_uri).
  app.get("/oauth/mcp/client-info", async (c) => {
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
    return c.json({
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uri: redirectUri,
    });
  });

  // OAuth 2.1 PKCE S256 Authorization Approval / Denial (authenticated by human session)
  app.post("/oauth/mcp/authorize", async (c) => {
    const auth = c.req.header("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!/^hum_[0-9a-f]{64}$/.test(token)) {
      return c.json(
        { error: "access_denied", error_description: "Human session is required." },
        401,
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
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

    const client = await c.env.DB.prepare(
      `SELECT client_id, redirect_uris_json, expires_at FROM mcp_oauth_clients WHERE client_id = ?`,
    )
      .bind(clientId)
      .first<{ client_id: string; redirect_uris_json: string; expires_at: string | null }>();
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
      (decision === "approve" && !isId(employeeId, "emp")) ||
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

    const orgStub = c.env.ORGANIZATION.getByName(`org:${orgId}`);
    const verified = await orgStub.verifyHumanSession({
      orgId,
      token,
    });
    if (verified.decision !== "ALLOW" || !verified.userId) {
      return c.json(
        { error: "access_denied", error_description: "Human session is invalid." },
        401,
      );
    }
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

    const pending = await c.env.DB.prepare(
      `SELECT status, redirect_uri, scopes_json, expires_at FROM mcp_oauth_grants WHERE id = ? AND grant_kind = 'auth_code'`,
    )
      .bind(requestId)
      .first<{ status: string; redirect_uri: string; scopes_json: string; expires_at: string }>();
    if (
      pending &&
      (pending.status !== "pending" ||
        pending.redirect_uri !== redirectUri ||
        pending.expires_at <= nowIso)
    ) {
      return c.json({ error: "invalid_grant" }, 400);
    }
    const original = pending ? storedScopes(pending.scopes_json) : undefined;
    if (original === null) return c.json({ error: "invalid_grant" }, 400);
    const scopes = await consentScopes(c.env, orgId, employeeId, verified.userId, rec, original);
    if (!scopes) return c.json({ error: "access_denied" }, 403);
    if (!scopes.length) return invalidScope(c);

    const rawCode = `kmr_code_${randomHex(24)}`;
    const codeHash = await sha256Hex(rawCode);
    const expiresAt = new Date(Date.now() + AUTH_CODE_TTL_SEC * 1000).toISOString();

    // Preserve direct authenticated POST approvals. A pending GET must be
    // approved exactly once and cannot race a direct approval for this challenge.
    const approval = pending
      ? await c.env.DB.prepare(
          `UPDATE mcp_oauth_grants SET org_id = ?, actor_type = 'employee', actor_id = ?,
             code_hash = ?, scopes_json = ?, status = 'approved', expires_at = ?, created_by_user_id = ?
           WHERE id = ? AND status = 'pending' AND expires_at > ?`,
        )
          .bind(
            orgId,
            employeeId,
            codeHash,
            JSON.stringify(scopes),
            expiresAt,
            verified.userId,
            requestId,
            nowIso,
          )
          .run()
      : await c.env.DB.prepare(
          `INSERT INTO mcp_oauth_grants
             (id, grant_kind, client_id, org_id, actor_type, actor_id, code_hash,
              code_challenge, code_challenge_method, redirect_uri, scopes_json, status, expires_at, created_at, created_by_user_id)
           VALUES (?, 'auth_code', ?, ?, 'employee', ?, ?, ?, 'S256', ?, ?, 'approved', ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        )
          .bind(
            requestId,
            clientId,
            orgId,
            employeeId,
            codeHash,
            codeChallenge,
            redirectUri,
            JSON.stringify(scopes),
            expiresAt,
            nowIso,
            verified.userId,
          )
          .run();
    if (approval.meta.changes !== 1) return c.json({ error: "invalid_grant" }, 400);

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
    });
  });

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
    let body: unknown;
    try {
      body = await c.req.json();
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
                scopes_json, status, expires_at, created_by_user_id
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
      return c.json(pair);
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
      const refreshScopes =
        body.scope === undefined ? scopes : await tokenScopes(c.env, row, undefined, true);
      if (refreshScopes === "invalid_scope" || !refreshScopes?.length) {
        return c.json({ error: "invalid_grant" }, 400);
      }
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
        refreshScopes,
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
