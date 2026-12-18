import { createId, isId } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import {
  assertTokenRoomScope,
  randomHex,
  resolveGatewayPrincipal,
  type GatewayPrincipal,
} from "./gateway-auth";
import { resolveHumanCookieSession } from "./http-principal";
import { controls } from "./platform-control";
import { readJsonObj } from "./push-queue";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import {
  isSpeculativeBranchRoom,
  recordSpeculativeShadowOutbound,
} from "./v10-time-travel-branching";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import * as w7TeamEnterpriseGrowth from "./w7-team-enterprise-growth";
import { enforceW7RoomRbacIfEnabled, resolveW7HumanRole } from "./w7-team-enterprise-growth";
import {
  fetchWithTimeout,
  protectSigningSecret,
  resolveAndAssertSafeWebhookUrl,
  revealSigningSecret,
  signWebhookPayload,
  WebhookKeyMissingError,
} from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
export type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export interface W5PublicApiOptions {
  webhookFetcher?: typeof fetch;
  dnsFetcher?: typeof fetch;
}

function getEncryptionKey(env: Env): string {
  const raw = (env as Env & { WEBHOOK_ENCRYPTION_KEY?: string }).WEBHOOK_ENCRYPTION_KEY;
  return typeof raw === "string" ? raw.trim() : "";
}

async function encryptSecretStrict(env: Env, plaintext: string): Promise<string> {
  if (getEncryptionKey(env).length < 16) {
    throw new WebhookKeyMissingError();
  }
  const encrypted = await protectSigningSecret(env, plaintext);
  if (!encrypted.startsWith("enc:v1:")) {
    throw new WebhookKeyMissingError();
  }
  return encrypted;
}

async function decryptSecretStrict(env: Env, stored: string): Promise<string> {
  if (getEncryptionKey(env).length < 16) {
    throw new WebhookKeyMissingError();
  }
  return revealSigningSecret(env, stored);
}

const DEFAULT_WEBHOOK_EVENTS = ["room.message", "task.updated"] as const;
const EVENT_NAME_RE = /^[a-z0-9_.*-]{1,64}$/;
const MAX_WEBHOOK_EVENTS = 20;
const OUTBOUND_TEST_TIMEOUT_MS = 5_000;

interface WebhookRow {
  id: string;
  org_id: string;
  name: string;
  target_url: string;
  secret_enc: string;
  secret_hint: string;
  events_json: string;
  status: "active" | "paused";
  created_by: string;
  created_at: string;
  updated_at: string;
}

function apiErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 502 | 503,
  code: string,
  message: string,
): Response {
  return c.json(
    {
      error: {
        code,
        message,
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

function denyGateway(c: Ctx, reason: string): Response {
  if (reason === "NO_SCOPE") {
    c.header("www-authenticate", 'Bearer error="insufficient_scope"');
    return apiErr(c, 403, "insufficient_scope", "Token lacks the required scope.");
  }
  const status =
    reason === "NOT_FOUND" || reason === "TENANT_BOUNDARY"
      ? 404
      : reason === "NO_PERMISSION" ||
          reason === "SUSPENDED_AGENT_DENY" ||
          reason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
          reason === "SCOPE_ATTENUATED_DENIED"
        ? 403
        : 401;
  return apiErr(
    c,
    status,
    reason,
    status === 404
      ? "Resource was not found."
      : status === 403
        ? "Token lacks required scope or principal is suspended."
        : "Valid gateway bearer token is required.",
  );
}

function hasAnyWebhookScope(principal: GatewayPrincipal): boolean {
  return (
    principal.permissions.has("organization.policy.manage") ||
    principal.permissions.has("runtime.bind")
  );
}

async function isW7OrgAbuseLocked(db: D1Database, orgId: string): Promise<boolean> {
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

async function resolvePublicApiGatewayPrincipal(c: Ctx, requiredScope: string | undefined) {
  const auth = c.req.header("authorization");
  const primary = await resolveGatewayPrincipal(c.env, auth, undefined, requiredScope, {
    allowWhenV7Disabled: true,
    request: c.req.raw,
  });
  if (
    primary.decision === "DENY" &&
    primary.reason === "NO_SCOPE" &&
    requiredScope === "task.create" &&
    isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")
  ) {
    const base = await resolveGatewayPrincipal(c.env, auth, undefined, undefined, {
      allowWhenV7Disabled: true,
      request: c.req.raw,
    });
    if (base.decision === "ALLOW" && base.actorType === "human") {
      const w7Role = await resolveW7HumanRole(c.env, base.orgId, base.actorId);
      if (w7Role.active && w7Role.role === "guest") {
        const tokRow = await c.env.DB.prepare(
          `SELECT token_kind, scopes_json FROM gateway_tokens WHERE id = ? LIMIT 1`,
        )
          .bind(base.tokenId)
          .first<{ token_kind: string; scopes_json: string }>();
        if (tokRow) {
          let tokenScopes: string[] = [];
          try {
            const parsed: unknown = JSON.parse(tokRow.scopes_json);
            if (Array.isArray(parsed)) {
              tokenScopes = parsed.filter((s): s is string => typeof s === "string");
            }
          } catch {
            tokenScopes = [];
          }
          if (
            tokenScopes.includes(requiredScope) ||
            (tokRow.token_kind === "bot_pat" && tokenScopes.includes("*"))
          ) {
            return base;
          }
        }
      }
    }
  }
  return primary;
}

type WebhookActorResult =
  | { ok: true; orgId: string; actorType: "human" | "employee"; actorId: string }
  | { ok: false; response: Response };

async function resolveWebhookActor(c: Ctx, orgIdHint?: string | null): Promise<WebhookActorResult> {
  const auth = c.req.header("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const cookieHeader = c.req.header("cookie");

  if (/^hum_[0-9a-f]{64}$/.test(bearer) || (!bearer && cookieHeader)) {
    const orgId = typeof orgIdHint === "string" ? orgIdHint.trim() : "";
    if (!isId(orgId, "org")) {
      return {
        ok: false,
        response: apiErr(c, 400, "INVALID_INPUT", "Valid org_id is required with a human session."),
      };
    }
    const stub = c.env.ORGANIZATION.getByName(`org:${orgId}`);
    let humanUserId: string | null = null;
    if (bearer) {
      const verified = await stub.verifyHumanSession({ orgId, token: bearer });
      if (verified.decision === "ALLOW" && verified.userId) {
        humanUserId = verified.userId;
      }
    } else {
      const cookieRes = await resolveHumanCookieSession(c.env, orgId, {
        cookieHeader,
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token"),
        request: c.req.raw,
      });
      if (cookieRes.decision === "ALLOW" && cookieRes.actorId) {
        humanUserId = cookieRes.actorId;
      }
    }
    if (!humanUserId) {
      return {
        ok: false,
        response: apiErr(c, 401, "SESSION_INVALID", "Human session is not valid."),
      };
    }
    if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
      const w7Role = await resolveW7HumanRole(c.env, orgId, humanUserId);
      if (!w7Role.active || (w7Role.role !== "owner" && w7Role.role !== "admin")) {
        return {
          ok: false,
          response: apiErr(
            c,
            403,
            w7Role.role === "billing" ? "BILLING_ROLE_RESTRICTED" : "NO_PERMISSION",
            "Manager permission is required.",
          ),
        };
      }
    }
    const authz = await stub.authorize({
      orgId,
      actorType: "human",
      actorId: humanUserId,
      action: "organization.policy.manage",
      resourceType: "organization",
      resourceId: orgId,
    });
    if (authz.decision !== "ALLOW") {
      return {
        ok: false,
        response: apiErr(c, 403, authz.reason, "Manager permission is required."),
      };
    }
    return { ok: true, orgId, actorType: "human", actorId: humanUserId };
  }

  const principal = await resolveGatewayPrincipal(c.env, auth, undefined, undefined, {
    allowWhenV7Disabled: true,
    request: c.req.raw,
  });
  if (principal.decision !== "ALLOW") {
    return { ok: false, response: denyGateway(c, principal.reason) };
  }
  if (principal.dpopBinding) {
    return { ok: false, response: denyGateway(c, "SCOPE_ATTENUATED_DENIED") };
  }
  if (principal.roomId) {
    return { ok: false, response: denyGateway(c, "TOKEN_ROOM_SCOPE_MISMATCH") };
  }
  if (!hasAnyWebhookScope(principal)) {
    return { ok: false, response: denyGateway(c, "NO_SCOPE") };
  }
  if (principal.actorType === "human" && isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(c.env, principal.orgId, principal.actorId);
    if (!w7Role.active || (w7Role.role !== "owner" && w7Role.role !== "admin")) {
      return {
        ok: false,
        response: apiErr(
          c,
          403,
          w7Role.role === "billing" ? "BILLING_ROLE_RESTRICTED" : "NO_PERMISSION",
          "Manager permission is required.",
        ),
      };
    }
  }
  return {
    ok: true,
    orgId: principal.orgId,
    actorType: principal.actorType,
    actorId: principal.actorId,
  };
}

function maskSecretHint(secret: string): string {
  if (secret.length <= 8) return "****";
  return `${secret.slice(0, 6)}...${secret.slice(-4)}`;
}

function parseEventsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
  } catch {
    // Fallback to empty array if stored JSON is malformed.
  }
  return [];
}

function serializeWebhook(row: WebhookRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    name: row.name,
    target_url: row.target_url,
    secret_hint: row.secret_hint,
    events: parseEventsJson(row.events_json),
    status: row.status,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

let scopedTestOptions: W5PublicApiOptions | undefined;

/** Scoped test helper allowing HTTP and queue fanout tests to intercept outbound W5 webhooks cleanly. */
export async function withW5WebhookTestFetchers<T>(
  options: W5PublicApiOptions,
  run: () => Promise<T>,
): Promise<T> {
  const previous = scopedTestOptions;
  scopedTestOptions = options;
  try {
    return await run();
  } finally {
    scopedTestOptions = previous;
  }
}

function matchesWebhookEvent(subscribed: string[], eventType: string): boolean {
  for (const pattern of subscribed) {
    if (pattern === "*" || pattern === eventType) {
      return true;
    }
    if (
      pattern === "room.message" &&
      (eventType === "room.message" ||
        eventType === "room.message.created" ||
        eventType === "message.created")
    ) {
      return true;
    }
    if (
      pattern === "task.updated" &&
      (eventType === "task.updated" || eventType.startsWith("task."))
    ) {
      return true;
    }
    if (pattern.endsWith(".*") && eventType.startsWith(pattern.slice(0, -1))) {
      return true;
    }
  }
  return false;
}

/** Dispatches signed W5 Public API v1 webhooks for matching organization subscriptions. */
export async function dispatchW5PublicApiWebhooks(
  env: Env,
  orgId: string,
  eventType: string,
  payload: Record<string, unknown>,
  options?: W5PublicApiOptions,
): Promise<number> {
  if (!isUltraFlagEnabled(env, "W5_PUBLIC_API_SDK_ENABLED") || !isId(orgId, "org")) {
    return 0;
  }

  const rows = await env.DB.prepare(
    `SELECT w.id, w.org_id, w.name, w.target_url, w.secret_enc, w.events_json
     FROM w5_public_api_webhooks w
     JOIN organizations o ON o.id = w.org_id
     WHERE w.org_id = ? AND w.status = 'active' AND o.status = 'active'
     ORDER BY w.created_at ASC
     LIMIT 50`,
  )
    .bind(orgId)
    .all<Pick<WebhookRow, "id" | "org_id" | "name" | "target_url" | "secret_enc" | "events_json">>()
    .catch(() => ({ results: [] }));

  const matching = rows.results.filter((row) =>
    matchesWebhookEvent(parseEventsJson(row.events_json), eventType),
  );
  if (matching.length === 0) {
    return 0;
  }

  const orgControls = await controls(env.DB, orgId).catch(() => ({
    locked: 0,
    signup: 1,
    memory: 1,
    dag: 1,
  }));
  if (orgControls.locked || (await isW7OrgAbuseLocked(env.DB, orgId))) {
    return 0;
  }

  const rawRoomId = typeof payload.room_id === "string" ? payload.room_id.trim() : "";
  if (
    rawRoomId &&
    isId(rawRoomId, "room") &&
    isUltraFlagEnabled(env, "V10_TIME_TRAVEL_BRANCHING_ENABLED") &&
    (await isSpeculativeBranchRoom(env.DB, orgId, rawRoomId))
  ) {
    for (const row of matching) {
      let target: string | null = null;
      try {
        const parsed = new URL(row.target_url);
        target = `${parsed.origin}${parsed.pathname}`;
      } catch {
        // Leave target null if stored target_url is not a valid URL.
      }
      await recordSpeculativeShadowOutbound(env.DB, orgId, rawRoomId, {
        connector: "w5_public_api_webhook",
        action: eventType,
        target,
        actor_id: typeof payload.actor_id === "string" ? payload.actor_id : null,
        payload: {
          webhook_id: row.id,
          event_id: typeof payload.event_id === "string" ? payload.event_id : null,
          event_type: eventType,
          data: payload,
        },
      }).catch(() => {});
    }
    return 0;
  }

  const fetcher = options?.webhookFetcher ?? scopedTestOptions?.webhookFetcher ?? fetch;
  const dnsFetcher = options?.dnsFetcher ?? scopedTestOptions?.dnsFetcher ?? fetch;

  let delivered = 0;
  for (const row of matching) {
    try {
      const urlCheck = await resolveAndAssertSafeWebhookUrl(row.target_url, dnsFetcher);
      if (!urlCheck.ok) {
        continue;
      }
      const signingSecret = await decryptSecretStrict(env, row.secret_enc);
      const eventId =
        typeof payload.event_id === "string" && payload.event_id
          ? payload.event_id
          : createId("evt");
      const tsSec = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        id: eventId,
        type: eventType,
        org_id: orgId,
        webhook_id: row.id,
        occurred_at: new Date(tsSec * 1000).toISOString(),
        data: payload,
      });
      const signatureHeader = await signWebhookPayload(signingSecret, tsSec, rawBody);
      const response = await fetchWithTimeout(
        fetcher,
        urlCheck.url.toString(),
        {
          method: "POST",
          redirect: "manual",
          headers: {
            "content-type": "application/json",
            "x-kumiro-signature": signatureHeader,
            "x-kumiro-event": eventType,
            "x-kumiro-delivery": eventId,
          },
          body: rawBody,
        },
        OUTBOUND_TEST_TIMEOUT_MS,
      );
      if (response.ok) {
        delivered += 1;
      }
    } catch {
      // Isolate individual webhook errors so one failing endpoint never breaks event processing.
    }
  }

  return delivered;
}

async function verifyRoomTaskAccess(
  c: Ctx,
  principal: GatewayPrincipal,
  roomId: string,
  isWrite: boolean,
): Promise<Response | null> {
  const roomScope = assertTokenRoomScope(principal.roomId, roomId);
  if (!roomScope.ok) {
    return apiErr(c, 403, roomScope.code, roomScope.message);
  }
  if (!isId(roomId, "room")) {
    return apiErr(c, 404, "NOT_FOUND", "Room was not found.");
  }
  const row = await c.env.DB.prepare(
    `SELECT r.id,
            o.created_by_user_id AS primary_owner_id,
            rr.role AS room_role,
            EXISTS(
              SELECT 1 FROM room_memberships m
              WHERE m.org_id = r.org_id AND m.room_id = r.id
                AND m.employee_id = ? AND m.status = 'active'
            ) AS employee_joined,
            (
              SELECT h.role FROM organization_human_memberships h
              WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active'
              LIMIT 1
            ) AS human_org_role
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     LEFT JOIN room_roles rr
       ON rr.org_id = r.org_id AND rr.room_id = r.id
      AND rr.actor_type = ? AND rr.actor_id = ?
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
     LIMIT 1`,
  )
    .bind(
      principal.actorId,
      principal.actorId,
      principal.actorType,
      principal.actorId,
      principal.orgId,
      roomId,
    )
    .first<{
      id: string;
      primary_owner_id: string;
      room_role: string | null;
      employee_joined: number;
      human_org_role: string | null;
    }>();

  if (!row) {
    return apiErr(c, 404, "NOT_FOUND", "Room was not found.");
  }

  if (principal.actorType === "employee") {
    if (!row.employee_joined) {
      return apiErr(c, 403, "FORBIDDEN", "Agent is not an active member of this room.");
    }
    if (isWrite && row.room_role === "agent_readonly") {
      return apiErr(c, 403, "FORBIDDEN", "Read-only agents cannot create tasks in this room.");
    }
    return null;
  }

  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      principal.orgId,
      principal.actorId,
      roomId,
      isWrite ? "task.create" : "task.read",
    );
    if (!w7Rbac.allow) {
      return apiErr(c, 403, w7Rbac.reason, "W7 role policy forbids access to this room.");
    }
    const w7Role = await resolveW7HumanRole(c.env, principal.orgId, principal.actorId);
    if (w7Role.active && w7Role.role === "guest" && w7Role.roomScope.includes(roomId)) {
      return null;
    }
  }

  const isOrgOwner = principal.actorId === row.primary_owner_id || row.human_org_role === "owner";
  const hasActiveHumanRoomRole = Boolean(row.human_org_role && row.room_role);
  if (!isOrgOwner && !hasActiveHumanRoomRole) {
    return apiErr(c, 403, "FORBIDDEN", "Actor does not have access to this room.");
  }
  return null;
}

/** Builds the complete OpenAPI 3.1.0 specification for Kumiro Public API v1 & Marketplace. */
export function buildPublicOpenApiDocument(baseUrl: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Kumiro Public API",
      version: "1.0.0",
      description:
        "Kumiro Public API v1 for agent rooms, tasks, outgoing webhooks, and community marketplace extensions.",
    },
    servers: [{ url: baseUrl }],
    components: {
      securitySchemes: {
        BearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "kmr_bot_* | kmr_at_*",
          description: "Scoped Bot PAT (kmr_bot_*) or OAuth 2.1 access token (kmr_at_*).",
        },
      },
      schemas: {
        ApiError: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string" },
                message: { type: "string" },
                request_id: { type: "string" },
              },
            },
          },
        },
        StatusResponse: {
          type: "object",
          required: ["ok", "api_version", "org_id", "scopes"],
          properties: {
            ok: { type: "boolean" },
            api_version: { type: "string", const: "v1" },
            org_id: { type: "string" },
            scopes: { type: "array", items: { type: "string" } },
          },
        },
        PrincipalResponse: {
          type: "object",
          required: [
            "org_id",
            "actor_type",
            "actor_id",
            "display_name",
            "token_id",
            "token_kind",
            "roles",
            "scopes",
          ],
          properties: {
            org_id: { type: "string" },
            actor_type: { type: "string", enum: ["human", "employee"] },
            actor_id: { type: "string" },
            display_name: { type: "string" },
            token_id: { type: "string" },
            token_kind: { type: "string", enum: ["bot_pat", "oauth_access"] },
            roles: { type: "array", items: { type: "string" } },
            scopes: { type: "array", items: { type: "string" } },
          },
        },
        Room: {
          type: "object",
          required: ["id", "name", "status", "created_at"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            status: { type: "string" },
            created_at: { type: "string", format: "date-time" },
          },
        },
        CreateMessageRequest: {
          type: "object",
          required: ["text"],
          properties: {
            text: { type: "string", minLength: 1, maxLength: 2000 },
            reply_to_seq: { type: "integer", minimum: 1 },
            task_id: { type: "string" },
          },
        },
        RoomEvent: {
          type: "object",
          required: ["type", "event_id", "seq", "data"],
          properties: {
            type: { type: "string" },
            event_id: { type: "string" },
            seq: { type: "integer" },
            data: { type: "object", additionalProperties: true },
          },
        },
        ListRoomMessagesResponse: {
          type: "object",
          required: ["room_id", "events"],
          properties: {
            room_id: { type: "string" },
            events: { type: "array", items: { $ref: "#/components/schemas/RoomEvent" } },
          },
        },
        MessageResponse: {
          type: "object",
          required: ["room_id", "seq", "event_id", "duplicate"],
          properties: {
            room_id: { type: "string" },
            seq: { type: "integer" },
            event_id: { type: "string" },
            duplicate: { type: "boolean" },
          },
        },
        Task: {
          type: "object",
          required: ["id", "room_id", "title", "objective", "state", "updated_at"],
          properties: {
            id: { type: "string" },
            room_id: { type: ["string", "null"] },
            title: { type: "string" },
            objective: { type: "string" },
            state: { type: "string" },
            assignee_id: { type: ["string", "null"] },
            updated_at: { type: "string", format: "date-time" },
          },
        },
        CreateTaskRequest: {
          type: "object",
          required: ["title", "objective"],
          properties: {
            title: { type: "string", minLength: 1, maxLength: 120 },
            objective: { type: "string", minLength: 1, maxLength: 2000 },
            depends_on: { type: "array", items: { type: "string" } },
          },
        },
        CreateTaskResponse: {
          type: "object",
          required: ["task_id", "state", "duplicate"],
          properties: {
            task_id: { type: "string" },
            state: { type: "string" },
            duplicate: { type: "boolean" },
          },
        },
        WebhookSubscription: {
          type: "object",
          required: [
            "id",
            "org_id",
            "name",
            "target_url",
            "secret_hint",
            "events",
            "status",
            "created_by",
            "created_at",
            "updated_at",
          ],
          properties: {
            id: { type: "string" },
            org_id: { type: "string" },
            name: { type: "string" },
            target_url: { type: "string", format: "uri" },
            secret_hint: { type: "string" },
            events: { type: "array", items: { type: "string" } },
            status: { type: "string", enum: ["active", "paused"] },
            created_by: { type: "string" },
            created_at: { type: "string", format: "date-time" },
            updated_at: { type: "string", format: "date-time" },
          },
        },
        CreateWebhookRequest: {
          type: "object",
          required: ["name", "target_url"],
          properties: {
            org_id: { type: "string" },
            name: { type: "string", minLength: 1, maxLength: 80 },
            target_url: { type: "string", format: "uri" },
            events: { type: "array", items: { type: "string" } },
            secret: { type: "string", minLength: 16, maxLength: 256 },
          },
        },
        CreateWebhookResponse: {
          type: "object",
          required: ["webhook", "signing_secret"],
          properties: {
            webhook: { $ref: "#/components/schemas/WebhookSubscription" },
            signing_secret: { type: "string" },
          },
        },
        DeleteWebhookResponse: {
          type: "object",
          required: ["ok", "id", "deleted"],
          properties: {
            ok: { type: "boolean" },
            id: { type: "string" },
            deleted: { type: "boolean" },
          },
        },
        TestWebhookResponse: {
          type: "object",
          required: [
            "ok",
            "delivered",
            "webhook_id",
            "event_id",
            "status_code",
            "signature_header",
          ],
          properties: {
            ok: { type: "boolean" },
            delivered: { type: "boolean" },
            webhook_id: { type: "string" },
            event_id: { type: "string" },
            status_code: { type: "integer" },
            signature_header: { type: "string" },
          },
        },
        IndustryPackManifest: {
          type: "object",
          required: [
            "id",
            "version",
            "name",
            "category",
            "summary",
            "room_template",
            "suggested_roles",
            "tools",
            "approval_gates",
            "workflow_steps",
            "docs_md",
            "starter_prompts",
          ],
          properties: {
            id: { type: "string" },
            version: { type: "string" },
            name: { type: "string" },
            category: { type: "string" },
            summary: { type: "string" },
            room_template: { type: "object" },
            suggested_roles: { type: "array", items: { type: "object" } },
            tools: { type: "array", items: { type: "string" } },
            approval_gates: { type: "array", items: { type: "object" } },
            workflow_steps: { type: "array", items: { type: "object" } },
            docs_md: { type: "string" },
            starter_prompts: { type: "array", items: { type: "string" } },
          },
        },
        MarketplaceListing: {
          type: "object",
          required: [
            "id",
            "publisher_org_id",
            "slug",
            "kind",
            "name",
            "summary",
            "version",
            "moderation_status",
            "price_cents",
            "install_count",
            "rating_avg",
            "rating_count",
          ],
          properties: {
            id: { type: "string" },
            publisher_org_id: { type: "string" },
            slug: { type: "string" },
            kind: { type: "string", enum: ["agent", "pack"] },
            name: { type: "string" },
            summary: { type: "string" },
            version: { type: "string" },
            manifest: {
              anyOf: [
                { $ref: "#/components/schemas/IndustryPackManifest" },
                { type: "object", additionalProperties: true },
              ],
            },
            moderation_status: { type: "string", enum: ["pending", "approved", "rejected"] },
            moderation_note: { type: ["string", "null"] },
            price_cents: { type: "integer", minimum: 0 },
            revshare_bps: { type: "integer", minimum: 0, maximum: 10000 },
            install_count: { type: "integer", minimum: 0 },
            rating_avg: { type: "number" },
            rating_count: { type: "integer", minimum: 0 },
            installed: { type: "boolean" },
            created_at: { type: "string", format: "date-time" },
            updated_at: { type: "string", format: "date-time" },
          },
        },
        SubmitMarketplaceListingRequest: {
          type: "object",
          required: ["slug", "kind", "name", "summary", "version", "manifest"],
          properties: {
            slug: { type: "string", minLength: 3, maxLength: 61 },
            kind: { type: "string", enum: ["agent", "pack"] },
            name: { type: "string", minLength: 2, maxLength: 80 },
            summary: { type: "string", minLength: 10, maxLength: 400 },
            version: { type: "string" },
            manifest: {
              anyOf: [
                { $ref: "#/components/schemas/IndustryPackManifest" },
                { type: "object", additionalProperties: true },
              ],
            },
            price_cents: { type: "integer", minimum: 0, maximum: 10000000 },
            revshare_bps: { type: "integer", minimum: 0, maximum: 10000 },
          },
        },
        ModerateMarketplaceListingRequest: {
          type: "object",
          required: ["decision"],
          properties: {
            decision: { type: "string", enum: ["approved", "rejected"] },
            note: { type: "string", maxLength: 500 },
          },
        },
        ReviewMarketplaceListingRequest: {
          type: "object",
          required: ["rating"],
          properties: {
            rating: { type: "integer", minimum: 1, maximum: 5 },
            comment: { type: "string", maxLength: 2000 },
          },
        },
        InstallMarketplaceListingRequest: {
          type: "object",
          properties: {
            room_id: { type: "string" },
          },
        },
        MarketplaceReview: {
          type: "object",
          required: ["id", "listing_id", "reviewer_org_id", "reviewer_user_id", "rating"],
          properties: {
            id: { type: "string" },
            listing_id: { type: "string" },
            reviewer_org_id: { type: "string" },
            reviewer_user_id: { type: "string" },
            rating: { type: "integer", minimum: 1, maximum: 5 },
            comment: { type: "string" },
            created_at: { type: "string", format: "date-time" },
            updated_at: { type: "string", format: "date-time" },
          },
        },
        MarketplaceInstall: {
          type: "object",
          required: ["id", "listing_id", "org_id", "charged_cents", "status", "installed_at"],
          properties: {
            id: { type: "string" },
            listing_id: { type: "string" },
            org_id: { type: "string" },
            room_id: { type: ["string", "null"] },
            charged_cents: { type: "integer", minimum: 0 },
            status: { type: "string", enum: ["active", "uninstalled"] },
            installed_at: { type: "string", format: "date-time" },
          },
        },
      },
    },
    security: [{ BearerAuth: [] }],
    paths: {
      "/v1/openapi.json": {
        get: {
          operationId: "getOpenApiSpec",
          security: [],
          summary: "Return the OpenAPI 3.1.0 document for Kumiro Public API v1.",
          responses: { "200": { description: "OpenAPI 3.1.0 specification" } },
        },
      },
      "/v1/status": {
        get: {
          operationId: "getStatus",
          summary: "Verify Bearer token validity and inspect organization and scopes.",
          responses: {
            "200": {
              description: "Gateway API status",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/StatusResponse" },
                },
              },
            },
          },
        },
      },
      "/v1/me": {
        get: {
          operationId: "getMe",
          summary: "Return authenticated principal identity, organization, and scopes.",
          responses: {
            "200": {
              description: "Principal details",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/PrincipalResponse" },
                },
              },
            },
          },
        },
      },
      "/v1/rooms": {
        get: {
          operationId: "listRooms",
          summary: "List active rooms accessible to the authenticated principal.",
          responses: {
            "200": {
              description: "List of rooms",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["rooms"],
                    properties: {
                      rooms: { type: "array", items: { $ref: "#/components/schemas/Room" } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/v1/rooms/{roomId}/messages": {
        get: {
          operationId: "listRoomMessages",
          summary: "Read recent chronological messages in a room.",
          parameters: [
            { name: "roomId", in: "path", required: true, schema: { type: "string" } },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 100 },
            },
            {
              name: "after_seq",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 0 },
            },
          ],
          responses: {
            "200": {
              description: "Room messages",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ListRoomMessagesResponse" },
                },
              },
            },
          },
        },
        post: {
          operationId: "createMessage",
          summary: "Post a message to a room.",
          parameters: [
            { name: "roomId", in: "path", required: true, schema: { type: "string" } },
            {
              name: "X-Idempotency-Key",
              in: "header",
              required: false,
              schema: { type: "string", minLength: 1, maxLength: 128 },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateMessageRequest" },
              },
            },
          },
          responses: {
            "200": {
              description: "Idempotent duplicate message replay",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/MessageResponse" },
                },
              },
            },
            "201": {
              description: "Message created",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/MessageResponse" },
                },
              },
            },
          },
        },
      },
      "/v1/rooms/{roomId}/tasks": {
        get: {
          operationId: "listTasks",
          summary: "List tasks belonging to a specific room.",
          parameters: [
            { name: "roomId", in: "path", required: true, schema: { type: "string" } },
            { name: "state", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "Room tasks",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["room_id", "tasks"],
                    properties: {
                      room_id: { type: "string" },
                      tasks: { type: "array", items: { $ref: "#/components/schemas/Task" } },
                    },
                  },
                },
              },
            },
          },
        },
        post: {
          operationId: "createTask",
          summary: "Create a new task inside a room.",
          parameters: [
            { name: "roomId", in: "path", required: true, schema: { type: "string" } },
            {
              name: "X-Idempotency-Key",
              in: "header",
              required: false,
              schema: { type: "string", minLength: 1, maxLength: 128 },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateTaskRequest" },
              },
            },
          },
          responses: {
            "200": {
              description: "Idempotent duplicate task replay",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CreateTaskResponse" },
                },
              },
            },
            "201": {
              description: "Task created",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CreateTaskResponse" },
                },
              },
            },
          },
        },
      },
      "/v1/webhooks": {
        get: {
          operationId: "listWebhooks",
          summary: "List outbound Public API webhook subscriptions for the caller organization.",
          parameters: [
            { name: "org_id", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "Webhook subscriptions",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["webhooks"],
                    properties: {
                      webhooks: {
                        type: "array",
                        items: { $ref: "#/components/schemas/WebhookSubscription" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        post: {
          operationId: "createWebhook",
          summary: "Create an HTTPS-only Public API webhook subscription with SSRF protection.",
          parameters: [
            { name: "org_id", in: "query", required: false, schema: { type: "string" } },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateWebhookRequest" },
              },
            },
          },
          responses: {
            "201": {
              description: "Webhook created",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CreateWebhookResponse" },
                },
              },
            },
          },
        },
      },
      "/v1/webhooks/{webhookId}": {
        delete: {
          operationId: "deleteWebhook",
          summary: "Delete a Public API webhook subscription.",
          parameters: [
            { name: "webhookId", in: "path", required: true, schema: { type: "string" } },
            { name: "org_id", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "Webhook deleted",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/DeleteWebhookResponse" },
                },
              },
            },
          },
        },
      },
      "/v1/webhooks/{webhookId}/test": {
        post: {
          operationId: "testWebhook",
          summary: "Dispatch a signed webhook.test event (X-Kumiro-Signature: t=<ts>,v1=<hmac>).",
          parameters: [
            { name: "webhookId", in: "path", required: true, schema: { type: "string" } },
            { name: "org_id", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "Test webhook dispatched",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/TestWebhookResponse" },
                },
              },
            },
          },
        },
      },
      "/orgs/{orgId}/marketplace/listings": {
        get: {
          operationId: "listMarketplaceListings",
          summary: "List approved marketplace listings and the caller org's own drafts.",
          parameters: [
            { name: "orgId", in: "path", required: true, schema: { type: "string" } },
            {
              name: "kind",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["agent", "pack"] },
            },
            { name: "q", in: "query", required: false, schema: { type: "string" } },
            {
              name: "status",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["pending", "approved", "rejected"] },
            },
            { name: "room_id", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "Marketplace listings",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["ok", "can_moderate", "installed_listing_ids", "listings"],
                    properties: {
                      ok: { type: "boolean" },
                      can_moderate: { type: "boolean" },
                      installed_listing_ids: {
                        type: "array",
                        items: { type: "string" },
                      },
                      listings: {
                        type: "array",
                        items: { $ref: "#/components/schemas/MarketplaceListing" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        post: {
          operationId: "submitMarketplaceListing",
          summary: "Submit an agent or industry pack listing for moderation.",
          parameters: [{ name: "orgId", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/SubmitMarketplaceListingRequest" },
              },
            },
          },
          responses: {
            "201": {
              description: "Listing submitted",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["ok", "listing"],
                    properties: {
                      ok: { type: "boolean" },
                      listing: { $ref: "#/components/schemas/MarketplaceListing" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/orgs/{orgId}/marketplace/installs": {
        get: {
          operationId: "listMarketplaceInstalls",
          summary: "List active marketplace installations for the organization or room.",
          parameters: [
            { name: "orgId", in: "path", required: true, schema: { type: "string" } },
            { name: "room_id", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "Active marketplace installations",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["ok", "installed_listing_ids", "installs"],
                    properties: {
                      ok: { type: "boolean" },
                      installed_listing_ids: {
                        type: "array",
                        items: { type: "string" },
                      },
                      installs: {
                        type: "array",
                        items: { $ref: "#/components/schemas/MarketplaceInstall" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/orgs/{orgId}/marketplace/listings/{listingId}/moderate": {
        post: {
          operationId: "moderateMarketplaceListing",
          summary: "Approve or reject a pending marketplace listing.",
          parameters: [
            { name: "orgId", in: "path", required: true, schema: { type: "string" } },
            { name: "listingId", in: "path", required: true, schema: { type: "string" } },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ModerateMarketplaceListingRequest" },
              },
            },
          },
          responses: {
            "200": {
              description: "Moderation decision recorded",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["ok", "listing"],
                    properties: {
                      ok: { type: "boolean" },
                      listing: { $ref: "#/components/schemas/MarketplaceListing" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/orgs/{orgId}/marketplace/listings/{listingId}/reviews": {
        post: {
          operationId: "reviewMarketplaceListing",
          summary: "Create or update a 1-5 star review on an approved listing.",
          parameters: [
            { name: "orgId", in: "path", required: true, schema: { type: "string" } },
            { name: "listingId", in: "path", required: true, schema: { type: "string" } },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ReviewMarketplaceListingRequest" },
              },
            },
          },
          responses: {
            "200": {
              description: "Review saved",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["ok", "review", "listing"],
                    properties: {
                      ok: { type: "boolean" },
                      review: { $ref: "#/components/schemas/MarketplaceReview" },
                      listing: {
                        anyOf: [
                          { $ref: "#/components/schemas/MarketplaceListing" },
                          { type: "null" },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      "/orgs/{orgId}/marketplace/listings/{listingId}/install": {
        post: {
          operationId: "installMarketplaceListing",
          summary: "Install an approved marketplace listing into the organization or room.",
          parameters: [
            { name: "orgId", in: "path", required: true, schema: { type: "string" } },
            { name: "listingId", in: "path", required: true, schema: { type: "string" } },
          ],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/InstallMarketplaceListingRequest" },
              },
            },
          },
          responses: {
            "201": {
              description: "Listing installed",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["ok", "install", "listing"],
                    properties: {
                      ok: { type: "boolean" },
                      install: { $ref: "#/components/schemas/MarketplaceInstall" },
                      listing: { $ref: "#/components/schemas/MarketplaceListing" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

/** Registers Wave W5-3 Public API v1 status, room-tasks, and webhook routes. */
export function registerW5PublicApiSdkRoutes(app: ApiApp, options?: W5PublicApiOptions): void {
  const flag = requireUltraFlag("W5_PUBLIC_API_SDK_ENABLED");
  app.use("/v1/status", flag);
  app.use("/v1/rooms/:roomId/tasks", flag);
  app.use("/v1/webhooks", flag);
  app.use("/v1/webhooks/*", flag);

  const fetcher: typeof fetch = options?.webhookFetcher ?? fetch;
  const dnsFetcher: typeof fetch = options?.dnsFetcher ?? fetch;

  app.get("/v1/status", async (c) => {
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      undefined,
      { allowWhenV7Disabled: true, request: c.req.raw },
    );
    if (principal.decision !== "ALLOW") {
      return denyGateway(c, principal.reason);
    }
    return c.json({
      ok: true,
      api_version: "v1",
      org_id: principal.orgId,
      scopes: principal.scopes,
    });
  });

  app.get("/v1/rooms/:roomId/tasks", async (c) => {
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      "task.read",
      { allowWhenV7Disabled: true, request: c.req.raw },
    );
    if (principal.decision !== "ALLOW") {
      return denyGateway(c, principal.reason);
    }

    const roomId = c.req.param("roomId");
    const roomAccessErr = await verifyRoomTaskAccess(c, principal, roomId, false);
    if (roomAccessErr) {
      return roomAccessErr;
    }

    const state = c.req.query("state");
    const rows = await c.env.DB.prepare(
      `SELECT id, room_id, title, objective, state, assignee_id, updated_at
       FROM tasks
       WHERE org_id = ? AND room_id = ?
         AND (? IS NULL OR state = ?)
       ORDER BY updated_at DESC
       LIMIT 50`,
    )
      .bind(
        principal.orgId,
        roomId,
        state ? state.toUpperCase() : null,
        state ? state.toUpperCase() : null,
      )
      .all<{
        id: string;
        room_id: string | null;
        title: string;
        objective: string;
        state: string;
        assignee_id: string | null;
        updated_at: string;
      }>();

    return c.json({ room_id: roomId, tasks: rows.results });
  });

  app.post("/v1/rooms/:roomId/tasks", async (c) => {
    const principal = await resolvePublicApiGatewayPrincipal(c, "task.create");
    if (principal.decision !== "ALLOW") {
      return denyGateway(c, principal.reason);
    }

    const roomId = c.req.param("roomId");
    const roomAccessErr = await verifyRoomTaskAccess(c, principal, roomId, true);
    if (roomAccessErr) {
      return roomAccessErr;
    }

    const rec = await readJsonObj(c);
    if (!rec) {
      return apiErr(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const objective = typeof rec.objective === "string" ? rec.objective.trim() : "";
    const dependsOn = Array.isArray(rec.depends_on)
      ? rec.depends_on.filter((d): d is string => typeof d === "string")
      : [];
    if (
      rec.depends_on !== undefined &&
      (!Array.isArray(rec.depends_on) || dependsOn.length !== rec.depends_on.length)
    ) {
      return apiErr(c, 400, "INVALID_INPUT", "Dependencies are not valid.");
    }
    if (!title || title.length > 120 || !objective || objective.length > 2000) {
      return apiErr(
        c,
        400,
        "INVALID_INPUT",
        "title (1..120) and objective (1..2000) are required.",
      );
    }

    if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
      const w7Eval = await evaluateW7ResourceCreation(c.env, principal.orgId, "tasks");
      if (!w7Eval.allow) {
        return c.json(
          {
            ...w7Eval,
            error: {
              code: w7Eval.code,
              message:
                w7Eval.code === "ORG_ABUSE_LOCKED"
                  ? "Organization billing is locked for abuse."
                  : "Plan limit reached for tasks. Upgrade required.",
              request_id: c.get("requestId"),
            },
          },
          w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
        );
      }
    } else if (await isW7OrgAbuseLocked(c.env.DB, principal.orgId)) {
      return apiErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const idempotencyKey = c.req.header("x-idempotency-key")?.trim() || `v1rmtsk_${randomHex(10)}`;
    const res = await c.env.TASK.getByName(`tasks:${principal.orgId}`).execute({
      orgId: principal.orgId,
      actorType: principal.actorType,
      actorId: principal.actorId,
      idempotencyKey,
      command: "create",
      taskId: null,
      assigneeId: null,
      title,
      objective,
      roomId,
      dependsOn,
    });
    if (res.decision !== "ALLOW") {
      return apiErr(
        c,
        res.reason === "TENANT_BOUNDARY" ? 404 : 403,
        res.reason,
        "Task creation was rejected.",
      );
    }
    if (res.taskId) {
      await c.env.DB.prepare(
        `INSERT INTO room_board (org_id, room_id, task_id, rank, due_at, human_id)
         VALUES (?, ?, ?, 0, NULL, ?)
         ON CONFLICT (org_id, room_id, task_id) DO NOTHING`,
      )
        .bind(
          principal.orgId,
          roomId,
          res.taskId,
          principal.actorType === "human" ? principal.actorId : null,
        )
        .run();
    }
    if (!res.duplicate) {
      const fanout = dispatchW5PublicApiWebhooks(
        c.env,
        principal.orgId,
        "task.updated",
        {
          task_id: res.taskId,
          room_id: roomId,
          state: res.state,
          title,
          objective,
          actor_type: principal.actorType,
          actor_id: principal.actorId,
        },
        options,
      ).catch(() => 0);
      try {
        c.executionCtx.waitUntil(fanout);
      } catch {
        await fanout;
      }
    }
    return c.json(
      { task_id: res.taskId, state: res.state, duplicate: res.duplicate },
      res.duplicate ? 200 : 201,
    );
  });

  app.get("/v1/webhooks", async (c) => {
    const actor = await resolveWebhookActor(c, c.req.query("org_id"));
    if (!actor.ok) {
      return actor.response;
    }

    const rows = await c.env.DB.prepare(
      `SELECT id, org_id, name, target_url, secret_enc, secret_hint, events_json, status, created_by, created_at, updated_at
       FROM w5_public_api_webhooks
       WHERE org_id = ?
       ORDER BY created_at DESC
       LIMIT 100`,
    )
      .bind(actor.orgId)
      .all<WebhookRow>();

    return c.json({ webhooks: rows.results.map(serializeWebhook) });
  });

  app.post("/v1/webhooks", async (c) => {
    const rec = await readJsonObj(c);
    if (!rec) {
      return apiErr(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }
    const bodyOrgId = typeof rec.org_id === "string" ? rec.org_id : c.req.query("org_id");
    const actor = await resolveWebhookActor(c, bodyOrgId);
    if (!actor.ok) {
      return actor.response;
    }
    if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
      return apiErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!name || name.length > 80) {
      return apiErr(c, 400, "INVALID_INPUT", "name (1..80 chars) is required.");
    }

    const targetUrlRaw = typeof rec.target_url === "string" ? rec.target_url.trim() : "";
    const urlCheck = await resolveAndAssertSafeWebhookUrl(targetUrlRaw, dnsFetcher);
    if (!urlCheck.ok) {
      return apiErr(c, 400, urlCheck.reason, "Webhook target_url was rejected by security policy.");
    }

    let events: string[] = [...DEFAULT_WEBHOOK_EVENTS];
    if (rec.events !== undefined) {
      if (
        !Array.isArray(rec.events) ||
        rec.events.length === 0 ||
        rec.events.length > MAX_WEBHOOK_EVENTS ||
        !rec.events.every((item) => typeof item === "string" && EVENT_NAME_RE.test(item))
      ) {
        return apiErr(c, 400, "INVALID_INPUT", "events must be 1..20 valid event names.");
      }
      events = [...new Set(rec.events)];
    }

    const secretInput = rec.secret ?? rec.signing_secret;
    let rawSecret: string;
    if (secretInput !== undefined) {
      if (typeof secretInput !== "string" || secretInput.length < 16 || secretInput.length > 256) {
        return apiErr(c, 400, "INVALID_INPUT", "secret must be 16..256 characters.");
      }
      rawSecret = secretInput;
    } else {
      rawSecret = `whsec_${randomHex(24)}`;
    }

    const id = createId("whk");
    const secretHint = maskSecretHint(rawSecret);
    let secretEnc: string;
    try {
      secretEnc = await encryptSecretStrict(c.env, rawSecret);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return apiErr(
          c,
          503,
          "WEBHOOK_ENCRYPTION_UNCONFIGURED",
          "WEBHOOK_ENCRYPTION_KEY is required to store signing secrets.",
        );
      }
      throw err;
    }
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO w5_public_api_webhooks (
         id, org_id, name, target_url, secret_enc, secret_hint, events_json, status, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    )
      .bind(
        id,
        actor.orgId,
        name,
        urlCheck.url.toString(),
        secretEnc,
        secretHint,
        JSON.stringify(events),
        actor.actorId,
        now,
        now,
      )
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "token.issue",
      action: "w5.public_api.webhook_created",
      targetType: "w5_public_api_webhook",
      targetId: id,
      metadata: { name, events },
    });

    c.header("cache-control", "no-store");
    return c.json(
      {
        webhook: {
          id,
          org_id: actor.orgId,
          name,
          target_url: urlCheck.url.toString(),
          secret_hint: secretHint,
          events,
          status: "active" as const,
          created_by: actor.actorId,
          created_at: now,
          updated_at: now,
        },
        signing_secret: rawSecret,
      },
      201,
    );
  });

  app.delete("/v1/webhooks/:webhookId", async (c) => {
    const actor = await resolveWebhookActor(c, c.req.query("org_id"));
    if (!actor.ok) {
      return actor.response;
    }

    const webhookId = c.req.param("webhookId");
    if (!isId(webhookId, "whk")) {
      return apiErr(c, 404, "NOT_FOUND", "Webhook was not found.");
    }

    const deleted = await c.env.DB.prepare(
      `DELETE FROM w5_public_api_webhooks WHERE org_id = ? AND id = ?`,
    )
      .bind(actor.orgId, webhookId)
      .run();
    if ((deleted.meta?.changes ?? 0) !== 1) {
      return apiErr(c, 404, "NOT_FOUND", "Webhook was not found.");
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "token.revoke",
      action: "w5.public_api.webhook_deleted",
      targetType: "w5_public_api_webhook",
      targetId: webhookId,
    });

    return c.json({ ok: true, id: webhookId, deleted: true });
  });

  app.post("/v1/webhooks/:webhookId/test", async (c) => {
    const actor = await resolveWebhookActor(c, c.req.query("org_id"));
    if (!actor.ok) {
      return actor.response;
    }
    if (await isW7OrgAbuseLocked(c.env.DB, actor.orgId)) {
      return apiErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse.");
    }

    const webhookId = c.req.param("webhookId");
    if (!isId(webhookId, "whk")) {
      return apiErr(c, 404, "NOT_FOUND", "Webhook was not found.");
    }

    const row = await c.env.DB.prepare(
      `SELECT id, org_id, name, target_url, secret_enc, secret_hint, events_json, status, created_by, created_at, updated_at
       FROM w5_public_api_webhooks
       WHERE org_id = ? AND id = ?
       LIMIT 1`,
    )
      .bind(actor.orgId, webhookId)
      .first<WebhookRow>();
    if (!row) {
      return apiErr(c, 404, "NOT_FOUND", "Webhook was not found.");
    }

    const urlCheck = await resolveAndAssertSafeWebhookUrl(row.target_url, dnsFetcher);
    if (!urlCheck.ok) {
      return apiErr(c, 400, urlCheck.reason, "Webhook target_url was rejected by security policy.");
    }

    let signingSecret: string;
    try {
      signingSecret = await decryptSecretStrict(c.env, row.secret_enc);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return apiErr(
          c,
          503,
          "WEBHOOK_ENCRYPTION_UNCONFIGURED",
          "WEBHOOK_ENCRYPTION_KEY is required to decrypt signing secrets.",
        );
      }
      return apiErr(c, 503, "WEBHOOK_SECRET_UNAVAILABLE", "Webhook secret could not be decrypted.");
    }
    const eventId = createId("evt");
    const tsSec = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: eventId,
      type: "webhook.test",
      org_id: actor.orgId,
      webhook_id: row.id,
      occurred_at: new Date(tsSec * 1000).toISOString(),
      data: { ping: true, webhook_name: row.name },
    });
    const signatureHeader = await signWebhookPayload(signingSecret, tsSec, rawBody);

    try {
      const response = await fetchWithTimeout(
        fetcher,
        urlCheck.url.toString(),
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-kumiro-signature": signatureHeader,
            "x-kumiro-event": "webhook.test",
            "x-kumiro-delivery": eventId,
          },
          body: rawBody,
          redirect: "manual",
        },
        OUTBOUND_TEST_TIMEOUT_MS,
      );
      return c.json(
        {
          ok: response.ok,
          delivered: response.ok,
          webhook_id: row.id,
          event_id: eventId,
          status_code: response.status,
          signature_header: signatureHeader,
        },
        response.ok ? 200 : 502,
      );
    } catch {
      return apiErr(c, 502, "WEBHOOK_DELIVERY_FAILED", "Webhook test delivery failed.");
    }
  });
}
