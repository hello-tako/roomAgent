import { isId } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { assertEntitlement, denialBody, historyCutoffIso } from "./entitlements";
import {
  buildInboundEnvelope,
  evaluateInboundPolicy,
  isUnifiedAdaptersEnabled,
} from "./events/inbound-envelope";
import { randomHex, resolveGatewayPrincipal } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { limitedBody } from "./platform-control";
import { isUltraFlagEnabled } from "./ultra-flags";
import { moderateEmployeeMessageIfNeeded } from "./v11-moderation";
import { isDpopTaskTokenAuthorization, type DpopTaskTokenBinding } from "./v10-protocol-mesh";
import { recordServerUsageMeters } from "./w7-metering-billing";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const ACP_PROTOCOL_VERSION = "2026-01";
const MAX_ACP_BODY_BYTES = 65_536;
const ACP_MODES = new Set(["code", "architect", "ask", "daily"]);
// `initialize` (handshake) and `session/cancel` (in-flight task cancellation) are exempt.
const METERED_ACP_METHODS = new Set([
  "session/new",
  "session/prompt",
  "session/events",
  "fs/list_leases",
  "fs/read_artifact",
]);

type ResolvedAcpPrincipal = {
  ok: true;
  actorType: "human" | "employee";
  actorId: string;
  scopes: string[];
  authKind: "gateway" | "http";
  permissions?: Set<string>;
  roomId?: string | null;
  dpopBinding?: DpopTaskTokenBinding;
};

async function resolveAcpPrincipal(
  c: Ctx,
  orgId: string,
  requiredScope: string,
  binding?: { roomId?: string; taskId?: string },
): Promise<ResolvedAcpPrincipal | { ok: false; status: 401 | 403 | 404; code: string }> {
  const auth = c.req.header("authorization");
  const gw = await resolveGatewayPrincipal(c.env, auth, orgId, requiredScope, {
    request: c.req.raw,
    ...(binding?.roomId ? { roomId: binding.roomId } : {}),
    ...(binding?.taskId ? { taskId: binding.taskId } : {}),
  });
  if (gw.decision === "ALLOW") {
    return {
      ok: true,
      actorType: gw.actorType,
      actorId: gw.actorId,
      scopes: gw.scopes,
      authKind: "gateway",
      permissions: gw.permissions,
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
  const http = await resolveHttpPrincipal(
    c.env,
    orgId,
    auth,
    c.req.header("x-employee-id"),
    requiredScope,
    {
      request: c.req.raw,
      ...(binding?.roomId ? { roomId: binding.roomId } : {}),
    },
  );
  if (http.decision === "ALLOW" && http.actorType && http.actorId) {
    return {
      ok: true,
      actorType: http.actorType,
      actorId: http.actorId,
      scopes: [requiredScope],
      authKind: "http",
    };
  }
  if (http.reason === "TENANT_BOUNDARY") {
    return { ok: false, status: 404, code: "TENANT_BOUNDARY" };
  }
  if (
    http.reason === "NO_SCOPE" ||
    http.reason === "SUSPENDED_AGENT_DENY" ||
    http.reason === "CSRF_INVALID" ||
    http.reason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
    http.reason === "SCOPE_ATTENUATED_DENIED"
  ) {
    return { ok: false, status: 403, code: http.reason };
  }
  return { ok: false, status: 401, code: http.reason || "SESSION_INVALID" };
}

function rpcErr(
  id: string | number | null,
  code: number,
  message: string,
  status: 200 | 400 | 401 | 403 | 404 | 409 | 413 | 429 = 200,
): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function rpcOk(id: string | number | null, result: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function requiredScopeForAcpMethod(method: string): string {
  switch (method) {
    case "initialize":
    case "session/new":
    case "session/events":
    case "fs/list_leases":
      return "room.read";
    case "fs/read_artifact":
      return "artifact.read";
    case "session/prompt":
      return "room.message.send";
    case "session/cancel":
      return "task.cancel";
    default:
      return "room.read";
  }
}

export function registerAcpRoutes(app: ApiApp): void {
  // Public ACP capability discovery document
  app.get("/acp/v1/capabilities", (c) => {
    return c.json({
      protocol: "acp",
      protocolVersion: ACP_PROTOCOL_VERSION,
      server: { name: "kumiro-universal-gateway", version: "1.0.0" },
      transports: ["http-jsonrpc", "bridge-stdio"],
      authentication: { schemes: ["Bearer"] },
      modes: [...ACP_MODES],
      methods: [
        "initialize",
        "session/new",
        "session/prompt",
        "session/events",
        "session/cancel",
        "fs/list_leases",
        "fs/read_artifact",
      ],
    });
  });

  // Tenant-scoped ACP 2-way JSON-RPC 2.0 endpoint
  app.post("/orgs/:orgId/acp", async (c) => {
    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return rpcErr(null, -32004, "Organization was not found.", 404);
    }

    const rawBody = await limitedBody(c.req.raw, MAX_ACP_BODY_BYTES);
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

    const paramRoomId =
      typeof params.room_id === "string" && isId(params.room_id.trim(), "room")
        ? params.room_id.trim()
        : undefined;
    const paramTaskId =
      typeof params.task_id === "string" && isId(params.task_id.trim(), "task")
        ? params.task_id.trim()
        : undefined;
    const principal = await resolveAcpPrincipal(c, orgId, requiredScopeForAcpMethod(method), {
      ...(paramRoomId ? { roomId: paramRoomId } : {}),
      ...(paramTaskId ? { taskId: paramTaskId } : {}),
    });
    if (!principal.ok) {
      return rpcErr(rpcId, -32001, `Unauthorized: ${principal.code}`, principal.status);
    }

    if (METERED_ACP_METHODS.has(method)) {
      const toolCheck = await assertEntitlement(c.env, orgId, {
        kind: "tool_calls",
        consume: true,
      });
      if (!toolCheck.ok) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId,
            ...denialBody(c.get("requestId") ?? "", toolCheck.denial),
          }),
          {
            status: 402,
            headers: {
              "content-type": "application/json; charset=UTF-8",
              "cache-control": "no-store",
            },
          },
        );
      }
    }

    if (method === "initialize") {
      return rpcOk(rpcId, {
        protocolVersion: ACP_PROTOCOL_VERSION,
        serverInfo: { name: "kumiro-acp-gateway", version: "1.0.0" },
        agentCapabilities: {
          promptCapabilities: { text: true, taskCreation: true },
          workspaceCapabilities: { leases: true, artifacts: true, incrementalEvents: true },
          modes: [...ACP_MODES],
        },
        principal: {
          org_id: orgId,
          actor_type: principal.actorType,
          actor_id: principal.actorId,
          scopes: principal.scopes,
        },
      });
    }

    if (method === "session/new") {
      const roomId = typeof params.room_id === "string" ? params.room_id.trim() : "";
      const mode = typeof params.mode === "string" ? params.mode.trim() : "code";
      if (!isId(roomId, "room")) {
        return rpcErr(rpcId, -32602, "Valid room_id is required.", 400);
      }
      if (principal.roomId && roomId !== principal.roomId) {
        return rpcErr(rpcId, -32003, "Unauthorized: TOKEN_ROOM_SCOPE_MISMATCH", 403);
      }
      if (!ACP_MODES.has(mode)) {
        return rpcErr(rpcId, -32602, "Unsupported ACP session mode.", 400);
      }
      const snapshot = await c.env.ROOM.getByName(`room:${orgId}:${roomId}`).snapshot({
        orgId,
        roomId,
        actorType: principal.actorType,
        actorId: principal.actorId,
      });
      if (snapshot.decision !== "ALLOW") {
        return rpcErr(
          rpcId,
          -32003,
          `Room access denied: ${snapshot.reason}`,
          snapshot.reason === "TENANT_BOUNDARY" ? 404 : 403,
        );
      }
      return rpcOk(rpcId, {
        sessionId: `acp_${randomHex(12)}`,
        room_id: roomId,
        mode,
        head_seq: snapshot.headSeq,
        room: snapshot.room,
        active_tasks: snapshot.tasks.length,
      });
    }

    if (method === "session/prompt") {
      const roomId = typeof params.room_id === "string" ? params.room_id.trim() : "";
      const sessionId =
        typeof params.sessionId === "string" && params.sessionId.trim()
          ? params.sessionId.trim().slice(0, 64)
          : `acp_${randomHex(12)}`;
      const promptBlocks = Array.isArray(params.prompt) ? params.prompt : [];
      const textFromBlocks = promptBlocks
        .map((block) =>
          block &&
          typeof block === "object" &&
          typeof (block as Record<string, unknown>).text === "string"
            ? String((block as Record<string, unknown>).text)
            : "",
        )
        .filter(Boolean)
        .join("\n")
        .trim();
      const rawText =
        typeof params.text === "string" && params.text.trim() ? params.text.trim() : textFromBlocks;

      if (!isId(roomId, "room") || !rawText || rawText.length > 2000) {
        return rpcErr(
          rpcId,
          -32602,
          "Valid room_id and prompt text (1..2000 chars) are required.",
          400,
        );
      }
      // V14 C3: shared inbound policy (flag KUMIRO_V14_UNIFIED_ADAPTERS, default off).
      // ACP's own 2000-char cap above is stricter, so this only adds identity checks.
      if (isUnifiedAdaptersEnabled(c.env)) {
        const decision = evaluateInboundPolicy(
          buildInboundEnvelope({
            source: "acp",
            orgId,
            roomId,
            actorType: principal.actorType === "employee" ? "employee" : "human",
            actorId: principal.actorId,
            kind: "message",
            text: rawText,
            clientEventId: params.idempotency_key,
          }),
        );
        if (!decision.ok) {
          return rpcErr(rpcId, -32602, `Invalid prompt: ${decision.code}`, 400);
        }
      }
      if (principal.roomId && roomId !== principal.roomId) {
        return rpcErr(rpcId, -32003, "Unauthorized: TOKEN_ROOM_SCOPE_MISMATCH", 403);
      }
      const promptTaskId =
        typeof params.task_id === "string" && isId(params.task_id, "task") ? params.task_id : null;
      if (principal.roomId && promptTaskId) {
        const linkedTask = await c.env.DB.prepare(
          `SELECT room_id FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
        )
          .bind(orgId, promptTaskId)
          .first<{ room_id: string | null }>();
        if (!linkedTask) {
          return rpcErr(rpcId, -32004, "Task was not found.", 404);
        }
        if (linkedTask.room_id !== principal.roomId) {
          return rpcErr(rpcId, -32003, "Unauthorized: TOKEN_ROOM_SCOPE_MISMATCH", 403);
        }
      }

      if (params.create_task === true) {
        if (principal.authKind === "gateway") {
          const hasTaskCreate =
            principal.permissions?.has("task.create") ?? principal.scopes.includes("task.create");
          if (!hasTaskCreate) {
            return rpcErr(rpcId, -32001, "Unauthorized: NO_SCOPE (task.create required)", 403);
          }
        } else if (principal.actorType === "employee") {
          const taskAuth = await resolveHttpPrincipal(
            c.env,
            orgId,
            c.req.header("authorization"),
            c.req.header("x-employee-id"),
            "task.create",
            { request: c.req.raw, roomId },
          );
          if (taskAuth.decision !== "ALLOW") {
            return rpcErr(rpcId, -32001, `Unauthorized: ${taskAuth.reason || "NO_SCOPE"}`, 403);
          }
        } else if (principal.actorType === "human") {
          const canCreate = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
            orgId,
            actorType: "human",
            actorId: principal.actorId,
            action: "task.create",
            resourceType: "room",
            resourceId: roomId,
          });
          if (canCreate.decision !== "ALLOW") {
            return rpcErr(
              rpcId,
              -32003,
              `Unauthorized: ${canCreate.reason || "NO_PERMISSION"}`,
              canCreate.reason === "TENANT_BOUNDARY" ? 404 : 403,
            );
          }
        }
      }

      const idempotencyKey =
        typeof params.idempotency_key === "string" &&
        /^[A-Za-z0-9_-]{8,80}$/.test(params.idempotency_key)
          ? params.idempotency_key
          : `acpmsg_${randomHex(10)}`;
      const replyToSeq = typeof params.reply_to_seq === "number" ? params.reply_to_seq : null;

      if (principal.actorType === "employee") {
        const moderation = await moderateEmployeeMessageIfNeeded(c.env, {
          orgId,
          roomId,
          employeeId: principal.actorId,
          body: rawText,
          metadata: {
            source: "acp",
            idempotency_key: idempotencyKey,
            ...(promptTaskId ? { task_id: promptTaskId } : {}),
            ...(replyToSeq !== null ? { reply_to_seq: replyToSeq } : {}),
          },
        });
        if (moderation.action === "deny") {
          return rpcErr(
            rpcId,
            -32003,
            `${moderation.code}: ${moderation.message}`,
            moderation.status,
          );
        }
        if (moderation.action === "queued") {
          return rpcOk(rpcId, {
            sessionId,
            stopReason: "pending_approval",
            status: moderation.status,
            room_id: roomId,
            pending_message_id: moderation.id,
            created_at: moderation.created_at,
          });
        }
      }

      const posted = await c.env.ROOM.getByName(`room:${orgId}:${roomId}`).postMessage({
        orgId,
        roomId,
        actorType: principal.actorType,
        actorId: principal.actorId,
        body: rawText,
        idempotencyKey,
        replyToSeq,
        taskId: promptTaskId,
      });
      if (posted.decision !== "ALLOW" || !posted.event) {
        return rpcErr(
          rpcId,
          -32003,
          `Prompt rejected: ${posted.reason}`,
          posted.reason === "TENANT_BOUNDARY" ? 404 : 403,
        );
      }
      if (
        !posted.duplicate &&
        principal.actorType === "employee" &&
        isUltraFlagEnabled(c.env, "W7_METERING_V2_ENABLED")
      ) {
        await recordServerUsageMeters(c.env, orgId, { agent_messages: 1 }).catch(() => {});
      }

      let createdTaskId: string | null = null;
      if (params.create_task === true) {
        const title =
          typeof params.task_title === "string" && params.task_title.trim()
            ? params.task_title.trim().slice(0, 120)
            : rawText.slice(0, 120);
        const created = await c.env.TASK.getByName(`tasks:${orgId}`).execute({
          orgId,
          actorType: principal.actorType,
          actorId: principal.actorId,
          idempotencyKey: `acptsk_${randomHex(10)}`,
          command: "create",
          taskId: null,
          assigneeId: null,
          title,
          objective: rawText,
          roomId,
          dependsOn: [],
        });
        if (created.decision === "ALLOW" && created.taskId) {
          createdTaskId = created.taskId;
        }
      }

      return rpcOk(rpcId, {
        sessionId,
        stopReason: "end_turn",
        room_id: roomId,
        message_seq: posted.event.seq,
        event_id: posted.event.event_id,
        duplicate: posted.duplicate,
        task_id: createdTaskId,
      });
    }

    if (method === "session/events") {
      const roomId = typeof params.room_id === "string" ? params.room_id.trim() : "";
      const afterSeq =
        typeof params.after_seq === "number" &&
        Number.isInteger(params.after_seq) &&
        params.after_seq >= 0
          ? params.after_seq
          : 0;
      if (!isId(roomId, "room")) {
        return rpcErr(rpcId, -32602, "Valid room_id is required.", 400);
      }
      if (principal.roomId && roomId !== principal.roomId) {
        return rpcErr(rpcId, -32003, "Unauthorized: TOKEN_ROOM_SCOPE_MISMATCH", 403);
      }
      const minCreatedAt = await historyCutoffIso(c.env, orgId);
      const log = await c.env.ROOM.getByName(`room:${orgId}:${roomId}`).eventsSince({
        orgId,
        roomId,
        actorType: principal.actorType,
        actorId: principal.actorId,
        afterSeq,
        ...(minCreatedAt ? { minCreatedAt } : {}),
      });
      if (log.decision !== "ALLOW") {
        return rpcErr(
          rpcId,
          -32003,
          `Room events denied: ${log.reason}`,
          log.reason === "TENANT_BOUNDARY" ? 404 : 403,
        );
      }
      return rpcOk(rpcId, {
        room_id: roomId,
        head_seq: log.seq,
        events: log.events.slice(0, 50),
      });
    }

    if (method === "session/cancel") {
      const taskId = typeof params.task_id === "string" ? params.task_id.trim() : "";
      if (!isId(taskId, "task")) {
        return rpcErr(rpcId, -32602, "Valid task_id is required.", 400);
      }
      if (principal.roomId) {
        const taskRow = await c.env.DB.prepare(
          `SELECT room_id FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
        )
          .bind(orgId, taskId)
          .first<{ room_id: string | null }>();
        if (!taskRow) {
          return rpcErr(rpcId, -32004, "Task was not found.", 404);
        }
        if (taskRow.room_id !== principal.roomId) {
          return rpcErr(rpcId, -32003, "Unauthorized: TOKEN_ROOM_SCOPE_MISMATCH", 403);
        }
      }
      const res = await c.env.TASK.getByName(`tasks:${orgId}`).execute({
        orgId,
        actorType: principal.actorType,
        actorId: principal.actorId,
        idempotencyKey: `acpcan_${randomHex(10)}`,
        command: "cancel",
        taskId,
        assigneeId: null,
        title: null,
        objective: null,
        roomId: null,
        dependsOn: [],
      });
      if (res.decision !== "ALLOW") {
        return rpcErr(rpcId, -32003, `Cancel rejected: ${res.reason}`, 403);
      }
      return rpcOk(rpcId, {
        task_id: taskId,
        state: res.state,
        cancelled: true,
      });
    }

    if (method === "fs/list_leases") {
      let roomId: string | null = paramRoomId ?? null;
      if (principal.dpopBinding) {
        if (params.room_id !== undefined && params.room_id !== null && !paramRoomId) {
          return rpcErr(rpcId, -32602, "Valid room_id is required.", 400);
        }
        if (paramRoomId && paramRoomId !== principal.dpopBinding.roomId) {
          return rpcErr(rpcId, -32003, "Lease listing denied: SCOPE_ATTENUATED_DENIED", 403);
        }
        roomId = principal.dpopBinding.roomId;
      } else if (principal.roomId) {
        if (params.room_id !== undefined && params.room_id !== null && !paramRoomId) {
          return rpcErr(rpcId, -32602, "Valid room_id is required.", 400);
        }
        if (paramRoomId && paramRoomId !== principal.roomId) {
          return rpcErr(rpcId, -32003, "Lease listing denied: TOKEN_ROOM_SCOPE_MISMATCH", 403);
        }
        roomId = principal.roomId;
      }
      if (principal.actorType === "employee") {
        const res = await c.env.TASK.getByName(`tasks:${orgId}`).listLeases({
          orgId,
          employeeId: principal.actorId,
          roomId,
          repo: null,
          ...(principal.dpopBinding ? { onlyMine: true } : {}),
        });
        if (res.decision !== "ALLOW") {
          return rpcErr(rpcId, -32003, "Lease listing denied.", 403);
        }
        const filteredLeases = principal.dpopBinding
          ? res.leases.filter(
              (lease) =>
                lease.taskId === principal.dpopBinding!.taskId &&
                lease.employeeId === principal.actorId &&
                (lease.roomId === null || lease.roomId === principal.dpopBinding!.roomId),
            )
          : principal.roomId
            ? res.leases.filter((lease) => lease.roomId === principal.roomId)
            : res.leases;
        return rpcOk(rpcId, { leases: filteredLeases.slice(0, 50) });
      }
      const nowIso = new Date().toISOString();
      const rows = await c.env.DB.prepare(
        `SELECT id AS lease_id, room_id, task_id, employee_id, repo, paths_json, status, expires_at
         FROM leases
         WHERE org_id = ? AND status = 'active' AND expires_at > ?
           AND (? IS NULL OR room_id = ?)
         ORDER BY expires_at ASC LIMIT 50`,
      )
        .bind(orgId, nowIso, roomId, roomId)
        .all<{
          lease_id: string;
          room_id: string | null;
          task_id: string;
          employee_id: string;
          repo: string;
          paths_json: string;
          status: string;
          expires_at: string;
        }>();
      return rpcOk(rpcId, {
        leases: rows.results.map((r) => ({
          lease_id: r.lease_id,
          room_id: r.room_id,
          task_id: r.task_id,
          employee_id: r.employee_id,
          repo: r.repo,
          paths: JSON.parse(r.paths_json) as string[],
          status: r.status,
          expires_at: r.expires_at,
        })),
      });
    }

    if (method === "fs/read_artifact") {
      const artifactId = typeof params.artifact_id === "string" ? params.artifact_id.trim() : "";
      if (!isId(artifactId, "art")) {
        return rpcErr(rpcId, -32602, "Valid artifact_id is required.", 400);
      }
      const row = await c.env.DB.prepare(
        `SELECT a.id, a.room_id, a.task_id, a.canonical_version,
                v.sha256, v.media_type, v.size, v.filename, v.created_at,
                t.room_id AS task_room_id
         FROM artifacts a
         JOIN artifact_versions v
           ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
         LEFT JOIN tasks t
           ON t.org_id = a.org_id AND t.id = a.task_id
         WHERE a.org_id = ? AND a.id = ?`,
      )
        .bind(orgId, artifactId)
        .first<{
          id: string;
          room_id: string | null;
          task_id: string | null;
          canonical_version: number;
          sha256: string;
          media_type: string;
          size: number;
          filename: string | null;
          created_at: string;
          task_room_id: string | null;
        }>();
      if (!row) {
        return rpcErr(rpcId, -32004, "Artifact was not found.", 404);
      }
      const effectiveRoomId = row.room_id ?? row.task_room_id;
      if (principal.dpopBinding) {
        if (
          !effectiveRoomId ||
          effectiveRoomId !== principal.dpopBinding.roomId ||
          !row.task_id ||
          row.task_id !== principal.dpopBinding.taskId
        ) {
          return rpcErr(rpcId, -32003, "Artifact access denied: SCOPE_ATTENUATED_DENIED", 403);
        }
      } else if (principal.roomId && (!effectiveRoomId || effectiveRoomId !== principal.roomId)) {
        return rpcErr(rpcId, -32003, "Artifact access denied: TOKEN_ROOM_SCOPE_MISMATCH", 403);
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
          return rpcErr(rpcId, -32004, "Artifact was not found.", 404);
        }
        if (principal.actorType === "employee") {
          if (!roomRow.employee_joined) {
            return rpcErr(rpcId, -32003, "Artifact access denied: NOT_MEMBER", 403);
          }
        } else {
          const isOrgOwnerOrAdmin =
            principal.actorId === roomRow.owner ||
            roomRow.human_org_role === "owner" ||
            roomRow.human_org_role === "admin";
          const hasRoomRole = Boolean(roomRow.human_org_role && roomRow.room_role);
          if (!isOrgOwnerOrAdmin && !hasRoomRole) {
            return rpcErr(rpcId, -32003, "Artifact access denied: FORBIDDEN", 403);
          }
          if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
            const w7 = await enforceW7RoomRbacIfEnabled(
              c.env,
              orgId,
              principal.actorId,
              effectiveRoomId,
              "artifact.read",
            );
            if (!w7.allow) {
              return rpcErr(rpcId, -32003, `Artifact access denied: ${w7.reason}`, 403);
            }
          }
        }
      } else {
        if (principal.actorType !== "human") {
          return rpcErr(rpcId, -32003, "Artifact access denied: FORBIDDEN", 403);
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
          return rpcErr(rpcId, -32004, "Artifact was not found.", 404);
        }
        const isOrgOwnerOrAdmin =
          principal.actorId === orgRow.owner ||
          orgRow.human_org_role === "owner" ||
          orgRow.human_org_role === "admin";
        if (!isOrgOwnerOrAdmin) {
          return rpcErr(rpcId, -32003, "Artifact access denied: FORBIDDEN", 403);
        }
      }
      return rpcOk(rpcId, {
        artifact: {
          id: row.id,
          room_id: row.room_id,
          task_id: row.task_id,
          canonical_version: row.canonical_version,
          sha256: row.sha256,
          media_type: row.media_type,
          size: row.size,
          filename: row.filename,
          created_at: row.created_at,
        },
      });
    }

    return rpcErr(rpcId, -32601, `Method not found: ${method}`, 400);
  });
}
