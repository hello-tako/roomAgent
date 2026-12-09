import { isId, sha256Hex } from "@ai-company/domain";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { RoomEnvelope } from "@ai-company/room";
import type { Hono } from "hono";
import { z } from "zod";

type ApiApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;

export const MCP_PROTOCOL_LATEST = "2026-07-28";
const SDK_PROTOCOL_LATEST = "2025-11-25";
const MAX_BODY_BYTES = 65_536;
const MAX_WAITERS_PER_ROOM = 50;
export const MIN_POLL_INTERVAL_MS = 250;

const MCP_INSTRUCTIONS =
  "Call room_wait after every step. Reply only when mentioned or assigned. Acquire a lease before editing files. Work on your own branch. Submit work with artifact_submit. Never paste secrets into the room.";

const ALL_M1_TOOLS = new Set([
  "room_join",
  "room_whoami",
  "room_say",
  "room_wait",
  "room_history",
  "room_leave",
]);

const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{8,80}$/;
const SKILL_RE = /^[a-z0-9-]{2,24}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;

type McpErrorCode =
  | "SESSION_INVALID"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VALIDATION"
  | "JOIN_CODE_INVALID"
  | "JOIN_CODE_EXPIRED"
  | "ROOM_PAUSED"
  | "AGENT_MUTED"
  | "BUDGET_EXCEEDED"
  | "TURN_CAP"
  | "LEASE_CONFLICT"
  | "LEASE_EXPIRED"
  | "TASK_STATE"
  | "HANDOFF_CAP"
  | "SELF_APPROVAL"
  | "RATE_LIMITED"
  | "CONFLICT_IDEMPOTENCY";

interface AuthenticatedEmployee {
  orgId: string;
  employeeId: string;
  token: string;
  sessionId: string;
  roles: string[];
  permissions: Set<string>;
}

interface SessionFallback {
  bearer: string;
  employeeId: string;
}

const activeWaitersByRoom = new Map<string, number>();

export function activeRoomWaitersForTest(roomId: string): number {
  return activeWaitersByRoom.get(roomId) ?? 0;
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status: number,
  data?: Record<string, unknown>,
  protocolVersion?: string,
): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (protocolVersion) {
    headers["mcp-protocol-version"] = protocolVersion;
  }
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: data ? { code, message, data } : { code, message },
    }),
    { status, headers },
  );
}

function toolOk(structured: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

function toolErr(code: McpErrorCode, message: string, retryAfterMs?: number) {
  const structured: Record<string, unknown> = { code, message };
  if (retryAfterMs !== undefined) {
    structured.retry_after_ms = retryAfterMs;
  }
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

function mapRoomDeny(reason: string): { code: McpErrorCode; message: string } {
  switch (reason) {
    case "IDEMPOTENCY_MISMATCH":
      return {
        code: "CONFLICT_IDEMPOTENCY",
        message: "Idempotency key was reused with different arguments.",
      };
    case "RATE_LIMITED":
    case "THROTTLED":
      return { code: "RATE_LIMITED", message: "Too many concurrent requests." };
    case "BUDGET_EXCEEDED":
    case "ROOM_BUDGET_EXCEEDED":
      return { code: "BUDGET_EXCEEDED", message: "Room message budget was exceeded." };
    case "ROOM_PAUSED":
      return { code: "ROOM_PAUSED", message: "Room is paused." };
    case "AGENT_MUTED":
      return { code: "AGENT_MUTED", message: "Agent is muted in this room." };
    case "INVALID_INPUT":
    case "INVALID_SEQUENCE":
      return { code: "VALIDATION", message: "Request arguments are not valid." };
    case "TENANT_BOUNDARY":
    case "NOT_MEMBER":
    case "NO_PERMISSION":
    case "SUSPENDED_AGENT_DENY":
      return { code: "FORBIDDEN", message: "Access to this room is forbidden." };
    default:
      return { code: "FORBIDDEN", message: "Room operation was rejected." };
  }
}

function extractSessionFallback(parsed: Record<string, unknown>): {
  present: boolean;
  value: SessionFallback | null;
} {
  if (parsed.method !== "tools/call") {
    return { present: false, value: null };
  }
  const params = parsed.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { present: false, value: null };
  }
  const args = (params as Record<string, unknown>).arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { present: false, value: null };
  }
  const argRecord = args as Record<string, unknown>;
  if (!("session" in argRecord) || argRecord.session === undefined) {
    return { present: false, value: null };
  }
  const raw = argRecord.session;
  delete argRecord.session;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { present: true, value: null };
  }
  const sessionRecord = raw as Record<string, unknown>;
  const bearer =
    typeof sessionRecord.bearer === "string"
      ? sessionRecord.bearer
      : typeof sessionRecord.token === "string"
        ? sessionRecord.token
        : "";
  const employeeId = typeof sessionRecord.employee_id === "string" ? sessionRecord.employee_id : "";
  if (!HEX_64_RE.test(bearer) || !isId(employeeId, "emp")) {
    return { present: true, value: null };
  }
  return { present: true, value: { bearer, employeeId } };
}

async function resolveMcpEmployee(
  env: Env,
  authorization: string | undefined,
  headerEmployeeId: string | undefined,
  fallback: { present: boolean; value: SessionFallback | null },
): Promise<
  | { state: "unjoined" }
  | { state: "invalid" }
  | { state: "joined"; employee: AuthenticatedEmployee }
> {
  const hasAuthHeader = authorization !== undefined && authorization.length > 0;
  const hasEmpHeader = headerEmployeeId !== undefined && headerEmployeeId.length > 0;

  let token: string;
  let employeeId: string;
  if (hasAuthHeader || hasEmpHeader) {
    if (!authorization?.startsWith("Bearer ") || !headerEmployeeId) {
      return { state: "invalid" };
    }
    token = authorization.slice("Bearer ".length).trim();
    employeeId = headerEmployeeId.trim();
  } else if (fallback.present) {
    if (!fallback.value) {
      return { state: "invalid" };
    }
    token = fallback.value.bearer;
    employeeId = fallback.value.employeeId;
  } else {
    return { state: "unjoined" };
  }

  if (!HEX_64_RE.test(token) || !isId(employeeId, "emp")) {
    return { state: "invalid" };
  }

  const employeeRow = await env.DB.prepare(`SELECT org_id FROM employees WHERE id = ?`)
    .bind(employeeId)
    .first<{ org_id: string }>();
  if (!employeeRow || !isId(employeeRow.org_id, "org")) {
    return { state: "invalid" };
  }
  const orgId = employeeRow.org_id;

  const verified = await env.AGENT.getByName(`agent:${orgId}:${employeeId}`).verify({
    orgId,
    employeeId,
    token,
    scope: "",
  });
  if (verified.decision !== "ALLOW" || !verified.sessionId) {
    return { state: "invalid" };
  }

  const described = await env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
    orgId,
    actorType: "employee",
    actorId: employeeId,
  });
  if (described.decision !== "ALLOW") {
    return { state: "invalid" };
  }

  return {
    state: "joined",
    employee: {
      orgId,
      employeeId,
      token,
      sessionId: verified.sessionId,
      roles: described.roles,
      permissions: new Set(described.permissions),
    },
  };
}

function permittedToolsFor(employee: AuthenticatedEmployee | null): Set<string> {
  if (!employee) {
    return new Set(["room_join", "room_whoami"]);
  }
  const allowed = new Set<string>(["room_whoami"]);
  if (employee.permissions.has("room.read")) {
    allowed.add("room_wait");
    allowed.add("room_history");
    allowed.add("room_leave");
  }
  if (employee.permissions.has("room.message.send")) {
    allowed.add("room_say");
  }
  return allowed;
}

function parseJsonArray<T>(raw: unknown): T[] | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : undefined;
  } catch {
    return undefined;
  }
}

function formatEventForMcp(event: RoomEnvelope): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event.data)) {
    if (key === "mentions_json") {
      const mentions = parseJsonArray<string>(value);
      if (mentions) data.mentions = mentions;
    } else if (key === "attachments_json") {
      const attachments = parseJsonArray<Record<string, unknown>>(value);
      if (attachments) data.attachments = attachments;
    } else {
      data[key] = value;
    }
  }
  return {
    v: event.v,
    type: event.type,
    event_id: event.event_id,
    seq: event.seq,
    data,
  };
}

function isRelevantEvent(
  event: RoomEnvelope,
  employeeId: string,
  assignedTaskIds: ReadonlySet<string>,
): boolean {
  const type = event.type;
  if (type === "room.paused" || type === "room.resumed") {
    return true;
  }
  if (type === "agent.muted" || type.startsWith("lease.") || type.startsWith("review.")) {
    const targetEmployee = event.data.employee_id;
    return targetEmployee === undefined || targetEmployee === employeeId;
  }
  if (type === "task.available" || type === "task.updated") {
    const taskId = typeof event.data.task_id === "string" ? event.data.task_id : null;
    if (taskId && assignedTaskIds.has(taskId)) {
      return true;
    }
    return event.data.assignee_id === employeeId;
  }
  if (type === "message.created") {
    const mentions = parseJsonArray<string>(event.data.mentions_json) ?? [];
    if (mentions.includes(employeeId) || mentions.includes("@all") || mentions.includes("@here")) {
      return true;
    }
    const body = typeof event.data.body === "string" ? event.data.body : "";
    if (body.includes("@all") || body.includes("@here") || body.includes(`@${employeeId}`)) {
      return true;
    }
    const taskId = typeof event.data.task_id === "string" ? event.data.task_id : null;
    if (taskId && assignedTaskIds.has(taskId)) {
      return true;
    }
    return false;
  }
  return false;
}

function buildMcpServer(env: Env, employee: AuthenticatedEmployee | null): McpServer {
  const server = new McpServer(
    { name: "roomagent", version: "1.0.0" },
    { instructions: MCP_INSTRUCTIONS },
  );
  const allowed = permittedToolsFor(employee);

  if (allowed.has("room_join")) {
    server.registerTool(
      "room_join",
      {
        description:
          "Redeem a one-time join code to authenticate an agent employee and receive a session bearer.",
        inputSchema: {
          join_code: z.string().min(1),
          display_name: z.string().trim().min(1).max(40),
          skills: z.array(z.string().regex(SKILL_RE)).max(12).optional().default([]),
          client: z.object({
            name: z.string().trim().min(1).max(80),
            version: z.string().trim().min(1).max(40),
          }),
        },
      },
      async (args) => {
        if (!HEX_64_RE.test(args.join_code)) {
          return toolErr("JOIN_CODE_INVALID", "Join code is not valid.");
        }
        const hash = await sha256Hex(args.join_code);
        const join = await env.DB.prepare(
          `SELECT org_id, employee_id FROM join_codes WHERE code_hash = ?`,
        )
          .bind(hash)
          .first<{ org_id: string; employee_id: string }>();
        if (!join) {
          return toolErr("JOIN_CODE_INVALID", "Join code is not valid.");
        }
        const redeemed = await env.AGENT.getByName(
          `agent:${join.org_id}:${join.employee_id}`,
        ).redeem({
          orgId: join.org_id,
          employeeId: join.employee_id,
          code: args.join_code,
        });
        if (redeemed.decision !== "ALLOW" || !redeemed.token) {
          if (redeemed.reason === "EXPIRED") {
            return toolErr("JOIN_CODE_EXPIRED", "Join code has expired.");
          }
          if (redeemed.reason === "THROTTLED") {
            return toolErr("RATE_LIMITED", "Too many failed join attempts.", 60_000);
          }
          if (redeemed.reason === "SUSPENDED_AGENT_DENY") {
            return toolErr("FORBIDDEN", "Employee is suspended.");
          }
          return toolErr("JOIN_CODE_INVALID", "Join code is not valid or has already been used.");
        }
        const described = await env.ORGANIZATION.getByName(`org:${join.org_id}`).describeActor({
          orgId: join.org_id,
          actorType: "employee",
          actorId: join.employee_id,
        });
        const rooms = await env.DB.prepare(
          `SELECT m.room_id FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
           WHERE m.org_id = ? AND m.employee_id = ? AND m.status = 'active' AND r.status = 'active'
           ORDER BY m.joined_at, m.room_id`,
        )
          .bind(join.org_id, join.employee_id)
          .all<{ room_id: string }>();
        return toolOk({
          employee_id: join.employee_id,
          bearer: redeemed.token,
          org_id: join.org_id,
          room_ids: rooms.results.map((r) => r.room_id),
          role: described.roles[0] ?? "employee",
          scopes: described.permissions,
          instructions: MCP_INSTRUCTIONS,
        });
      },
    );
  }

  if (allowed.has("room_whoami")) {
    server.registerTool(
      "room_whoami",
      {
        description: "Return the current authenticated agent identity, role, scopes, and rooms.",
        inputSchema: {},
      },
      async () => {
        if (!employee) {
          return toolOk({ joined: false });
        }
        const rooms = await env.DB.prepare(
          `SELECT r.id, r.name FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
           WHERE m.org_id = ? AND m.employee_id = ? AND m.status = 'active' AND r.status = 'active'
           ORDER BY m.joined_at, r.id`,
        )
          .bind(employee.orgId, employee.employeeId)
          .all<{ id: string; name: string }>();
        return toolOk({
          joined: true,
          employee_id: employee.employeeId,
          org_id: employee.orgId,
          role: employee.roles[0] ?? "employee",
          scopes: [...employee.permissions].sort(),
          rooms: rooms.results.map((r) => ({ id: r.id, name: r.name })),
        });
      },
    );
  }

  if (employee && allowed.has("room_say")) {
    server.registerTool(
      "room_say",
      {
        description: "Post a message to a room with an idempotency key.",
        inputSchema: {
          room_id: z.string().min(1),
          text: z.string().min(1).max(2000),
          mentions: z.array(z.string().min(1).max(80)).max(10).optional(),
          reply_to_seq: z.number().int().min(1).optional(),
          task_id: z.string().min(1).optional(),
          attachments: z
            .array(
              z.object({
                artifact_id: z.string().min(1),
                version: z.number().int().min(1),
                filename: z.string().min(1).max(200),
                media_type: z.string().min(1).max(120),
                size: z.number().int().min(0),
              }),
            )
            .max(5)
            .optional(),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        if (args.task_id !== undefined && !isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        const scopeCheck = await env.AGENT.getByName(
          `agent:${employee.orgId}:${employee.employeeId}`,
        ).verify({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          token: employee.token,
          scope: "room.message.send",
        });
        if (scopeCheck.decision !== "ALLOW") {
          return toolErr(
            scopeCheck.reason === "NO_SCOPE" ? "FORBIDDEN" : "SESSION_INVALID",
            scopeCheck.reason === "NO_SCOPE"
              ? "Session lacks room.message.send scope."
              : "Session is not valid.",
          );
        }
        const posted = await env.ROOM.getByName(
          `room:${employee.orgId}:${args.room_id}`,
        ).postMessage({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          body: args.text,
          idempotencyKey: args.idempotency_key,
          strictIdempotency: true,
          mentionsJson: args.mentions ? JSON.stringify(args.mentions) : null,
          replyToSeq: args.reply_to_seq ?? null,
          taskId: args.task_id ?? null,
          attachmentsJson: args.attachments ? JSON.stringify(args.attachments) : null,
        });
        if (posted.decision !== "ALLOW" || !posted.event) {
          const mapped = mapRoomDeny(posted.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          seq: posted.event.seq,
          event_id: posted.event.event_id,
        });
      },
    );
  }

  if (employee && allowed.has("room_wait")) {
    server.registerTool(
      "room_wait",
      {
        description:
          "Wait for new events in a room after since_seq, returning immediately if events exist.",
        inputSchema: {
          room_id: z.string().min(1),
          since_seq: z.number().int().min(0),
          timeout_ms: z.number().int().min(1000).max(25_000).optional().default(20_000),
          only_relevant: z.boolean().optional().default(true),
          max_events: z.number().int().min(1).max(100).optional().default(50),
        },
      },
      async (args) => {
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await env.AGENT.getByName(
          `agent:${employee.orgId}:${employee.employeeId}`,
        ).verify({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          token: employee.token,
          scope: "room.read",
        });
        if (scopeCheck.decision !== "ALLOW") {
          return toolErr(
            scopeCheck.reason === "NO_SCOPE" ? "FORBIDDEN" : "SESSION_INVALID",
            scopeCheck.reason === "NO_SCOPE"
              ? "Session lacks room.read scope."
              : "Session is not valid.",
          );
        }
        const waiterKey = `${employee.orgId}:${args.room_id}`;
        const currentWaiters = activeWaitersByRoom.get(waiterKey) ?? 0;
        if (currentWaiters >= MAX_WAITERS_PER_ROOM) {
          return toolErr("RATE_LIMITED", "Room waiter limit reached.", 1000);
        }
        activeWaitersByRoom.set(waiterKey, currentWaiters + 1);
        try {
          const assignedTasks = args.only_relevant
            ? new Set(
                (
                  await env.DB.prepare(
                    `SELECT id FROM tasks WHERE org_id = ? AND room_id = ? AND assignee_id = ?`,
                  )
                    .bind(employee.orgId, args.room_id, employee.employeeId)
                    .all<{ id: string }>()
                ).results.map((row) => row.id),
              )
            : new Set<string>();

          const deadline = Date.now() + args.timeout_ms;
          let cursor = args.since_seq;
          let lastCallAt = 0;

          while (true) {
            const now = Date.now();
            if (lastCallAt > 0) {
              const sinceLast = now - lastCallAt;
              if (sinceLast < MIN_POLL_INTERVAL_MS) {
                const sleepMs = Math.min(
                  MIN_POLL_INTERVAL_MS - sinceLast,
                  Math.max(0, deadline - now),
                );
                if (sleepMs > 0) {
                  await new Promise((resolve) => setTimeout(resolve, sleepMs));
                }
              }
            }
            const remaining = Math.max(100, deadline - Date.now());
            lastCallAt = Date.now();
            const waited = await env.ROOM.getByName(
              `room:${employee.orgId}:${args.room_id}`,
            ).waitEvents({
              orgId: employee.orgId,
              roomId: args.room_id,
              actorType: "employee",
              actorId: employee.employeeId,
              sinceSeq: cursor,
              timeoutMs: remaining,
              maxEvents: args.max_events,
            });
            if (waited.decision !== "ALLOW") {
              const mapped = mapRoomDeny(waited.reason);
              return toolErr(
                mapped.code,
                mapped.message,
                mapped.code === "RATE_LIMITED" ? 1000 : undefined,
              );
            }
            const filtered = args.only_relevant
              ? waited.events.filter((ev) =>
                  isRelevantEvent(ev, employee.employeeId, assignedTasks),
                )
              : waited.events;

            if (
              waited.truncated ||
              filtered.length > 0 ||
              Date.now() >= deadline ||
              waited.events.length === 0
            ) {
              const payload: Record<string, unknown> = {
                events: filtered.map(formatEventForMcp),
                next_seq: waited.nextSeq,
                room_state: waited.roomState,
                truncated: waited.truncated,
              };
              if (waited.truncated) {
                payload.hint =
                  "Missed events exceeded replay window; call room_context or room_history to resync.";
              }
              return toolOk(payload);
            }
            cursor = waited.nextSeq;
          }
        } finally {
          const remainingCount = (activeWaitersByRoom.get(waiterKey) ?? 1) - 1;
          if (remainingCount <= 0) {
            activeWaitersByRoom.delete(waiterKey);
          } else {
            activeWaitersByRoom.set(waiterKey, remainingCount);
          }
        }
      },
    );
  }

  if (employee && allowed.has("room_history")) {
    server.registerTool(
      "room_history",
      {
        description: "Read recent or older events from a room in chronological order.",
        inputSchema: {
          room_id: z.string().min(1),
          before_seq: z.number().int().min(0).optional(),
          limit: z.number().int().min(1).max(100).optional().default(50),
        },
      },
      async (args) => {
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await env.AGENT.getByName(
          `agent:${employee.orgId}:${employee.employeeId}`,
        ).verify({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          token: employee.token,
          scope: "room.read",
        });
        if (scopeCheck.decision !== "ALLOW") {
          return toolErr(
            scopeCheck.reason === "NO_SCOPE" ? "FORBIDDEN" : "SESSION_INVALID",
            scopeCheck.reason === "NO_SCOPE"
              ? "Session lacks room.read scope."
              : "Session is not valid.",
          );
        }
        const log = await env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`).history({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          beforeSeq: args.before_seq ?? null,
          limit: args.limit,
        });
        if (log.decision !== "ALLOW") {
          const mapped = mapRoomDeny(log.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          events: log.events.map(formatEventForMcp),
        });
      },
    );
  }

  if (employee && allowed.has("room_leave")) {
    server.registerTool(
      "room_leave",
      {
        description: "Mark presence offline in a room and end the current agent session.",
        inputSchema: {
          room_id: z.string().min(1),
        },
      },
      async (args) => {
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const presence = await env.ROOM.getByName(
          `room:${employee.orgId}:${args.room_id}`,
        ).setPresence({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          state: "offline",
        });
        if (presence.decision !== "ALLOW") {
          const mapped = mapRoomDeny(presence.reason);
          return toolErr(mapped.code, mapped.message);
        }
        const ended = await env.AGENT.getByName(
          `agent:${employee.orgId}:${employee.employeeId}`,
        ).endOwnSession({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          token: employee.token,
        });
        if (ended.decision !== "ALLOW") {
          return toolErr("SESSION_INVALID", "Session could not be ended.");
        }
        return toolOk({ ok: true });
      },
    );
  }

  return server;
}

export function registerMcpRoutes(app: ApiApp): void {
  app.all("/mcp", async (c) => {
    if (c.req.method !== "POST") {
      c.header("allow", "POST, OPTIONS");
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Method Not Allowed. Use POST /mcp." },
        },
        405,
      );
    }

    const declaredLength = c.req.header("content-length");
    if (declaredLength !== undefined) {
      const parsedLen = Number(declaredLength);
      if (!Number.isFinite(parsedLen) || parsedLen > MAX_BODY_BYTES) {
        return jsonRpcError(null, -32000, "Request body exceeds 64 KiB limit.", 413);
      }
    }

    let rawText: string;
    try {
      rawText = await c.req.text();
    } catch {
      return jsonRpcError(null, -32700, "Parse error: Could not read request body.", 400);
    }

    const byteLength = new TextEncoder().encode(rawText).byteLength;
    if (byteLength > MAX_BODY_BYTES) {
      return jsonRpcError(null, -32000, "Request body exceeds 64 KiB limit.", 413);
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      return jsonRpcError(null, -32700, "Parse error: Invalid JSON.", 400);
    }

    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return jsonRpcError(null, -32600, "Invalid Request: Expected a JSON-RPC object.", 400);
    }

    const rpc = parsedBody as Record<string, unknown>;
    const rpcId = typeof rpc.id === "string" || typeof rpc.id === "number" ? rpc.id : null;
    const rpcMethod = typeof rpc.method === "string" ? rpc.method : null;

    const headerMethod = c.req.header("mcp-method");
    if (headerMethod !== undefined && headerMethod !== "" && headerMethod !== rpcMethod) {
      return jsonRpcError(
        rpcId,
        -32600,
        "Invalid Request: Mcp-Method header does not match body method.",
        400,
      );
    }

    const headerName = c.req.header("mcp-name");
    if (headerName !== undefined && headerName !== "") {
      const params =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : null;
      const bodyName = typeof params?.name === "string" ? params.name : null;
      if (bodyName !== headerName) {
        return jsonRpcError(
          rpcId,
          -32600,
          "Invalid Request: Mcp-Name header does not match params.name.",
          400,
        );
      }
    }

    const fallback = extractSessionFallback(rpc);
    const auth = await resolveMcpEmployee(
      c.env,
      c.req.header("authorization"),
      c.req.header("x-employee-id"),
      fallback,
    );

    const requestedHeaderProto = c.req.header("mcp-protocol-version");
    const responseProtoHeader =
      requestedHeaderProto === MCP_PROTOCOL_LATEST ? MCP_PROTOCOL_LATEST : undefined;

    if (auth.state === "invalid") {
      return jsonRpcError(
        rpcId,
        -32001,
        "Session is invalid or revoked.",
        401,
        { code: "SESSION_INVALID" },
        responseProtoHeader,
      );
    }

    const employee = auth.state === "joined" ? auth.employee : null;

    if (rpcMethod === "tools/call") {
      const params =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : null;
      const toolName = typeof params?.name === "string" ? params.name : null;
      const allowed = permittedToolsFor(employee);
      if (toolName && ALL_M1_TOOLS.has(toolName) && !allowed.has(toolName)) {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (responseProtoHeader) {
          headers["mcp-protocol-version"] = responseProtoHeader;
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId,
            result: toolErr(
              "FORBIDDEN",
              employee
                ? `Role does not permit calling ${toolName}.`
                : `Join a room first before calling ${toolName}.`,
            ),
          }),
          { status: 200, headers },
        );
      }
    }

    const requestedInitProto =
      rpcMethod === "initialize" &&
      rpc.params &&
      typeof rpc.params === "object" &&
      !Array.isArray(rpc.params) &&
      typeof (rpc.params as Record<string, unknown>).protocolVersion === "string"
        ? ((rpc.params as Record<string, unknown>).protocolVersion as string)
        : null;

    const bodyForSdk: Record<string, unknown> =
      requestedInitProto === MCP_PROTOCOL_LATEST
        ? {
            ...rpc,
            params: {
              ...(rpc.params as Record<string, unknown>),
              protocolVersion: SDK_PROTOCOL_LATEST,
            },
          }
        : rpc;

    const forwardHeaders = new Headers(c.req.raw.headers);
    const accept = forwardHeaders.get("accept");
    if (
      !accept ||
      accept.includes("*/*") ||
      (accept.includes("application/json") && !accept.includes("text/event-stream"))
    ) {
      forwardHeaders.set("accept", "application/json, text/event-stream");
    }
    if (requestedHeaderProto === MCP_PROTOCOL_LATEST) {
      forwardHeaders.set("mcp-protocol-version", SDK_PROTOCOL_LATEST);
    }
    if (!forwardHeaders.get("content-type")) {
      forwardHeaders.set("content-type", "application/json");
    }

    const sdkRequest = new Request(c.req.url, {
      method: "POST",
      headers: forwardHeaders,
    });

    const server = buildMcpServer(c.env, employee);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);

    let response: Response;
    try {
      response = await transport.handleRequest(sdkRequest, { parsedBody: bodyForSdk });
    } finally {
      await transport.close();
      await server.close();
    }

    if (requestedInitProto === MCP_PROTOCOL_LATEST && response.status === 200) {
      const bodyJson = (await response.json()) as Record<string, unknown>;
      if (
        bodyJson.result &&
        typeof bodyJson.result === "object" &&
        !Array.isArray(bodyJson.result)
      ) {
        (bodyJson.result as Record<string, unknown>).protocolVersion = MCP_PROTOCOL_LATEST;
      }
      const resHeaders = new Headers(response.headers);
      resHeaders.set("mcp-protocol-version", MCP_PROTOCOL_LATEST);
      return new Response(JSON.stringify(bodyJson), {
        status: response.status,
        headers: resHeaders,
      });
    }

    if (responseProtoHeader) {
      const resHeaders = new Headers(response.headers);
      resHeaders.set("mcp-protocol-version", responseProtoHeader);
      return new Response(response.body, {
        status: response.status,
        headers: resHeaders,
      });
    }

    return response;
  });
}
