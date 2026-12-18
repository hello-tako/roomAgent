import { createId, isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { resolveHttpPrincipal } from "./http-principal";
import { isUltraFlagEnabled } from "./ultra-flags";
import { isV7GatewayEnabled } from "./v7-flag";
import {
  isDpopTaskTokenAuthorization,
  tryResolveDpopTaskTokenPrincipal,
  type DpopTaskTokenBinding,
} from "./v10-protocol-mesh";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export type GatewayTokenKind = "bot_pat" | "oauth_access" | "oauth_refresh";

const TOKEN_KIND_PREFIX: Record<GatewayTokenKind, string> = {
  bot_pat: "kmr_bot_",
  oauth_access: "kmr_at_",
  oauth_refresh: "kmr_rt_",
};

const BOT_PAT_RE = /^kmr_bot_[0-9a-f]{64}$/;
const OAUTH_ACCESS_RE = /^kmr_at_[0-9a-f]{64}$/;
const OAUTH_REFRESH_RE = /^kmr_rt_[0-9a-f]{64}$/;

export function isGatewayBearerToken(token: string): boolean {
  return BOT_PAT_RE.test(token) || OAUTH_ACCESS_RE.test(token);
}

export function isGatewayRefreshToken(token: string): boolean {
  return OAUTH_REFRESH_RE.test(token);
}

export function randomHex(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function generateGatewayToken(kind: GatewayTokenKind): Promise<{
  raw: string;
  prefix: string;
  hash: string;
}> {
  const secret = randomHex(32);
  const raw = `${TOKEN_KIND_PREFIX[kind]}${secret}`;
  const prefix = raw.slice(0, 16);
  const hash = await sha256Hex(raw);
  return { raw, prefix, hash };
}

export interface GatewayPrincipal {
  decision: "ALLOW";
  orgId: string;
  actorType: "human" | "employee";
  actorId: string;
  displayName: string;
  tokenId: string;
  tokenKind: "bot_pat" | "oauth_access" | "dpop_ephemeral_task";
  roomId: string | null;
  roles: string[];
  permissions: Set<string>;
  scopes: string[];
  dpopBinding?: DpopTaskTokenBinding;
}

export type TokenRoomScopeResult =
  { ok: true } | { ok: false; status: 403; code: "TOKEN_ROOM_SCOPE_MISMATCH"; message: string };

/** Enforces that a room-pinned gateway token can only access its bound room. */
export function assertTokenRoomScope(
  tokenRoomId: string | null | undefined,
  requestedRoomId: string | null | undefined,
): TokenRoomScopeResult {
  const pinned = typeof tokenRoomId === "string" ? tokenRoomId.trim() : "";
  const requested = typeof requestedRoomId === "string" ? requestedRoomId.trim() : "";
  if (pinned.length > 0 && requested.length > 0 && pinned !== requested) {
    return {
      ok: false,
      status: 403,
      code: "TOKEN_ROOM_SCOPE_MISMATCH",
      message: "Token is scoped to a different room.",
    };
  }
  return { ok: true };
}

/** Looks up the nullable room_id scope column for a gateway_tokens record. */
export async function getTokenRoomScope(
  db: D1Database,
  orgId: string,
  tokenRecordId: string | null | undefined,
): Promise<string | null> {
  if (!tokenRecordId || !isId(orgId, "org")) return null;
  const row = await db
    .prepare(`SELECT room_id FROM gateway_tokens WHERE org_id = ? AND id = ? LIMIT 1`)
    .bind(orgId, tokenRecordId)
    .first<{ room_id: string | null }>();
  return row?.room_id && row.room_id.trim().length > 0 ? row.room_id.trim() : null;
}

export interface GatewayDeny {
  decision: "DENY";
  reason: string;
}

export interface ResolveGatewayPrincipalOptions {
  allowWhenV7Disabled?: boolean;
  request?: Request;
  dpopHeader?: string | null;
  method?: string;
  url?: string;
  roomId?: string;
  taskId?: string;
  targetPaths?: string[];
}

export async function resolveGatewayPrincipal(
  env: Env,
  authorization: string | undefined,
  requestedOrgId?: string,
  requiredScope?: string,
  options?: ResolveGatewayPrincipalOptions,
): Promise<GatewayPrincipal | GatewayDeny> {
  if (
    !options?.allowWhenV7Disabled &&
    !isV7GatewayEnabled(env) &&
    !isUltraFlagEnabled(env, "V10_PROTOCOL_MESH_ENABLED")
  ) {
    return { decision: "DENY", reason: "FEATURE_DISABLED" };
  }
  if (isDpopTaskTokenAuthorization(authorization)) {
    const req =
      options?.request ??
      (options?.method && options?.url
        ? new Request(options.url, {
            method: options.method,
            headers: {
              authorization: authorization!,
              ...(options.dpopHeader ? { dpop: options.dpopHeader } : {}),
            },
          })
        : null);
    if (!req) {
      return { decision: "DENY", reason: "DPOP_PROOF_INVALID" };
    }
    const dpop = await tryResolveDpopTaskTokenPrincipal(env, req, {
      requestedOrgId,
      requestedRoomId: options?.roomId,
      requestedTaskId: options?.taskId,
      requiredScope,
      targetPaths: options?.targetPaths,
    });
    if (dpop !== null) {
      if (dpop.decision !== "ALLOW") {
        return { decision: "DENY", reason: dpop.reason };
      }
      return {
        decision: "ALLOW",
        orgId: dpop.orgId,
        actorType: "employee",
        actorId: dpop.actorId,
        displayName: dpop.displayName,
        tokenId: dpop.tokenId,
        tokenKind: "dpop_ephemeral_task",
        roomId: dpop.binding.roomId ?? null,
        roles: dpop.roles,
        permissions: dpop.permissions,
        scopes: dpop.scopes,
        dpopBinding: dpop.binding,
      };
    }
  }
  if (!options?.allowWhenV7Disabled && !isV7GatewayEnabled(env)) {
    return { decision: "DENY", reason: "FEATURE_DISABLED" };
  }
  const raw = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!isGatewayBearerToken(raw)) {
    return { decision: "DENY", reason: "SESSION_INVALID" };
  }

  const hash = await sha256Hex(raw);
  const row = await env.DB.prepare(
    `SELECT t.id, t.org_id, t.actor_type, t.actor_id, t.token_kind, t.scopes_json,
            t.room_id, t.expires_at, t.revoked_at, o.status AS org_status, r.status AS room_status
     FROM gateway_tokens t
     JOIN organizations o ON o.id = t.org_id
     LEFT JOIN rooms r ON r.org_id = t.org_id AND r.id = t.room_id
     WHERE t.token_hash = ? AND t.token_kind IN ('bot_pat', 'oauth_access')`,
  )
    .bind(hash)
    .first<{
      id: string;
      org_id: string;
      actor_type: "human" | "employee";
      actor_id: string;
      token_kind: "bot_pat" | "oauth_access";
      scopes_json: string;
      room_id: string | null;
      expires_at: string | null;
      revoked_at: string | null;
      org_status: string;
      room_status: string | null;
    }>();

  if (
    !row ||
    row.revoked_at ||
    row.org_status !== "active" ||
    (row.room_id && row.room_status !== "active")
  ) {
    return { decision: "DENY", reason: "SESSION_INVALID" };
  }

  const nowIso = new Date().toISOString();
  if (row.expires_at && row.expires_at <= nowIso) {
    return { decision: "DENY", reason: "SESSION_EXPIRED" };
  }

  if (requestedOrgId && row.org_id !== requestedOrgId) {
    return { decision: "DENY", reason: "TENANT_BOUNDARY" };
  }

  let displayName: string;
  if (row.actor_type === "employee") {
    const emp = await env.DB.prepare(
      `SELECT display_name, status FROM employees WHERE org_id = ? AND id = ?`,
    )
      .bind(row.org_id, row.actor_id)
      .first<{ display_name: string; status: string }>();
    if (!emp || emp.status !== "active") {
      return { decision: "DENY", reason: "SUSPENDED_AGENT_DENY" };
    }
    displayName = emp.display_name;
  } else {
    const human = await env.DB.prepare(`SELECT display_name FROM human_users WHERE id = ?`)
      .bind(row.actor_id)
      .first<{ display_name: string }>();
    if (!human) {
      return { decision: "DENY", reason: "SESSION_INVALID" };
    }
    displayName = human.display_name;
  }

  const described = await env.ORGANIZATION.getByName(`org:${row.org_id}`).describeActor({
    orgId: row.org_id,
    actorType: row.actor_type,
    actorId: row.actor_id,
  });
  if (described.decision !== "ALLOW") {
    return { decision: "DENY", reason: described.reason || "SESSION_INVALID" };
  }

  let tokenScopes: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.scopes_json);
    if (Array.isArray(parsed)) {
      tokenScopes = parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    tokenScopes = [];
  }

  const heldPermissions = new Set<string>(described.permissions);
  const effectivePermissions = new Set<string>();
  if (row.token_kind === "bot_pat" && tokenScopes.includes("*")) {
    for (const perm of heldPermissions) {
      effectivePermissions.add(perm);
    }
  } else {
    for (const scope of tokenScopes) {
      if (heldPermissions.has(scope)) {
        effectivePermissions.add(scope);
      }
    }
  }

  if (requiredScope && !effectivePermissions.has(requiredScope)) {
    return { decision: "DENY", reason: "NO_SCOPE" };
  }

  const tokenRoomId = row.room_id && row.room_id.trim().length > 0 ? row.room_id.trim() : null;
  if (options?.roomId !== undefined) {
    const roomCheck = assertTokenRoomScope(tokenRoomId, options.roomId);
    if (!roomCheck.ok) {
      return { decision: "DENY", reason: roomCheck.code };
    }
  }

  // Best-effort last_used_at stamp without failing auth on transient write errors.
  await env.DB.prepare(`UPDATE gateway_tokens SET last_used_at = ? WHERE id = ?`)
    .bind(nowIso, row.id)
    .run()
    .catch(() => {});

  return {
    decision: "ALLOW",
    orgId: row.org_id,
    actorType: row.actor_type,
    actorId: row.actor_id,
    displayName,
    tokenId: row.id,
    tokenKind: row.token_kind,
    roomId: tokenRoomId,
    roles: described.roles,
    permissions: effectivePermissions,
    scopes: [...effectivePermissions].sort(),
  };
}

async function requireHumanForTokens(
  c: Ctx,
  permission: string,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  const requestId = c.get("requestId");
  if (!isId(orgId, "org")) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Organization was not found.",
            request_id: requestId,
          },
        },
        404,
      ),
    };
  }
  const auth = c.req.header("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const cookieHeader = c.req.header("cookie");
  if (auth.trim() ? !/^hum_[0-9a-f]{64}$/.test(token) : !cookieHeader) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Human session is required.",
            request_id: requestId,
          },
        },
        401,
      ),
    };
  }
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    token ? auth : undefined,
    undefined,
    permission,
    {
      cookieHeader,
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId) {
    if (principal.reason === "CSRF_INVALID") {
      return {
        ok: false,
        response: c.json(
          {
            error: {
              code: "CSRF_INVALID",
              message: "Valid CSRF double-submit token is required.",
              request_id: requestId,
            },
          },
          403,
        ),
      };
    }
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Human session is not valid.",
            request_id: requestId,
          },
        },
        401,
      ),
    };
  }
  const authz = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: "human",
    actorId: principal.actorId,
    action: permission,
    resourceType: "organization",
    resourceId: orgId,
  });
  if (authz.decision !== "ALLOW") {
    return {
      ok: false,
      response: c.json(
        { error: { code: authz.reason, message: "Permission denied.", request_id: requestId } },
        authz.reason === "TENANT_BOUNDARY" ? 404 : 403,
      ),
    };
  }
  return { ok: true, orgId, userId: principal.actorId };
}

export function registerGatewayTokenRoutes(app: ApiApp): void {
  app.post("/orgs/:orgId/tokens", async (c) => {
    const actor = await requireHumanForTokens(c, "runtime.bind");
    if (!actor.ok) return actor.response;
    const requestId = c.get("requestId");

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid JSON body.", request_id: requestId } },
        400,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Invalid request body.", request_id: requestId },
        },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
    const employeeId = typeof rec.employee_id === "string" ? rec.employee_id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim().slice(0, 80) : "Bot PAT";
    const expiresInDays =
      rec.expires_in_days === undefined || rec.expires_in_days === null
        ? 90
        : Number(rec.expires_in_days);

    let roomId: string | null = null;
    if (rec.room_id !== undefined && rec.room_id !== null && rec.room_id !== "") {
      if (typeof rec.room_id !== "string" || !isId(rec.room_id.trim(), "room")) {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "Invalid room_id.",
              request_id: requestId,
            },
          },
          400,
        );
      }
      roomId = rec.room_id.trim();
    }

    if (!isId(employeeId, "emp")) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Valid employee_id is required.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "expires_in_days must be an integer between 1 and 365.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const emp = await c.env.DB.prepare(
      `SELECT id, status FROM employees WHERE org_id = ? AND id = ?`,
    )
      .bind(actor.orgId, employeeId)
      .first<{ id: string; status: string }>();
    if (!emp) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Employee was not found.", request_id: requestId } },
        404,
      );
    }
    if (emp.status !== "active") {
      return c.json(
        {
          error: {
            code: "SUSPENDED_AGENT_DENY",
            message: "Employee is suspended.",
            request_id: requestId,
          },
        },
        403,
      );
    }

    if (roomId !== null) {
      const room = await c.env.DB.prepare(
        `SELECT id FROM rooms WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(actor.orgId, roomId)
        .first<{ id: string }>();
      if (!room) {
        return c.json(
          { error: { code: "NOT_FOUND", message: "Room was not found.", request_id: requestId } },
          404,
        );
      }
    }

    const orgStub = c.env.ORGANIZATION.getByName(`org:${actor.orgId}`);
    const [described, creatorDescribed, orgRow] = await Promise.all([
      orgStub.describeActor({
        orgId: actor.orgId,
        actorType: "employee",
        actorId: employeeId,
      }),
      orgStub.describeActor({
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.userId,
      }),
      c.env.DB.prepare(`SELECT created_by_user_id FROM organizations WHERE id = ?`)
        .bind(actor.orgId)
        .first<{ created_by_user_id: string }>(),
    ]);
    if (described.decision !== "ALLOW" || creatorDescribed.decision !== "ALLOW") {
      return c.json(
        {
          error: {
            code: "FORBIDDEN",
            message: "Employee cannot be granted tokens.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    const isPrimaryOwner = orgRow?.created_by_user_id === actor.userId;
    const creatorPerms = new Set<string>(creatorDescribed.permissions);
    // M1: Effective scopes = employee permissions ∩ creator permissions (override.security primary-owner only).
    const allowed = new Set<string>(
      described.permissions.filter(
        (p) => creatorPerms.has(p) && (p !== "override.security" || isPrimaryOwner),
      ),
    );

    let scopes: string[];
    if (rec.scopes === undefined) {
      scopes = [...allowed].sort();
    } else if (
      Array.isArray(rec.scopes) &&
      rec.scopes.length > 0 &&
      rec.scopes.every((s) => typeof s === "string" && s.length > 0 && s.length <= 64)
    ) {
      scopes = [...new Set(rec.scopes as string[])];
      if (scopes.some((s) => !allowed.has(s))) {
        return c.json(
          {
            error: {
              code: "NO_PERMISSION",
              message:
                "Requested scopes exceed the intersection of employee and creator permissions.",
              request_id: requestId,
            },
          },
          403,
        );
      }
    } else {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "scopes must be a non-empty string array.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const generated = await generateGatewayToken("bot_pat");
    const tokenId = createId("tok");
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + expiresInDays * 86_400_000).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, name, expires_at, created_at, created_by_user_id, room_id)
       VALUES (?, ?, 'employee', ?, 'bot_pat', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        tokenId,
        actor.orgId,
        employeeId,
        generated.prefix,
        generated.hash,
        JSON.stringify(scopes),
        name,
        expiresAt,
        createdAt,
        actor.userId,
        roomId,
      )
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.userId,
      category: "token.issue",
      action: "gateway_token.issue",
      targetType: "token",
      targetId: tokenId,
      metadata: {
        employee_id: employeeId,
        scope_count: scopes.length,
        ...(roomId ? { room_id: roomId } : {}),
      },
    });

    c.header("cache-control", "no-store");
    return c.json(
      {
        id: tokenId,
        employee_id: employeeId,
        name,
        room_id: roomId,
        token: generated.raw,
        token_prefix: generated.prefix,
        scopes,
        expires_at: expiresAt,
        created_at: createdAt,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/tokens", async (c) => {
    const actor = await requireHumanForTokens(c, "runtime.bind");
    if (!actor.ok) return actor.response;

    const rows = await c.env.DB.prepare(
      `SELECT id, actor_type, actor_id, token_kind, token_prefix, scopes_json,
              room_id, name, expires_at, revoked_at, last_used_at, created_at
       FROM gateway_tokens
       WHERE org_id = ?
       ORDER BY created_at DESC
       LIMIT 100`,
    )
      .bind(actor.orgId)
      .all<{
        id: string;
        actor_type: string;
        actor_id: string;
        token_kind: string;
        token_prefix: string;
        scopes_json: string;
        room_id: string | null;
        name: string;
        expires_at: string | null;
        revoked_at: string | null;
        last_used_at: string | null;
        created_at: string;
      }>();

    return c.json({
      tokens: rows.results.map((r) => ({
        id: r.id,
        actor_type: r.actor_type,
        actor_id: r.actor_id,
        token_kind: r.token_kind,
        token_prefix: r.token_prefix,
        scopes: JSON.parse(r.scopes_json) as string[],
        room_id: r.room_id ?? null,
        name: r.name,
        expires_at: r.expires_at,
        revoked_at: r.revoked_at,
        last_used_at: r.last_used_at,
        created_at: r.created_at,
      })),
    });
  });

  app.delete("/orgs/:orgId/tokens/:tokenId", async (c) => {
    const actor = await requireHumanForTokens(c, "runtime.revoke");
    if (!actor.ok) return actor.response;
    const requestId = c.get("requestId");
    const tokenId = c.req.param("tokenId");
    if (!isId(tokenId, "tok")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Token was not found.", request_id: requestId } },
        404,
      );
    }
    const now = new Date().toISOString();
    const res = await c.env.DB.prepare(
      `UPDATE gateway_tokens SET revoked_at = ? WHERE org_id = ? AND id = ? AND revoked_at IS NULL`,
    )
      .bind(now, actor.orgId, tokenId)
      .run();
    if (res.meta.changes !== 1) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Active token was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.userId,
      category: "token.revoke",
      action: "gateway_token.revoke",
      targetType: "token",
      targetId: tokenId,
    });
    return c.json({ id: tokenId, revoked: true, revoked_at: now });
  });
}
