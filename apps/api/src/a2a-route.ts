import { isId } from "@ai-company/domain";
import { isRoomReadonly } from "@ai-company/organization";
import type { Context, Hono } from "hono";
import { agentCardProtocolFields, protocolHeaderRejection } from "./events/protocol-version";
import { randomHex, resolveGatewayPrincipal } from "./gateway-auth";
import { isDeployedEnv, resolveHttpPrincipal } from "./http-principal";
import { limitedBody } from "./platform-control";
import { gateDirectPush } from "./push-queue";
import { isUltraFlagEnabled } from "./ultra-flags";
import { isV7GatewayEnabled } from "./v7-flag";
import {
  deriveIdempotentId,
  isEventIdempotencyEnabled,
  normalizeClientMessageId,
} from "./events/idempotency";
import {
  buildInboundEnvelope,
  evaluateInboundPolicy,
  isUnifiedAdaptersEnabled,
} from "./events/inbound-envelope";
import { isDpopTaskTokenAuthorization, type DpopTaskTokenBinding } from "./v10-protocol-mesh";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";
import {
  assertSafeWebhookUrl,
  createIpPinnedFetch,
  protectSigningSecret,
  resolveAndPinSafeEgressTarget,
  revealSigningSecret,
} from "./webhooks-route";

const MAX_A2A_BODY_BYTES = 65_536;
const MAX_A2A_PUSH_TOKEN_CHARS = 2048;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

type ResolvedA2APrincipal = {
  ok: true;
  actorType: "human" | "employee";
  actorId: string;
  authKind: "gateway" | "http";
  roomId?: string | null;
  dpopBinding?: DpopTaskTokenBinding;
};

async function resolveA2APrincipal(
  c: Ctx,
  orgId: string,
  requiredScopes: string | readonly string[],
  binding?: { roomId?: string },
): Promise<ResolvedA2APrincipal | { ok: false; status: 401 | 403 | 404; code: string }> {
  const scopes = Array.isArray(requiredScopes) ? requiredScopes : [requiredScopes];
  const auth = c.req.header("authorization");
  const gw = await resolveGatewayPrincipal(
    c.env,
    auth,
    orgId,
    scopes.length === 1 ? scopes[0] : undefined,
    {
      request: c.req.raw,
      ...(binding?.roomId ? { roomId: binding.roomId } : {}),
    },
  );
  if (gw.decision === "ALLOW") {
    if (scopes.length > 1 && !scopes.some((s) => gw.permissions.has(s))) {
      return {
        ok: false,
        status: 403,
        code: gw.tokenKind === "dpop_ephemeral_task" ? "SCOPE_ATTENUATED_DENIED" : "NO_SCOPE",
      };
    }
    return {
      ok: true,
      actorType: gw.actorType,
      actorId: gw.actorId,
      authKind: "gateway",
      roomId: gw.roomId,
      ...(gw.dpopBinding ? { dpopBinding: gw.dpopBinding } : {}),
    };
  }
  if (gw.reason === "TENANT_BOUNDARY") {
    return { ok: false, status: 404, code: "TENANT_BOUNDARY" };
  }
  if (
    gw.reason === "NO_SCOPE" ||
    gw.reason === "SUSPENDED_AGENT_DENY" ||
    gw.reason === "SCOPE_ATTENUATED_DENIED" ||
    gw.reason === "TOKEN_ROOM_SCOPE_MISMATCH"
  ) {
    return { ok: false, status: 403, code: gw.reason };
  }
  if (isDpopTaskTokenAuthorization(auth)) {
    return { ok: false, status: 401, code: gw.reason || "DPOP_PROOF_INVALID" };
  }

  let lastReason = "SESSION_INVALID";
  for (const scope of scopes) {
    const http = await resolveHttpPrincipal(
      c.env,
      orgId,
      auth,
      c.req.header("x-employee-id"),
      scope,
      {
        request: c.req.raw,
        ...(binding?.roomId ? { roomId: binding.roomId } : {}),
      },
    );
    if (http.decision === "ALLOW" && http.actorType && http.actorId) {
      return { ok: true, actorType: http.actorType, actorId: http.actorId, authKind: "http" };
    }
    lastReason = http.reason || "SESSION_INVALID";
    if (lastReason !== "NO_SCOPE") {
      break;
    }
  }
  if (lastReason === "TENANT_BOUNDARY") {
    return { ok: false, status: 404, code: "TENANT_BOUNDARY" };
  }
  if (
    lastReason === "NO_SCOPE" ||
    lastReason === "SUSPENDED_AGENT_DENY" ||
    lastReason === "CSRF_INVALID" ||
    lastReason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
    lastReason === "SCOPE_ATTENUATED_DENIED"
  ) {
    return { ok: false, status: 403, code: lastReason };
  }
  return { ok: false, status: 401, code: lastReason };
}

async function checkW7A2AScopes(
  env: Env,
  orgId: string,
  userId: string,
  roomId: string | null,
  scope: "task.read" | "task.create" | "task.cancel" | readonly ("task.create" | "task.accept")[],
): Promise<{ ok: true } | { ok: false; status: 403; code: string }> {
  if (!isUltraFlagEnabled(env, "W7_TEAM_RBAC_V2_ENABLED")) {
    return { ok: true };
  }
  const scopes = Array.isArray(scope) ? scope : [scope];
  let lastReason = "NO_PERMISSION";
  for (const candidateScope of scopes) {
    const w7 = await enforceW7RoomRbacIfEnabled(env, orgId, userId, roomId, candidateScope);
    if (w7.allow) {
      return { ok: true };
    }
    lastReason = w7.reason;
  }
  return { ok: false, status: 403, code: lastReason };
}

async function assertA2ATaskAccess(
  c: Ctx,
  orgId: string,
  principal: ResolvedA2APrincipal,
  taskRow: { room_id: string | null; task_id: string | null; employee_id: string },
  scope: "task.read" | "task.create" | "task.cancel" | readonly ("task.create" | "task.accept")[],
): Promise<
  | {
      ok: true;
      isOrgOwnerOrAdmin: boolean;
      isTaskCreator: boolean;
      effectiveRoomId: string | null;
    }
  | { ok: false; status: 403 | 404; code: string }
> {
  if (principal.dpopBinding) {
    if (taskRow.room_id && principal.dpopBinding.roomId !== taskRow.room_id) {
      return { ok: false, status: 403, code: "SCOPE_ATTENUATED_DENIED" };
    }
    if (!taskRow.task_id || principal.dpopBinding.taskId !== taskRow.task_id) {
      return { ok: false, status: 403, code: "SCOPE_ATTENUATED_DENIED" };
    }
  } else if (principal.roomId && taskRow.room_id && principal.roomId !== taskRow.room_id) {
    return { ok: false, status: 403, code: "TOKEN_ROOM_SCOPE_MISMATCH" };
  }

  let isTaskCreator = false;
  let effectiveRoomId = taskRow.room_id;
  if (taskRow.task_id) {
    const linked = await c.env.DB.prepare(
      `SELECT creator_type, creator_id, room_id FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
    )
      .bind(orgId, taskRow.task_id)
      .first<{ creator_type: string; creator_id: string; room_id: string | null }>();
    if (linked) {
      isTaskCreator =
        linked.creator_type === principal.actorType && linked.creator_id === principal.actorId;
      if (!effectiveRoomId && linked.room_id) {
        effectiveRoomId = linked.room_id;
      }
    }
  }

  if (
    principal.dpopBinding &&
    (!effectiveRoomId ||
      principal.dpopBinding.roomId !== effectiveRoomId ||
      !taskRow.task_id ||
      principal.dpopBinding.taskId !== taskRow.task_id)
  ) {
    return { ok: false, status: 403, code: "SCOPE_ATTENUATED_DENIED" };
  }
  if (
    !principal.dpopBinding &&
    principal.roomId &&
    (!effectiveRoomId || principal.roomId !== effectiveRoomId)
  ) {
    return { ok: false, status: 403, code: "TOKEN_ROOM_SCOPE_MISMATCH" };
  }

  if (effectiveRoomId) {
    const roomRow = await c.env.DB.prepare(
      `SELECT o.created_by_user_id AS owner,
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
        orgId,
        effectiveRoomId,
      )
      .first<{
        owner: string;
        room_role: string | null;
        employee_joined: number;
        human_org_role: string | null;
      }>();
    if (!roomRow) {
      return { ok: false, status: 404, code: "NOT_FOUND" };
    }
    if (principal.actorType === "employee") {
      if (!roomRow.employee_joined && !isTaskCreator) {
        return { ok: false, status: 403, code: "FORBIDDEN" };
      }
      return { ok: true, isOrgOwnerOrAdmin: false, isTaskCreator, effectiveRoomId };
    }
    const isOrgOwnerOrAdmin =
      principal.actorId === roomRow.owner ||
      roomRow.human_org_role === "owner" ||
      roomRow.human_org_role === "admin";
    const isActiveHuman = principal.actorId === roomRow.owner || Boolean(roomRow.human_org_role);
    const hasRoomRole = isActiveHuman && Boolean(roomRow.room_role);
    if (!isOrgOwnerOrAdmin && !hasRoomRole && !(isActiveHuman && isTaskCreator)) {
      return { ok: false, status: 403, code: "FORBIDDEN" };
    }
    const w7Check = await checkW7A2AScopes(c.env, orgId, principal.actorId, effectiveRoomId, scope);
    if (!w7Check.ok) {
      return w7Check;
    }
    return { ok: true, isOrgOwnerOrAdmin, isTaskCreator, effectiveRoomId };
  }

  if (principal.actorType === "employee") {
    if (!isTaskCreator && taskRow.employee_id !== principal.actorId) {
      return { ok: false, status: 403, code: "FORBIDDEN" };
    }
    return { ok: true, isOrgOwnerOrAdmin: false, isTaskCreator, effectiveRoomId };
  }

  const orgRow = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner,
            (
              SELECT h.role FROM organization_human_memberships h
              WHERE h.org_id = o.id AND h.user_id = ? AND h.status = 'active'
              LIMIT 1
            ) AS human_org_role
     FROM organizations o
     WHERE o.id = ? AND o.status = 'active'
     LIMIT 1`,
  )
    .bind(principal.actorId, orgId)
    .first<{ owner: string; human_org_role: string | null }>();
  if (!orgRow) {
    return { ok: false, status: 404, code: "NOT_FOUND" };
  }
  const isOrgOwnerOrAdmin =
    principal.actorId === orgRow.owner ||
    orgRow.human_org_role === "owner" ||
    orgRow.human_org_role === "admin";
  const isActiveHuman = principal.actorId === orgRow.owner || Boolean(orgRow.human_org_role);
  if (!isOrgOwnerOrAdmin && !(isActiveHuman && isTaskCreator)) {
    return { ok: false, status: 403, code: "FORBIDDEN" };
  }
  const w7Check = await checkW7A2AScopes(c.env, orgId, principal.actorId, null, scope);
  if (!w7Check.ok) {
    return w7Check;
  }
  return { ok: true, isOrgOwnerOrAdmin, isTaskCreator, effectiveRoomId };
}

function rpcErr(
  id: string | number | null,
  code: number,
  message: string,
  status: 200 | 400 | 401 | 403 | 404 | 409 | 413 | 503 = 200,
  data?: Record<string, unknown>,
) {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: data ? { code, message, data } : { code, message },
    }),
    {
      status,
      headers: { "content-type": "application/json" },
    },
  );
}

function rpcOk(id: string | number | null, result: Record<string, unknown>) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

export function registerA2ARoutes(app: ApiApp): void {
  // Tenant-free root A2A 1.0 Agent Card discovery document (no tenant IDs, emails, or secrets).
  app.get("/.well-known/agent-card.json", (c) => {
    const requestId = c.get("requestId");
    if (!isV7GatewayEnabled(c.env) && !isUltraFlagEnabled(c.env, "V10_PROTOCOL_MESH_ENABLED")) {
      return c.json(
        {
          error: {
            code: "FEATURE_DISABLED",
            message: "A2A discovery is disabled.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    const host = new URL(c.req.url).host;
    const base = `https://${host}`;

    return c.json({
      protocolVersion: "1.0",
      name: "Kumiro Platform A2A Gateway",
      description:
        "Tenant-free A2A v1.0 discovery card for the Kumiro platform. Fetch tenant-scoped agent cards with an authenticated organization principal.",
      url: `${base}/orgs/{orgId}/a2a`,
      agentCardUrlTemplate: `${base}/orgs/{orgId}/agents/{employeeId}/.well-known/agent-card.json`,
      version: "1.0.0",
      provider: {
        organization: "Kumiro",
        url: "https://kumiro.dev",
      },
      capabilities: {
        streaming: false,
        pushNotifications: true,
        stateTransitionHistory: true,
      },
      defaultInputModes: ["text/plain", "application/json"],
      defaultOutputModes: ["text/plain", "application/json"],
      authentication: {
        schemes: ["Bearer"],
      },
      skills: [],
      ...agentCardProtocolFields(c.env),
    });
  });

  // A2A 1.0 Agent Card (tenant-scoped, requires valid org principal)
  app.get("/orgs/:orgId/agents/:employeeId/.well-known/agent-card.json", async (c) => {
    const requestId = c.get("requestId");
    const orgId = c.req.param("orgId");
    const employeeId = c.req.param("employeeId");
    if (!isId(orgId, "org") || !isId(employeeId, "emp")) {
      return c.json(
        {
          error: { code: "NOT_FOUND", message: "Agent card was not found.", request_id: requestId },
        },
        404,
      );
    }

    const principal = await resolveA2APrincipal(c, orgId, "room.read");
    if (!principal.ok) {
      return c.json(
        {
          error: {
            code: principal.code,
            message: "Authentication required.",
            request_id: requestId,
          },
        },
        principal.status,
      );
    }
    if (principal.roomId) {
      return c.json(
        {
          error: {
            code: "TOKEN_ROOM_SCOPE_MISMATCH",
            message: "Room-scoped tokens cannot access org-wide agent cards.",
            request_id: requestId,
          },
        },
        403,
      );
    }

    const emp = await c.env.DB.prepare(
      `SELECT id, display_name, status FROM employees WHERE org_id = ? AND id = ? AND status = 'active'`,
    )
      .bind(orgId, employeeId)
      .first<{ id: string; display_name: string; status: string }>();
    if (!emp) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Agent was not found.", request_id: requestId } },
        404,
      );
    }

    const roles = await c.env.DB.prepare(
      `SELECT r.code, r.name FROM employee_roles er
       JOIN roles r ON r.org_id = er.org_id AND r.id = er.role_id
       WHERE er.org_id = ? AND er.employee_id = ?`,
    )
      .bind(orgId, employeeId)
      .all<{ code: string; name: string }>();

    const url = new URL(c.req.url);
    const base = `${url.protocol}//${url.host}`;

    return c.json({
      protocolVersion: "1.0",
      name: emp.display_name,
      description: `Kumiro AI employee (${roles.results.map((r) => r.code).join(", ") || "agent"})`,
      url: `${base}/orgs/${orgId}/a2a`,
      version: "1.0.0",
      capabilities: {
        streaming: false,
        pushNotifications: true,
        stateTransitionHistory: true,
      },
      defaultInputModes: ["text/plain", "application/json"],
      defaultOutputModes: ["text/plain", "application/json"],
      authentication: {
        schemes: ["Bearer"],
      },
      skills: roles.results.map((r) => ({
        id: r.code,
        name: r.name,
        description: `Role capability: ${r.code}`,
      })),
      ...agentCardProtocolFields(c.env),
    });
  });

  // A2A 1.0 JSON-RPC 2.0 Gateway
  app.post("/orgs/:orgId/a2a", async (c) => {
    const protocolReject = protocolHeaderRejection(c.env, c.req.header("x-kumiro-protocol"));
    if (protocolReject) {
      return rpcErr(
        null,
        -32600,
        `Unsupported Kumiro protocol version. Supported: ${protocolReject.supported.join(",")}.`,
        400,
      );
    }

    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return rpcErr(null, -32004, "Organization was not found.", 404);
    }

    const rawBody = await limitedBody(c.req.raw, MAX_A2A_BODY_BYTES);
    if (rawBody === null) {
      return rpcErr(null, -32600, "Request body too large.", 413);
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return rpcErr(null, -32700, "Parse error.", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return rpcErr(null, -32600, "Invalid Request.", 400);
    }
    const rpc = body as Record<string, unknown>;
    const rpcId = typeof rpc.id === "string" || typeof rpc.id === "number" ? rpc.id : null;
    const method = typeof rpc.method === "string" ? rpc.method : "";
    const params =
      rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
        ? (rpc.params as Record<string, unknown>)
        : {};

    const requiredScopes: readonly string[] =
      method === "message/send"
        ? ["task.create"]
        : method === "tasks/cancel"
          ? ["task.cancel"]
          : method === "tasks/pushNotificationConfig/set"
            ? ["task.create", "task.accept"]
            : ["task.read"];

    const paramRoomId =
      typeof params.room_id === "string" && isId(params.room_id.trim(), "room")
        ? params.room_id.trim()
        : undefined;
    const principal = await resolveA2APrincipal(
      c,
      orgId,
      requiredScopes,
      paramRoomId ? { roomId: paramRoomId } : undefined,
    );
    if (!principal.ok) {
      return rpcErr(rpcId, -32001, `Unauthorized: ${principal.code}`, principal.status);
    }

    const nowIso = new Date().toISOString();
    // A2A persists its own records even when no canonical task is created.
    if (principal.actorType === "employee" && method === "message/send") {
      const empModeRow = await c.env.DB.prepare(
        `SELECT moderation_mode FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(orgId, principal.actorId)
        .first<{ moderation_mode: string | null }>();
      if (empModeRow?.moderation_mode === "read_only") {
        return rpcErr(rpcId, -32001, "AGENT_READ_ONLY", 403);
      }
      const rawRoomId = typeof params.room_id === "string" ? params.room_id.trim() : "";
      if (
        isId(rawRoomId, "room") &&
        (await isRoomReadonly(c.env, orgId, rawRoomId, principal.actorId))
      ) {
        return rpcErr(rpcId, -32001, "NO_PERMISSION", 403);
      }
    }

    if (method === "message/send") {
      const employeeId =
        typeof params.employee_id === "string"
          ? params.employee_id.trim()
          : principal.actorType === "employee"
            ? principal.actorId
            : "";
      let roomId: string | null = null;
      if (params.room_id !== undefined && params.room_id !== null) {
        if (typeof params.room_id !== "string" || !isId(params.room_id.trim(), "room")) {
          return rpcErr(rpcId, -32602, "Valid room_id is required.", 400);
        }
        roomId = params.room_id.trim();
      }
      if (
        principal.dpopBinding &&
        (roomId !== principal.dpopBinding.roomId || employeeId !== principal.actorId)
      ) {
        return rpcErr(rpcId, -32003, "SCOPE_ATTENUATED_DENIED", 403);
      }
      if (!principal.dpopBinding && principal.roomId && roomId !== principal.roomId) {
        return rpcErr(rpcId, -32003, "TOKEN_ROOM_SCOPE_MISMATCH", 403);
      }
      const contextId =
        typeof params.contextId === "string"
          ? params.contextId.slice(0, 80)
          : `ctx_${randomHex(8)}`;
      const message =
        params.message && typeof params.message === "object" && !Array.isArray(params.message)
          ? (params.message as Record<string, unknown>)
          : null;

      if (!isId(employeeId, "emp") || !message) {
        return rpcErr(rpcId, -32602, "Valid employee_id and message object are required.", 400);
      }
      if (principal.actorType === "human") {
        const orgStub = c.env.ORGANIZATION.getByName(`org:${orgId}`);
        const canCreate = await orgStub.authorize({
          orgId,
          actorType: "human",
          actorId: principal.actorId,
          action: "task.create",
          resourceType: roomId ? "room" : "organization",
          resourceId: roomId ?? orgId,
        });
        if (canCreate.decision !== "ALLOW") {
          return rpcErr(
            rpcId,
            -32003,
            `Unauthorized: ${canCreate.reason || "NO_PERMISSION"}`,
            canCreate.reason === "TENANT_BOUNDARY" ? 404 : 403,
          );
        }
        const w7Check = await checkW7A2AScopes(
          c.env,
          orgId,
          principal.actorId,
          roomId,
          "task.create",
        );
        if (!w7Check.ok) {
          return rpcErr(rpcId, -32003, w7Check.code, 403);
        }
      }
      const emp = await c.env.DB.prepare(
        `SELECT id FROM employees WHERE org_id = ? AND id = ? AND status = 'active'`,
      )
        .bind(orgId, employeeId)
        .first();
      if (!emp) {
        return rpcErr(rpcId, -32004, "Target employee was not found.", 404);
      }
      if (roomId !== null) {
        const room = await c.env.DB.prepare(
          `SELECT id FROM rooms WHERE id = ? AND org_id = ? AND status = 'active' LIMIT 1`,
        )
          .bind(roomId, orgId)
          .first<{ id: string }>();
        if (!room) {
          return rpcErr(rpcId, -32004, "Room was not found.", 404);
        }
        if (principal.actorType === "employee") {
          const membership = await c.env.DB.prepare(
            `SELECT 1 AS ok FROM room_memberships
             WHERE org_id = ? AND room_id = ? AND employee_id = ? AND status = 'active'
             LIMIT 1`,
          )
            .bind(orgId, roomId, principal.actorId)
            .first<{ ok: number }>();
          if (!membership) {
            return rpcErr(rpcId, -32003, "FORBIDDEN", 403);
          }
        }
      }

      const parts = Array.isArray(message.parts) ? message.parts : [];
      const firstText = parts.find(
        (p): p is { text: string } =>
          !!p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string",
      )?.text;

      // V14 C2: shared inbound policy (flag KUMIRO_V14_UNIFIED_ADAPTERS, default off).
      // A2A allows roomless and data-only messages, so only the size/identity rules apply.
      if (isUnifiedAdaptersEnabled(c.env)) {
        const decision = evaluateInboundPolicy(
          buildInboundEnvelope({
            source: "a2a",
            orgId,
            roomId,
            actorType: principal.actorType === "employee" ? "employee" : "human",
            actorId: principal.actorId,
            kind: "message",
            text: firstText,
          }),
        );
        if (!decision.ok && decision.code !== "ROOM_REQUIRED" && decision.code !== "EMPTY_TEXT") {
          return rpcErr(rpcId, -32602, `Invalid message: ${decision.code}`, 400);
        }
      }

      // V14 C1: a retried message/send with the same caller messageId returns the
      // A2A task it already created (flag KUMIRO_V14_EVENT_IDEMPOTENCY, default off).
      const clientMessageId = isEventIdempotencyEnabled(c.env)
        ? normalizeClientMessageId(message.messageId)
        : null;
      let a2aTaskId = `a2a_${randomHex(16)}`;
      let taskIdempotencyKey = `a2a_${randomHex(10)}`;
      const readExistingA2ATask = () =>
        c.env.DB.prepare(
          `SELECT id, task_id, context_id, state, last_message_json, updated_at
           FROM a2a_tasks WHERE org_id = ? AND id = ?`,
        )
          .bind(orgId, a2aTaskId)
          .first<{
            id: string;
            task_id: string | null;
            context_id: string | null;
            state: string;
            last_message_json: string;
            updated_at: string;
          }>();
      const replayA2ATask = (row: NonNullable<Awaited<ReturnType<typeof readExistingA2ATask>>>) =>
        rpcOk(rpcId, {
          id: row.id,
          contextId: row.context_id,
          task_id: row.task_id,
          status: { state: row.state, timestamp: row.updated_at },
          history: [JSON.parse(row.last_message_json) as unknown],
        });
      if (clientMessageId) {
        const scope = [
          orgId,
          principal.actorType,
          principal.actorId,
          employeeId,
          roomId ?? "",
          clientMessageId,
        ];
        a2aTaskId = await deriveIdempotentId("a2a_", [...scope, "a2a_task"], 32);
        taskIdempotencyKey = await deriveIdempotentId("a2a_", [...scope, "task"], 20);
        const existing = await readExistingA2ATask();
        if (existing) return replayA2ATask(existing);
      }

      let linkedTaskId: string | null = null;
      if (roomId && firstText) {
        const createInput = {
          orgId,
          actorType: principal.actorType,
          actorId: principal.actorId,
          idempotencyKey: taskIdempotencyKey,
          command: "create" as const,
          taskId: null,
          assigneeId: null,
          title: firstText.slice(0, 120),
          objective: firstText.slice(0, 2000),
          roomId,
          dependsOn: [],
        };
        let created: Awaited<ReturnType<ReturnType<typeof c.env.TASK.getByName>["execute"]>>;
        try {
          created = await c.env.TASK.getByName(`tasks:${orgId}`).execute(createInput);
        } catch (err) {
          // Concurrent retry of the same messageId lost the task-command race: wait for
          // the winner's a2a row and replay it.
          if (!clientMessageId) throw err;
          for (let attempt = 0; attempt < 10; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            const existing = await readExistingA2ATask();
            if (existing) return replayA2ATask(existing);
          }
          throw err;
        }
        if (created.decision !== "ALLOW" || !created.taskId) {
          const status =
            created.reason === "TENANT_BOUNDARY" || created.reason === "NOT_FOUND"
              ? 404
              : created.reason === "INVALID_INPUT"
                ? 400
                : 403;
          return rpcErr(rpcId, -32003, `Task creation rejected: ${created.reason}`, status, {
            code: created.reason,
          });
        }
        linkedTaskId = created.taskId;
      }

      const insertA2ATask = c.env.DB.prepare(
        `INSERT INTO a2a_tasks
           (id, org_id, room_id, task_id, employee_id, context_id, state, last_message_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'submitted', ?, ?, ?)`,
      ).bind(
        a2aTaskId,
        orgId,
        roomId,
        linkedTaskId,
        employeeId,
        contextId,
        JSON.stringify(message),
        nowIso,
        nowIso,
      );
      try {
        await insertA2ATask.run();
      } catch (err) {
        // Concurrent retry of the same messageId won the insert: replay its row.
        if (!clientMessageId) throw err;
        const existing = await readExistingA2ATask();
        if (!existing) throw err;
        return replayA2ATask(existing);
      }

      return rpcOk(rpcId, {
        id: a2aTaskId,
        contextId,
        task_id: linkedTaskId,
        status: { state: "submitted", timestamp: nowIso },
        history: [message],
      });
    }

    if (method === "tasks/get") {
      const a2aTaskId = typeof params.id === "string" ? params.id.trim() : "";
      if (!a2aTaskId) {
        return rpcErr(rpcId, -32602, "params.id is required.", 400);
      }
      const row = await c.env.DB.prepare(
        `SELECT id, room_id, task_id, employee_id, context_id, state, last_message_json, created_at, updated_at
         FROM a2a_tasks
         WHERE org_id = ? AND id = ?`,
      )
        .bind(orgId, a2aTaskId)
        .first<{
          id: string;
          room_id: string | null;
          task_id: string | null;
          employee_id: string;
          context_id: string | null;
          state: string;
          last_message_json: string;
          created_at: string;
          updated_at: string;
        }>();
      if (!row) {
        return rpcErr(rpcId, -32004, "A2A task was not found.", 404);
      }
      const access = await assertA2ATaskAccess(c, orgId, principal, row, "task.read");
      if (!access.ok) {
        return rpcErr(rpcId, -32003, access.code, access.status);
      }
      return rpcOk(rpcId, {
        id: row.id,
        contextId: row.context_id,
        task_id: row.task_id,
        status: { state: row.state, timestamp: row.updated_at },
        history: [JSON.parse(row.last_message_json) as unknown],
      });
    }

    if (method === "tasks/cancel") {
      const a2aTaskId = typeof params.id === "string" ? params.id.trim() : "";
      if (!a2aTaskId) {
        return rpcErr(rpcId, -32602, "params.id is required.", 400);
      }
      const row = await c.env.DB.prepare(
        `SELECT id, room_id, task_id, employee_id, state FROM a2a_tasks WHERE org_id = ? AND id = ?`,
      )
        .bind(orgId, a2aTaskId)
        .first<{
          id: string;
          room_id: string | null;
          task_id: string | null;
          employee_id: string;
          state: string;
        }>();
      if (!row) {
        return rpcErr(rpcId, -32004, "A2A task was not found.", 404);
      }
      const access = await assertA2ATaskAccess(c, orgId, principal, row, "task.cancel");
      if (!access.ok) {
        return rpcErr(rpcId, -32003, access.code, access.status);
      }
      if (
        principal.actorType === "employee" &&
        access.effectiveRoomId &&
        (await isRoomReadonly(c.env, orgId, access.effectiveRoomId, principal.actorId))
      ) {
        return rpcErr(rpcId, -32001, "NO_PERMISSION", 403);
      }
      if (
        principal.actorType === "employee" &&
        !access.isOrgOwnerOrAdmin &&
        !access.isTaskCreator &&
        row.employee_id !== principal.actorId
      ) {
        return rpcErr(rpcId, -32003, "FORBIDDEN", 403);
      }
      if (
        principal.authKind === "http" &&
        principal.actorType === "human" &&
        !access.isOrgOwnerOrAdmin
      ) {
        const canCancel = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
          orgId,
          actorType: "human",
          actorId: principal.actorId,
          action: "task.cancel",
          resourceType: access.effectiveRoomId ? "room" : "organization",
          resourceId: access.effectiveRoomId ?? orgId,
        });
        if (canCancel.decision !== "ALLOW") {
          return rpcErr(rpcId, -32003, "NO_PERMISSION", 403);
        }
      }
      if (row.task_id) {
        let cancelRes: { decision: string; reason: string };
        // V14 C2: with KUMIRO_V14_EVENT_IDEMPOTENCY a retried cancel reuses one key per
        // (actor, task), so the task DO replays its first decision instead of re-running.
        const cancelKey = isEventIdempotencyEnabled(c.env)
          ? await deriveIdempotentId(
              "a2ac_",
              [orgId, principal.actorType, principal.actorId, row.task_id, "cancel"],
              20,
            )
          : `a2ac_${randomHex(10)}`;
        try {
          cancelRes = await c.env.TASK.getByName(`tasks:${orgId}`).execute({
            orgId,
            actorType: principal.actorType,
            actorId: principal.actorId,
            idempotencyKey: cancelKey,
            command: "cancel",
            taskId: row.task_id,
            assigneeId: null,
            title: null,
            objective: null,
            roomId: null,
            dependsOn: [],
          });
        } catch {
          return rpcErr(rpcId, -32002, "Failed to cancel linked task.", 503);
        }
        if (cancelRes.decision !== "ALLOW") {
          const status =
            cancelRes.reason === "TENANT_BOUNDARY" || cancelRes.reason === "NOT_FOUND" ? 404 : 403;
          return rpcErr(rpcId, -32003, `Cancel denied: ${cancelRes.reason}`, status, {
            code: cancelRes.reason,
          });
        }
        await c.env.DB.prepare(
          `UPDATE a2a_tasks SET state = 'canceled', updated_at = ? WHERE org_id = ? AND id = ?`,
        )
          .bind(nowIso, orgId, a2aTaskId)
          .run();
      } else {
        const updated = await c.env.DB.prepare(
          `UPDATE a2a_tasks SET state = 'canceled', updated_at = ? WHERE id = ? AND org_id = ? AND state NOT IN ('completed', 'failed', 'canceled', 'rejected')`,
        )
          .bind(nowIso, a2aTaskId, orgId)
          .run();
        if (updated.meta.changes !== 1) {
          return rpcErr(rpcId, -32003, "INVALID_TRANSITION", 409, { code: "INVALID_TRANSITION" });
        }
      }
      return rpcOk(rpcId, {
        id: a2aTaskId,
        status: { state: "canceled", timestamp: nowIso },
      });
    }

    if (method === "tasks/pushNotificationConfig/set") {
      const a2aTaskId = typeof params.id === "string" ? params.id.trim() : "";
      const config =
        params.pushNotificationConfig &&
        typeof params.pushNotificationConfig === "object" &&
        !Array.isArray(params.pushNotificationConfig)
          ? (params.pushNotificationConfig as Record<string, unknown>)
          : null;
      const pushUrl = typeof config?.url === "string" ? config.url.trim() : "";
      const pushToken = typeof config?.token === "string" ? config.token : "";

      if (!a2aTaskId || !pushUrl) {
        return rpcErr(rpcId, -32602, "id and pushNotificationConfig.url are required.", 400);
      }
      if (pushToken.length > MAX_A2A_PUSH_TOKEN_CHARS || hasAsciiControlChar(pushToken)) {
        return rpcErr(
          rpcId,
          -32602,
          "pushNotificationConfig.token must be at most 2048 characters without control characters.",
          400,
        );
      }
      const row = await c.env.DB.prepare(
        `SELECT id, room_id, task_id, employee_id FROM a2a_tasks WHERE org_id = ? AND id = ?`,
      )
        .bind(orgId, a2aTaskId)
        .first<{
          id: string;
          room_id: string | null;
          task_id: string | null;
          employee_id: string;
        }>();
      if (!row) {
        return rpcErr(rpcId, -32004, "A2A task was not found.", 404);
      }
      const access = await assertA2ATaskAccess(c, orgId, principal, row, [
        "task.create",
        "task.accept",
      ]);
      if (!access.ok) {
        return rpcErr(rpcId, -32003, access.code, access.status);
      }
      if (
        principal.actorType === "employee" &&
        access.effectiveRoomId &&
        (await isRoomReadonly(c.env, orgId, access.effectiveRoomId, principal.actorId))
      ) {
        return rpcErr(rpcId, -32001, "NO_PERMISSION", 403);
      }
      if (
        principal.actorType === "employee" &&
        !access.isOrgOwnerOrAdmin &&
        !access.isTaskCreator &&
        row.employee_id !== principal.actorId
      ) {
        return rpcErr(rpcId, -32003, "FORBIDDEN", 403);
      }
      if (
        principal.authKind === "http" &&
        principal.actorType === "human" &&
        !access.isOrgOwnerOrAdmin
      ) {
        const orgStub = c.env.ORGANIZATION.getByName(`org:${orgId}`);
        const [canCreate, canAccept] = await Promise.all([
          orgStub.authorize({
            orgId,
            actorType: "human",
            actorId: principal.actorId,
            action: "task.create",
            resourceType: access.effectiveRoomId ? "room" : "organization",
            resourceId: access.effectiveRoomId ?? orgId,
          }),
          orgStub.authorize({
            orgId,
            actorType: "human",
            actorId: principal.actorId,
            action: "task.accept",
            resourceType: access.effectiveRoomId ? "room" : "organization",
            resourceId: access.effectiveRoomId ?? orgId,
          }),
        ]);
        if (canCreate.decision !== "ALLOW" && canAccept.decision !== "ALLOW") {
          return rpcErr(rpcId, -32003, "NO_PERMISSION", 403);
        }
      }
      const staticCheck = assertSafeWebhookUrl(pushUrl);
      if (!staticCheck.ok) {
        return rpcErr(rpcId, -32602, `Push URL rejected: ${staticCheck.reason}`, 400);
      }
      const rawKey = (c.env as Env & { WEBHOOK_ENCRYPTION_KEY?: string }).WEBHOOK_ENCRYPTION_KEY;
      const keyMaterial = typeof rawKey === "string" ? rawKey.trim() : "";
      if ((pushToken || isDeployedEnv(c.env.ENV)) && keyMaterial.length < 16) {
        return rpcErr(
          rpcId,
          -32002,
          pushToken
            ? "ENCRYPTION_KEY_UNCONFIGURED: WEBHOOK_ENCRYPTION_KEY (>=16 chars) is required to store pushToken."
            : "ENCRYPTION_KEY_UNCONFIGURED: WEBHOOK_ENCRYPTION_KEY (>=16 chars) is required in deployed environments.",
          503,
          { code: "ENCRYPTION_KEY_UNCONFIGURED" },
        );
      }
      const dnsFetcher: typeof fetch = (...a) => globalThis.fetch(...a);
      const safe = await resolveAndPinSafeEgressTarget(pushUrl, dnsFetcher, {
        requireDnsAnswer: true,
      });
      if (!safe.ok) {
        return rpcErr(rpcId, -32602, `Push URL rejected: ${safe.reason}`, 400);
      }
      let storedPushUrl = safe.url.toString();
      let encryptedToken: string | null = null;
      if (keyMaterial.length >= 16) {
        try {
          storedPushUrl = await protectSigningSecret(c.env, storedPushUrl);
          if (pushToken) {
            encryptedToken = await protectSigningSecret(c.env, pushToken);
          }
        } catch {
          return rpcErr(
            rpcId,
            -32002,
            "ENCRYPTION_KEY_UNCONFIGURED: Failed to encrypt push notification config.",
            503,
            { code: "ENCRYPTION_KEY_UNCONFIGURED" },
          );
        }
        if (
          !storedPushUrl.startsWith("enc:v1:") ||
          (pushToken && !encryptedToken?.startsWith("enc:v1:"))
        ) {
          return rpcErr(
            rpcId,
            -32002,
            "ENCRYPTION_KEY_UNCONFIGURED: Refusing to store unencrypted push notification config.",
            503,
            { code: "ENCRYPTION_KEY_UNCONFIGURED" },
          );
        }
      }
      const updated = await c.env.DB.prepare(
        `UPDATE a2a_tasks SET push_url = ?, push_token_hash = ?, updated_at = ? WHERE org_id = ? AND id = ?`,
      )
        .bind(storedPushUrl, encryptedToken, nowIso, orgId, a2aTaskId)
        .run();
      if (updated.meta.changes !== 1) {
        return rpcErr(rpcId, -32004, "A2A task was not found.", 404);
      }
      return rpcOk(rpcId, {
        id: a2aTaskId,
        pushNotificationConfig: { url: safe.url.toString() },
      });
    }

    return rpcErr(rpcId, -32601, `Method not found: ${method}`, 400);
  });
}

const A2A_PUSH_TIMEOUT_MS = 5_000;
const A2A_PUSH_CONCURRENCY = 4;

async function fetchA2AWithTimeout(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const fetchPromise = fetcher(url, { ...init, signal: controller.signal });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  fetchPromise
    .then((res) => {
      if (timedOut) {
        res.body?.cancel().catch(() => {});
      }
    })
    .catch(() => {});
  try {
    return await Promise.race([
      fetchPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error("A2A_PUSH_TIMEOUT"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** M5: Dispatch real A2A push notifications for linked tasks with 5s timeout and bounded concurrency. */
export async function dispatchA2APushNotifications(
  env: Env,
  orgId: string,
  taskId: string,
  eventType: string,
  payload: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
  timeoutMs: number = A2A_PUSH_TIMEOUT_MS,
  dnsFetcher: typeof fetch = (...a) => globalThis.fetch(...a),
): Promise<{ attempted: number; delivered: number }> {
  const rows = await env.DB.prepare(
    `SELECT id, push_url, push_token_hash, context_id, room_id
     FROM a2a_tasks
     WHERE org_id = ? AND task_id = ? AND push_url IS NOT NULL
     LIMIT 10`,
  )
    .bind(orgId, taskId)
    .all<{
      id: string;
      push_url: string;
      push_token_hash: string | null;
      context_id: string | null;
      room_id: string | null;
    }>();

  const targets = rows.results ?? [];
  let attempted = 0;
  let delivered = 0;
  let cursor = 0;
  const nowIso = new Date().toISOString();

  const worker = async () => {
    while (cursor < targets.length) {
      const row = targets[cursor++];
      if (!row) break;
      const outcome = await gateDirectPush(
        env,
        orgId,
        row.room_id ?? (typeof payload.room_id === "string" ? payload.room_id : null),
        "a2a_push",
        row.id,
        typeof payload.event_id === "string" ? payload.event_id : `${taskId}:${eventType}`,
        eventType,
        payload,
        fetcher,
        timeoutMs,
        dnsFetcher,
      );
      if (outcome) {
        if (outcome === "delivered") {
          attempted++;
          delivered++;
        }
        continue;
      }
      let targetUrl = row.push_url;
      let notificationToken: string | null = null;
      try {
        if (targetUrl.startsWith("enc:v1:")) {
          targetUrl = await revealSigningSecret(env, targetUrl);
        }
        if (row.push_token_hash?.startsWith("enc:v1:")) {
          notificationToken = await revealSigningSecret(env, row.push_token_hash);
        }
      } catch {
        continue;
      }
      const pinned = await resolveAndPinSafeEgressTarget(targetUrl, dnsFetcher, {
        requireDnsAnswer: true,
      });
      if (!pinned.ok) continue;
      attempted += 1;
      try {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "user-agent": "Kumiro-A2A/1.0",
          "x-kumiro-a2a-event": eventType,
        };
        if (notificationToken) {
          headers["x-a2a-notification-token"] = notificationToken;
        }
        const pinnedFetcher = createIpPinnedFetch(
          fetcher,
          pinned.hostname,
          pinned.pinnedIps,
          dnsFetcher,
        );
        const res = await fetchA2AWithTimeout(
          pinnedFetcher,
          pinned.url.toString(),
          {
            method: "POST",
            redirect: "manual",
            headers,
            body: JSON.stringify({
              id: row.id,
              contextId: row.context_id,
              task_id: taskId,
              event: eventType,
              timestamp: nowIso,
              data: payload,
            }),
          },
          timeoutMs,
        );
        if (res.status >= 200 && res.status < 300) {
          delivered += 1;
        }
        res.body?.cancel().catch(() => {});
      } catch {
        // Best-effort push; never blocks core event processing.
      }
    }
  };

  const poolSize = Math.min(A2A_PUSH_CONCURRENCY, targets.length);
  if (poolSize > 0) {
    await Promise.all(Array.from({ length: poolSize }, () => worker()));
  }
  return { attempted, delivered };
}
