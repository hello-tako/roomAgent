import { isId } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { randomHex, resolveGatewayPrincipal } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { isUltraFlagEnabled } from "./ultra-flags";
import { recordServerUsageMeters } from "./w7-metering-billing";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const ACP_PROTOCOL_VERSION = "2026-01";
const ACP_MODES = new Set(["code", "architect", "ask", "daily"]);

async function resolveAcpPrincipal(
  c: Ctx,
  orgId: string,
  requiredScope: string,
): Promise<
  | { ok: true; actorType: "human" | "employee"; actorId: string; scopes: string[] }
  | { ok: false; status: 401 | 403 | 404; code: string }
> {
  const auth = c.req.header("authorization");
  const gw = await resolveGatewayPrincipal(c.env, auth, orgId, requiredScope);
  if (gw.decision === "ALLOW") {
    return { ok: true, actorType: gw.actorType, actorId: gw.actorId, scopes: gw.scopes };
  }
  if (gw.reason === "TENANT_BOUNDARY") {
    return { ok: false, status: 404, code: "TENANT_BOUNDARY" };
  }
  if (gw.reason === "NO_SCOPE" || gw.reason === "SUSPENDED_AGENT_DENY") {
    return { ok: false, status: 403, code: gw.reason };
  }
  const http = await resolveHttpPrincipal(
    c.env,
    orgId,
    auth,
    c.req.header("x-employee-id"),
    requiredScope,
  );
  if (http.decision === "ALLOW" && http.actorType && http.actorId) {
    return {
      ok: true,
      actorType: http.actorType,
      actorId: http.actorId,
      scopes: [requiredScope],
    };
  }
  return { ok: false, status: 401, code: http.reason || "SESSION_INVALID" };
}

function rpcErr(
  id: string | number | null,
  code: number,
  message: string,
  status: 200 | 400 | 401 | 403 | 404 = 200,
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

    let body: unknown;
    try {
      body = await c.req.json();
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

    const principal = await resolveAcpPrincipal(c, orgId, requiredScopeForAcpMethod(method));
    if (!principal.ok) {
      return rpcErr(rpcId, -32001, `Unauthorized: ${principal.code}`, principal.status);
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

      const idempotencyKey =
        typeof params.idempotency_key === "string" &&
        /^[A-Za-z0-9_-]{8,80}$/.test(params.idempotency_key)
          ? params.idempotency_key
          : `acpmsg_${randomHex(10)}`;

      const posted = await c.env.ROOM.getByName(`room:${orgId}:${roomId}`).postMessage({
        orgId,
        roomId,
        actorType: principal.actorType,
        actorId: principal.actorId,
        body: rawText,
        idempotencyKey,
        replyToSeq: typeof params.reply_to_seq === "number" ? params.reply_to_seq : null,
        taskId:
          typeof params.task_id === "string" && isId(params.task_id, "task")
            ? params.task_id
            : null,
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
      const log = await c.env.ROOM.getByName(`room:${orgId}:${roomId}`).eventsSince({
        orgId,
        roomId,
        actorType: principal.actorType,
        actorId: principal.actorId,
        afterSeq,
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
      const roomId =
        typeof params.room_id === "string" && isId(params.room_id, "room") ? params.room_id : null;
      if (principal.actorType === "employee") {
        const res = await c.env.TASK.getByName(`tasks:${orgId}`).listLeases({
          orgId,
          employeeId: principal.actorId,
          roomId,
          repo: null,
        });
        if (res.decision !== "ALLOW") {
          return rpcErr(rpcId, -32003, "Lease listing denied.", 403);
        }
        return rpcOk(rpcId, { leases: res.leases.slice(0, 50) });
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
                v.sha256, v.media_type, v.size, v.filename, v.created_at
         FROM artifacts a
         JOIN artifact_versions v
           ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
         WHERE a.org_id = ? AND a.id = ?`,
      )
        .bind(orgId, artifactId)
        .first<Record<string, string | number | null>>();
      if (!row) {
        return rpcErr(rpcId, -32004, "Artifact was not found.", 404);
      }
      return rpcOk(rpcId, { artifact: row });
    }

    return rpcErr(rpcId, -32601, `Method not found: ${method}`, 400);
  });
}
