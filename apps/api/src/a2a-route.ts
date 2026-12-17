import { isId, sha256Hex } from "@ai-company/domain";
import { isRoomReadonly } from "@ai-company/organization";
import type { Context, Hono } from "hono";
import { randomHex, resolveGatewayPrincipal } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { gateDirectPush } from "./push-queue";
import { isUltraFlagEnabled } from "./ultra-flags";
import { isV7GatewayEnabled } from "./v7-flag";
import { assertSafeWebhookUrl } from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

async function resolveA2APrincipal(
  c: Ctx,
  orgId: string,
  requiredScope: string,
): Promise<
  | { ok: true; actorType: "human" | "employee"; actorId: string }
  | { ok: false; status: 401 | 403 | 404; code: string }
> {
  const auth = c.req.header("authorization");
  const gw = await resolveGatewayPrincipal(c.env, auth, orgId, requiredScope);
  if (gw.decision === "ALLOW") {
    return { ok: true, actorType: gw.actorType, actorId: gw.actorId };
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
    return { ok: true, actorType: http.actorType, actorId: http.actorId };
  }
  return { ok: false, status: 401, code: http.reason || "SESSION_INVALID" };
}

function rpcErr(
  id: string | number | null,
  code: number,
  message: string,
  status: 200 | 400 | 401 | 403 | 404 = 200,
) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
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
    });
  });

  // A2A 1.0 JSON-RPC 2.0 Gateway
  app.post("/orgs/:orgId/a2a", async (c) => {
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

    const requiredScope =
      method === "message/send"
        ? "task.create"
        : method === "tasks/cancel"
          ? "task.cancel"
          : "task.read";

    const principal = await resolveA2APrincipal(c, orgId, requiredScope);
    if (!principal.ok) {
      return rpcErr(rpcId, -32001, `Unauthorized: ${principal.code}`, principal.status);
    }

    const nowIso = new Date().toISOString();
    // A2A persists its own records even when no canonical task is created.
    if (principal.actorType === "employee" && method !== "tasks/get") {
      const roomId =
        method === "message/send"
          ? typeof params.room_id === "string" && isId(params.room_id, "room") && params.room_id
          : typeof params.id === "string" &&
            (await c.env.DB.prepare("SELECT room_id FROM a2a_tasks WHERE org_id=? AND id=?")
              .bind(orgId, params.id.trim())
              .first<string>("room_id"));
      if (roomId && (await isRoomReadonly(c.env, orgId, roomId, principal.actorId)))
        return rpcErr(rpcId, -32001, "NO_PERMISSION", 403);
    }

    if (method === "message/send") {
      const employeeId =
        typeof params.employee_id === "string"
          ? params.employee_id.trim()
          : principal.actorType === "employee"
            ? principal.actorId
            : "";
      const roomId =
        typeof params.room_id === "string" && isId(params.room_id, "room") ? params.room_id : null;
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
      const emp = await c.env.DB.prepare(
        `SELECT id FROM employees WHERE org_id = ? AND id = ? AND status = 'active'`,
      )
        .bind(orgId, employeeId)
        .first();
      if (!emp) {
        return rpcErr(rpcId, -32004, "Target employee was not found.", 404);
      }

      const parts = Array.isArray(message.parts) ? message.parts : [];
      const firstText = parts.find(
        (p): p is { text: string } =>
          !!p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string",
      )?.text;

      let linkedTaskId: string | null = null;
      if (roomId && firstText) {
        const created = await c.env.TASK.getByName(`tasks:${orgId}`).execute({
          orgId,
          actorType: principal.actorType,
          actorId: principal.actorId,
          idempotencyKey: `a2a_${randomHex(10)}`,
          command: "create",
          taskId: null,
          assigneeId: null,
          title: firstText.slice(0, 120),
          objective: firstText.slice(0, 2000),
          roomId,
          dependsOn: [],
        });
        if (created.decision === "ALLOW" && created.taskId) {
          linkedTaskId = created.taskId;
        }
      }

      const a2aTaskId = `a2a_${randomHex(16)}`;
      await c.env.DB.prepare(
        `INSERT INTO a2a_tasks
           (id, org_id, room_id, task_id, employee_id, context_id, state, last_message_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'submitted', ?, ?, ?)`,
      )
        .bind(
          a2aTaskId,
          orgId,
          roomId,
          linkedTaskId,
          employeeId,
          contextId,
          JSON.stringify(message),
          nowIso,
          nowIso,
        )
        .run();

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
        `SELECT id, task_id, state FROM a2a_tasks WHERE org_id = ? AND id = ?`,
      )
        .bind(orgId, a2aTaskId)
        .first<{ id: string; task_id: string | null; state: string }>();
      if (!row) {
        return rpcErr(rpcId, -32004, "A2A task was not found.", 404);
      }
      await c.env.DB.prepare(
        `UPDATE a2a_tasks SET state = 'canceled', updated_at = ? WHERE org_id = ? AND id = ?`,
      )
        .bind(nowIso, orgId, a2aTaskId)
        .run();
      if (row.task_id) {
        await c.env.TASK.getByName(`tasks:${orgId}`)
          .execute({
            orgId,
            actorType: principal.actorType,
            actorId: principal.actorId,
            idempotencyKey: `a2ac_${randomHex(10)}`,
            command: "cancel",
            taskId: row.task_id,
            assigneeId: null,
            title: null,
            objective: null,
            roomId: null,
            dependsOn: [],
          })
          .catch(() => {});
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
      const safe = assertSafeWebhookUrl(pushUrl);
      if (!safe.ok) {
        return rpcErr(rpcId, -32602, `Push URL rejected: ${safe.reason}`, 400);
      }
      const tokenHash = pushToken ? await sha256Hex(pushToken) : null;
      const updated = await c.env.DB.prepare(
        `UPDATE a2a_tasks SET push_url = ?, push_token_hash = ?, updated_at = ? WHERE org_id = ? AND id = ?`,
      )
        .bind(safe.url.toString(), tokenHash, nowIso, orgId, a2aTaskId)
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetcher(url, { ...init, signal: controller.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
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
): Promise<{ attempted: number; delivered: number }> {
  const rows = await env.DB.prepare(
    `SELECT id, push_url, context_id, room_id
     FROM a2a_tasks
     WHERE org_id = ? AND task_id = ? AND push_url IS NOT NULL
     LIMIT 10`,
  )
    .bind(orgId, taskId)
    .all<{ id: string; push_url: string; context_id: string | null; room_id: string | null }>();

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
      );
      if (outcome) {
        if (outcome === "delivered") {
          attempted++;
          delivered++;
        }
        continue;
      }
      const safe = assertSafeWebhookUrl(row.push_url);
      if (!safe.ok) continue;
      attempted += 1;
      try {
        const res = await fetchA2AWithTimeout(
          fetcher,
          safe.url.toString(),
          {
            method: "POST",
            redirect: "manual",
            headers: {
              "content-type": "application/json",
              "user-agent": "Kumiro-A2A/1.0",
              "x-kumiro-a2a-event": eventType,
            },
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
