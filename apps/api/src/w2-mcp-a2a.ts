import { isId, redactSecrets } from "@ai-company/domain";
import { isRoomReadonly } from "@ai-company/organization";
import type { Context } from "hono";
import { checkFeature, meterToolCall } from "./entitlements";
import { isGatewayBearerToken, randomHex, resolveGatewayPrincipal } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { controls, limitedBody } from "./platform-control";
import { recordRoomActivity, type ApiApp } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { authorizeFirewallRoom, enforcePinnedToolSchemaIfEnabled } from "./v9-agent-firewall";
import { w2RoomAccess } from "./w2-room-access";
import { protectSigningSecret, resolveAndAssertSafeWebhookUrl } from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const RESOURCE_URI_RE = /^kumiro:\/\/rooms\/(room_[0-9a-f]{32})\/(notes|tasks|artifacts)$/;
const ELICITATION_ID_RE = /^elic_[0-9a-f]{32}$/;
const MAX_SCHEMA_JSON_BYTES = 16_384;
const MAX_JSON_BODY_BYTES = 65_536;
const MAX_RESOURCE_SUBSCRIPTIONS_PER_ROOM = 50;

export interface W2ModernMcpEmployee {
  orgId: string;
  employeeId: string;
  displayName: string;
  token: string;
  sessionId: string;
  roles: string[];
  permissions: Set<string>;
  authKind?: "agent_session" | "gateway_token";
}

export type W2ModernMcpScopeResult = { ok: true } | { ok: false; code: string; message: string };

function rpcOk(id: string | number | null, result: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function rpcErr(
  id: string | number | null,
  code: number,
  message: string,
  status: number,
  data?: Record<string, unknown>,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: data ? { code, message, data } : { code, message },
    }),
    {
      status,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    },
  );
}

function safeParseJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function deepRedactStrings(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => deepRedactStrings(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepRedactStrings(v, depth + 1);
    }
    return out;
  }
  return value;
}

async function readBoundedJsonBody(
  c: Ctx,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: "too_large" | "parse_error" | "not_object" }
> {
  const declaredLength = c.req.header("content-length");
  if (declaredLength !== undefined && declaredLength.trim() !== "") {
    const parsedLen = Number(declaredLength);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }
  let rawText: string | null;
  try {
    rawText = await limitedBody(c.req.raw, maxBytes);
  } catch {
    return { ok: false, reason: "parse_error" };
  }
  if (rawText === null) {
    return { ok: false, reason: "too_large" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: "parse_error" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "not_object" };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

async function hasActiveRoomMembership(
  db: D1Database,
  orgId: string,
  roomId: string,
  employeeId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok
       FROM room_memberships m
       JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
       WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ?
         AND m.status = 'active' AND r.status = 'active'`,
    )
    .bind(orgId, roomId, employeeId)
    .first<{ ok: number }>();
  return Boolean(row?.ok);
}

/** Handles W2 modern MCP JSON-RPC methods when W2_MCP_MODERN_ENABLED === "1" (and always enforces V9_AGENT_FIREWALL_V2_ENABLED pins on tools/call), or returns null. */
export async function tryHandleW2ModernMcpRpc(input: {
  env: Env;
  rpc: Record<string, unknown>;
  rpcId: string | number | null;
  method: string | null;
  employee: W2ModernMcpEmployee | null;
  dpopBinding?: {
    roomId: string;
    taskId: string;
    attenuatedScopes?: string[];
  };
  verifyScope: (employee: W2ModernMcpEmployee, scope: string) => Promise<W2ModernMcpScopeResult>;
}): Promise<Response | null> {
  const method = input.method;
  if (
    method === "tools/call" &&
    isUltraFlagEnabled(input.env, "V9_AGENT_FIREWALL_V2_ENABLED") &&
    input.employee
  ) {
    const callParams =
      input.rpc.params && typeof input.rpc.params === "object" && !Array.isArray(input.rpc.params)
        ? (input.rpc.params as Record<string, unknown>)
        : {};
    const toolName = typeof callParams.name === "string" ? callParams.name.trim() : "";
    if (toolName) {
      const meta =
        callParams._meta && typeof callParams._meta === "object" && !Array.isArray(callParams._meta)
          ? (callParams._meta as Record<string, unknown>)
          : null;
      const callArgs =
        callParams.arguments &&
        typeof callParams.arguments === "object" &&
        !Array.isArray(callParams.arguments)
          ? (callParams.arguments as Record<string, unknown>)
          : null;
      const sourceIdsToCheck: string[] = ["kumiro-mcp"];
      for (const candidate of [
        callParams.source_id,
        callParams.remote_mcp_id,
        meta?.source_id,
        meta?.remote_mcp_id,
      ]) {
        if (typeof candidate === "string") {
          const trimmed = candidate.trim();
          if (trimmed && !sourceIdsToCheck.includes(trimmed)) {
            sourceIdsToCheck.push(trimmed);
          }
        }
      }
      const roomId =
        typeof callParams.room_id === "string" && isId(callParams.room_id, "room")
          ? callParams.room_id
          : typeof callArgs?.room_id === "string" && isId(callArgs.room_id, "room")
            ? callArgs.room_id
            : null;
      const rawToolSchema =
        callParams.tool_schema &&
        typeof callParams.tool_schema === "object" &&
        !Array.isArray(callParams.tool_schema)
          ? (callParams.tool_schema as Record<string, unknown>)
          : meta?.tool_schema &&
              typeof meta.tool_schema === "object" &&
              !Array.isArray(meta.tool_schema)
            ? (meta.tool_schema as Record<string, unknown>)
            : null;
      const liveSchema = rawToolSchema
        ? {
            description:
              typeof rawToolSchema.description === "string" ? rawToolSchema.description : "",
            inputSchema: rawToolSchema.input_schema ?? rawToolSchema.inputSchema ?? {},
          }
        : null;
      for (const sourceId of sourceIdsToCheck) {
        const pinCheck = await enforcePinnedToolSchemaIfEnabled(input.env, {
          orgId: input.employee.orgId,
          roomId,
          sourceKind: "remote_mcp",
          sourceId,
          toolName,
          liveSchema,
          actorType: "employee",
          actorId: input.employee.employeeId,
        });
        if (!pinCheck.ok) {
          return rpcErr(input.rpcId, -32009, pinCheck.message, 409, {
            code: pinCheck.code,
            pin_id: pinCheck.pinId,
            expected_sha256: pinCheck.expectedSha256,
            ...(pinCheck.actualSha256 ? { actual_sha256: pinCheck.actualSha256 } : {}),
          });
        }
      }
    }
    return null;
  }
  if (!isUltraFlagEnabled(input.env, "W2_MCP_MODERN_ENABLED")) {
    return null;
  }
  if (
    method !== "resources/list" &&
    method !== "resources/read" &&
    method !== "resources/subscribe" &&
    method !== "resources/unsubscribe" &&
    method !== "elicitation/create" &&
    method !== "elicitation/get"
  ) {
    return null;
  }

  const { env, rpc, rpcId, employee, verifyScope } = input;
  const dpopBinding = input.dpopBinding;
  if (!employee) {
    return rpcErr(rpcId, -32001, "Authentication required.", 401, { code: "NOT_AUTHENTICATED" });
  }

  const [active, ctl] = await Promise.all([
    env.DB.prepare(
      `SELECT 1 AS ok
       FROM employees e
       JOIN organizations o ON o.id = e.org_id
       WHERE e.id = ? AND e.org_id = ? AND e.status = 'active' AND o.status = 'active'`,
    )
      .bind(employee.employeeId, employee.orgId)
      .first<{ ok: number }>(),
    controls(env.DB, employee.orgId),
  ]);
  if (!active?.ok || ctl.locked) {
    return rpcErr(rpcId, -32001, "Employee or organization is inactive or locked.", 403, {
      code: "FORBIDDEN",
    });
  }

  const readScope = await verifyScope(employee, "room.read");
  if (!readScope.ok) {
    return rpcErr(
      rpcId,
      -32001,
      readScope.message,
      readScope.code === "NOT_AUTHENTICATED" ? 401 : 403,
      { code: readScope.code },
    );
  }

  const enforceMeter = async (): Promise<Response | null> => {
    const metered = await meterToolCall(env, employee.orgId);
    if (!metered.ok) {
      return rpcErr(rpcId, -32029, "quota_exceeded", 200, {
        code: "quota_exceeded",
        plan: metered.plan_code,
        limit: metered.limit,
        used: metered.used,
        reset_at: metered.reset_at,
      });
    }
    return null;
  };

  const enforceNotesEnabled = async (): Promise<Response | null> => {
    if (!ctl.memory) {
      return rpcErr(rpcId, -32001, "Room memory is unavailable.", 403, { code: "FORBIDDEN" });
    }
    const locked = await checkFeature(env, employee.orgId, "room_memory");
    if (locked) {
      return rpcErr(rpcId, -32001, "Room memory is not included in the workspace plan.", 403, {
        code: "FORBIDDEN",
      });
    }
    return null;
  };

  const params =
    rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
      ? (rpc.params as Record<string, unknown>)
      : {};

  if (method === "resources/list") {
    const meterDenial = await enforceMeter();
    if (meterDenial) return meterDenial;

    const notesAllowed = ctl.memory && !(await checkFeature(env, employee.orgId, "room_memory"));
    const boundRoomId = dpopBinding?.roomId ?? null;
    const roomsRes = await env.DB.prepare(
      `SELECT r.id, r.name
       FROM room_memberships m
       JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
       WHERE m.org_id = ? AND m.employee_id = ? AND m.status = 'active' AND r.status = 'active'
         AND (? IS NULL OR r.id = ?)
       ORDER BY m.joined_at ASC, r.id ASC
       LIMIT 100`,
    )
      .bind(employee.orgId, employee.employeeId, boundRoomId, boundRoomId)
      .all<{ id: string; name: string }>();

    const resources = (roomsRes.results ?? []).flatMap((room) => [
      ...(notesAllowed
        ? [
            {
              uri: `kumiro://rooms/${room.id}/notes`,
              name: `${room.name} Notes`,
              description: `Active room memory notes for ${room.name}`,
              mimeType: "application/json",
            },
          ]
        : []),
      {
        uri: `kumiro://rooms/${room.id}/tasks`,
        name: `${room.name} Tasks`,
        description: `Tasks in ${room.name}`,
        mimeType: "application/json",
      },
      {
        uri: `kumiro://rooms/${room.id}/artifacts`,
        name: `${room.name} Artifacts`,
        description: `Artifacts in ${room.name}`,
        mimeType: "application/json",
      },
    ]);

    return rpcOk(rpcId, { resources });
  }

  if (method === "resources/read") {
    const uri = typeof params.uri === "string" ? params.uri.trim() : "";
    const match = RESOURCE_URI_RE.exec(uri);
    if (!match?.[1] || !match[2]) {
      return rpcErr(
        rpcId,
        -32602,
        "Invalid resource URI. Expected kumiro://rooms/<roomId>/<notes|tasks|artifacts>.",
        400,
      );
    }
    const roomId = match[1];
    const kind = match[2] as "notes" | "tasks" | "artifacts";

    if (dpopBinding && roomId !== dpopBinding.roomId) {
      return rpcErr(
        rpcId,
        -32003,
        "DPoP ephemeral task token is strictly scoped to its bound room.",
        403,
        { code: "SCOPE_ATTENUATED_DENIED" },
      );
    }

    if (!(await hasActiveRoomMembership(env.DB, employee.orgId, roomId, employee.employeeId))) {
      return rpcErr(rpcId, -32001, "Forbidden: no active room membership.", 403, {
        code: "FORBIDDEN",
      });
    }

    if (kind === "notes") {
      const notesDenial = await enforceNotesEnabled();
      if (notesDenial) return notesDenial;
    }

    const meterDenial = await enforceMeter();
    if (meterDenial) return meterDenial;

    let items: unknown[];
    if (kind === "notes") {
      const res = await env.DB.prepare(
        `SELECT id, kind, body, created_by, created_at
         FROM room_memory
         WHERE org_id = ? AND room_id = ? AND superseded_by IS NULL
         ORDER BY created_at DESC, rowid DESC
         LIMIT 100`,
      )
        .bind(employee.orgId, roomId)
        .all();
      items = res.results ?? [];
    } else if (kind === "tasks") {
      const boundTaskId = dpopBinding?.taskId ?? null;
      const res = await env.DB.prepare(
        `SELECT id, title, state, assignee_id, updated_at
         FROM tasks
         WHERE org_id = ? AND room_id = ? AND (? IS NULL OR id = ?)
         ORDER BY updated_at DESC
         LIMIT 100`,
      )
        .bind(employee.orgId, roomId, boundTaskId, boundTaskId)
        .all();
      items = res.results ?? [];
    } else {
      const boundTaskId = dpopBinding?.taskId ?? null;
      const res = await env.DB.prepare(
        `SELECT id, task_id, canonical_version, updated_at
         FROM artifacts
         WHERE org_id = ? AND room_id = ? AND (? IS NULL OR task_id IS NULL OR task_id = ?)
         ORDER BY updated_at DESC
         LIMIT 100`,
      )
        .bind(employee.orgId, roomId, boundTaskId, boundTaskId)
        .all();
      items = res.results ?? [];
    }

    return rpcOk(rpcId, {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify({ room_id: roomId, kind, items }),
        },
      ],
    });
  }

  if (method === "resources/subscribe" || method === "resources/unsubscribe") {
    const uri = typeof params.uri === "string" ? params.uri.trim() : "";
    const match = RESOURCE_URI_RE.exec(uri);
    if (!match?.[1] || !match[2]) {
      return rpcErr(
        rpcId,
        -32602,
        "Invalid resource URI. Expected kumiro://rooms/<roomId>/<notes|tasks|artifacts>.",
        400,
      );
    }
    const roomId = match[1];
    const kind = match[2] as "notes" | "tasks" | "artifacts";
    if (dpopBinding && roomId !== dpopBinding.roomId) {
      return rpcErr(
        rpcId,
        -32003,
        "DPoP ephemeral task token is strictly scoped to its bound room.",
        403,
        { code: "SCOPE_ATTENUATED_DENIED" },
      );
    }
    if (!(await hasActiveRoomMembership(env.DB, employee.orgId, roomId, employee.employeeId))) {
      return rpcErr(rpcId, -32001, "Forbidden: no active room membership.", 403, {
        code: "FORBIDDEN",
      });
    }

    if (method === "resources/subscribe") {
      if (kind === "notes") {
        const notesDenial = await enforceNotesEnabled();
        if (notesDenial) return notesDenial;
      }

      const existingSub = await env.DB.prepare(
        `SELECT 1 AS ok
         FROM mcp_resource_subscriptions
         WHERE org_id = ? AND employee_id = ? AND uri = ?`,
      )
        .bind(employee.orgId, employee.employeeId, uri)
        .first<{ ok: number }>();
      if (!existingSub?.ok) {
        const subCount = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt
           FROM mcp_resource_subscriptions
           WHERE org_id = ? AND room_id = ? AND employee_id = ?`,
        )
          .bind(employee.orgId, roomId, employee.employeeId)
          .first<{ cnt: number }>();
        if ((subCount?.cnt ?? 0) >= MAX_RESOURCE_SUBSCRIPTIONS_PER_ROOM) {
          return rpcErr(
            rpcId,
            -32005,
            `Subscription limit (${MAX_RESOURCE_SUBSCRIPTIONS_PER_ROOM}) reached for this room.`,
            429,
            {
              code: "SUBSCRIPTION_LIMIT_REACHED",
              limit: MAX_RESOURCE_SUBSCRIPTIONS_PER_ROOM,
            },
          );
        }
      }

      const meterDenial = await enforceMeter();
      if (meterDenial) return meterDenial;

      await env.DB.prepare(
        `INSERT INTO mcp_resource_subscriptions (org_id, employee_id, uri, room_id, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(org_id, employee_id, uri) DO UPDATE SET
           room_id = excluded.room_id,
           created_at = excluded.created_at`,
      )
        .bind(employee.orgId, employee.employeeId, uri, roomId, new Date().toISOString())
        .run();
    } else {
      const meterDenial = await enforceMeter();
      if (meterDenial) return meterDenial;

      await env.DB.prepare(
        `DELETE FROM mcp_resource_subscriptions
         WHERE org_id = ? AND employee_id = ? AND uri = ?`,
      )
        .bind(employee.orgId, employee.employeeId, uri)
        .run();
    }
    return rpcOk(rpcId, {});
  }

  if (method === "elicitation/get") {
    const elicitationId =
      typeof params.elicitation_id === "string"
        ? params.elicitation_id.trim()
        : typeof params.id === "string"
          ? params.id.trim()
          : "";
    const hasRoomParam = params.room_id !== undefined;
    const paramRoomId = typeof params.room_id === "string" ? params.room_id.trim() : "";
    if (!ELICITATION_ID_RE.test(elicitationId) || (hasRoomParam && !isId(paramRoomId, "room"))) {
      return rpcErr(
        rpcId,
        -32602,
        "Valid elicitation_id (and optional room_id) are required.",
        400,
      );
    }

    if (paramRoomId) {
      if (dpopBinding && paramRoomId !== dpopBinding.roomId) {
        return rpcErr(
          rpcId,
          -32003,
          "DPoP ephemeral task token is strictly scoped to its bound room.",
          403,
          { code: "SCOPE_ATTENUATED_DENIED" },
        );
      }
      if (
        !(await hasActiveRoomMembership(env.DB, employee.orgId, paramRoomId, employee.employeeId))
      ) {
        return rpcErr(rpcId, -32001, "Forbidden: no active room membership.", 403, {
          code: "FORBIDDEN",
        });
      }
    }

    const row = await (
      paramRoomId
        ? env.DB.prepare(
            `SELECT id, org_id, room_id, employee_id, prompt, schema_json, status,
                    response_json, responded_by, created_at, responded_at
             FROM mcp_elicitations
             WHERE id = ? AND org_id = ? AND room_id = ?`,
          ).bind(elicitationId, employee.orgId, paramRoomId)
        : env.DB.prepare(
            `SELECT id, org_id, room_id, employee_id, prompt, schema_json, status,
                    response_json, responded_by, created_at, responded_at
             FROM mcp_elicitations
             WHERE id = ? AND org_id = ?`,
          ).bind(elicitationId, employee.orgId)
    ).first<{
      id: string;
      org_id: string;
      room_id: string;
      employee_id: string;
      prompt: string;
      schema_json: string;
      status: string;
      response_json: string | null;
      responded_by: string | null;
      created_at: string;
      responded_at: string | null;
    }>();

    if (!row) {
      return rpcErr(rpcId, -32004, "Elicitation was not found.", 404, { code: "NOT_FOUND" });
    }

    if (dpopBinding && row.room_id !== dpopBinding.roomId) {
      return rpcErr(
        rpcId,
        -32003,
        "DPoP ephemeral task token is strictly scoped to its bound room.",
        403,
        { code: "SCOPE_ATTENUATED_DENIED" },
      );
    }

    if (
      !paramRoomId &&
      !(await hasActiveRoomMembership(env.DB, employee.orgId, row.room_id, employee.employeeId))
    ) {
      return rpcErr(rpcId, -32001, "Forbidden: no active room membership.", 403, {
        code: "FORBIDDEN",
      });
    }

    const meterDenial = await enforceMeter();
    if (meterDenial) return meterDenial;

    const elicitation = {
      id: row.id,
      elicitation_id: row.id,
      org_id: row.org_id,
      room_id: row.room_id,
      employee_id: row.employee_id,
      prompt: row.prompt,
      schema: safeParseJson(row.schema_json) ?? {},
      status: row.status,
      response: safeParseJson(row.response_json),
      responded_by: row.responded_by,
      created_at: row.created_at,
      responded_at: row.responded_at,
    };
    return rpcOk(rpcId, { ...elicitation, elicitation });
  }

  // elicitation/create
  const sendScope = await verifyScope(employee, "room.message.send");
  if (!sendScope.ok) {
    return rpcErr(
      rpcId,
      -32001,
      sendScope.message,
      sendScope.code === "NOT_AUTHENTICATED" ? 401 : 403,
      { code: sendScope.code },
    );
  }

  const roomId = typeof params.room_id === "string" ? params.room_id.trim() : "";
  const rawPrompt =
    typeof params.prompt === "string"
      ? params.prompt
      : typeof params.message === "string"
        ? params.message
        : "";
  const prompt = redactSecrets(rawPrompt.trim());
  if (!isId(roomId, "room") || !prompt || prompt.length > 2000) {
    return rpcErr(rpcId, -32602, "Valid room_id and prompt (1..2000 chars) are required.", 400);
  }

  const rawSchema = params.requestedSchema ?? params.schema;
  let schemaJson = "{}";
  if (rawSchema !== undefined) {
    if (!rawSchema || typeof rawSchema !== "object" || Array.isArray(rawSchema)) {
      return rpcErr(rpcId, -32602, "schema / requestedSchema must be a JSON object.", 400);
    }
    schemaJson = JSON.stringify(rawSchema);
    if (new TextEncoder().encode(schemaJson).byteLength > MAX_SCHEMA_JSON_BYTES) {
      return rpcErr(rpcId, -32602, "Elicitation schema exceeds 16 KiB limit.", 400);
    }
  }

  if (dpopBinding && roomId !== dpopBinding.roomId) {
    return rpcErr(
      rpcId,
      -32003,
      "DPoP ephemeral task token is strictly scoped to its bound room.",
      403,
      { code: "SCOPE_ATTENUATED_DENIED" },
    );
  }
  if (!(await hasActiveRoomMembership(env.DB, employee.orgId, roomId, employee.employeeId))) {
    return rpcErr(rpcId, -32001, "Forbidden: no active room membership.", 403, {
      code: "FORBIDDEN",
    });
  }
  if (await isRoomReadonly(env, employee.orgId, roomId, employee.employeeId)) {
    return rpcErr(rpcId, -32001, "Forbidden: read-only agent cannot create elicitations.", 403, {
      code: "FORBIDDEN",
    });
  }

  const meterDenial = await enforceMeter();
  if (meterDenial) return meterDenial;

  const elicitationId = `elic_${randomHex(16)}`;
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO mcp_elicitations (
       id, org_id, room_id, employee_id, prompt, schema_json, status, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
  )
    .bind(elicitationId, employee.orgId, roomId, employee.employeeId, prompt, schemaJson, nowIso)
    .run();

  return rpcOk(rpcId, {
    elicitation_id: elicitationId,
    room_id: roomId,
    status: "pending",
    created_at: nowIso,
  });
}

async function resolveRoomA2APrincipal(
  c: Ctx,
  roomId: string,
  requiredScope: string,
): Promise<
  | {
      ok: true;
      orgId: string;
      actorType: "human" | "employee";
      actorId: string;
    }
  | { ok: false; status: 401 | 403 | 404; code: string; message: string }
> {
  if (!isId(roomId, "room")) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Room was not found." };
  }

  const roomRow = await c.env.DB.prepare(
    `SELECT r.org_id, o.created_by_user_id
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id
     WHERE r.id = ? AND r.status = 'active' AND o.status = 'active'`,
  )
    .bind(roomId)
    .first<{ org_id: string; created_by_user_id: string }>();
  if (!roomRow) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Room was not found." };
  }

  const auth = c.req.header("authorization");
  const bearer = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  let actorType: "human" | "employee";
  let actorId: string;

  if (isGatewayBearerToken(bearer)) {
    const gw = await resolveGatewayPrincipal(c.env, auth, roomRow.org_id, requiredScope, {
      request: c.req.raw,
      roomId,
    });
    if (gw.decision !== "ALLOW") {
      if (gw.reason === "TENANT_BOUNDARY") {
        return { ok: false, status: 404, code: "NOT_FOUND", message: "Room was not found." };
      }
      if (
        gw.reason === "NO_SCOPE" ||
        gw.reason === "SUSPENDED_AGENT_DENY" ||
        gw.reason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
        gw.reason === "SCOPE_ATTENUATED_DENIED"
      ) {
        return { ok: false, status: 403, code: gw.reason, message: "Permission denied." };
      }
      return { ok: false, status: 401, code: gw.reason, message: "Authentication required." };
    }
    actorType = gw.actorType;
    actorId = gw.actorId;
  } else {
    const http = await resolveHttpPrincipal(
      c.env,
      roomRow.org_id,
      auth,
      c.req.header("x-employee-id"),
      requiredScope,
      {
        cookieHeader: c.req.header("cookie"),
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token"),
        request: c.req.raw,
        roomId,
      },
    );
    if (http.decision !== "ALLOW" || !http.actorType || !http.actorId) {
      if (http.reason === "TENANT_BOUNDARY") {
        return { ok: false, status: 404, code: "NOT_FOUND", message: "Room was not found." };
      }
      if (
        http.reason === "NO_SCOPE" ||
        http.reason === "SUSPENDED_AGENT_DENY" ||
        http.reason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
        http.reason === "SCOPE_ATTENUATED_DENIED"
      ) {
        return { ok: false, status: 403, code: http.reason, message: "Permission denied." };
      }
      return {
        ok: false,
        status: 401,
        code: http.reason || "SESSION_INVALID",
        message: "Authentication required.",
      };
    }
    actorType = http.actorType;
    actorId = http.actorId;
  }

  if (actorType === "employee") {
    const joined = await hasActiveRoomMembership(c.env.DB, roomRow.org_id, roomId, actorId);
    if (!joined) {
      return {
        ok: false,
        status: 403,
        code: "NOT_MEMBER",
        message: "Agent is not an active member of this room.",
      };
    }
    if (!["room.read", "task.read", "artifact.read"].includes(requiredScope)) {
      const empMode = await c.env.DB.prepare(
        `SELECT moderation_mode FROM employees WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(roomRow.org_id, actorId)
        .first<{ moderation_mode: string | null }>();
      if (empMode?.moderation_mode === "read_only") {
        return {
          ok: false,
          status: 403,
          code: "AGENT_READ_ONLY",
          message: "Read-only agents cannot perform mutations.",
        };
      }
    }
  } else if (roomRow.created_by_user_id !== actorId) {
    const memberRow = await c.env.DB.prepare(
      `SELECT 1 AS ok
       FROM organization_human_memberships h
       LEFT JOIN room_roles rr
         ON rr.org_id = h.org_id AND rr.room_id = ? AND rr.actor_type = 'human' AND rr.actor_id = h.user_id
       WHERE h.org_id = ? AND h.user_id = ? AND h.status = 'active'
         AND (h.role = 'owner' OR rr.actor_id IS NOT NULL)`,
    )
      .bind(roomId, roomRow.org_id, actorId)
      .first<{ ok: number }>();
    if (!memberRow?.ok) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN",
        message: "Human is not an active member of this room.",
      };
    }
  }

  const authz = await c.env.ORGANIZATION.getByName(`org:${roomRow.org_id}`).authorize({
    orgId: roomRow.org_id,
    actorType,
    actorId,
    action: requiredScope,
    resourceType: "room",
    resourceId: roomId,
  });
  if (authz.decision !== "ALLOW") {
    return {
      ok: false,
      status: authz.reason === "TENANT_BOUNDARY" ? 404 : 403,
      code: authz.reason,
      message: "Permission denied.",
    };
  }

  return { ok: true, orgId: roomRow.org_id, actorType, actorId };
}

/** Registers W2 Modern MCP human elicitation routes and room-scoped A2A endpoints. */
export function registerW2McpA2ARoutes(app: ApiApp): void {
  app.use("/orgs/:orgId/rooms/:roomId/elicitations", requireUltraFlag("W2_MCP_MODERN_ENABLED"));
  app.use("/orgs/:orgId/rooms/:roomId/elicitations/*", requireUltraFlag("W2_MCP_MODERN_ENABLED"));
  app.use(
    "/orgs/:orgId/rooms/:roomId/.well-known/agent.json",
    requireUltraFlag("W2_MCP_MODERN_ENABLED"),
  );
  app.use("/v1/rooms/:roomId/a2a", requireUltraFlag("W2_MCP_MODERN_ENABLED"));
  app.use(
    "/orgs/:orgId/rooms/:roomId/mcp/remote-verify",
    requireUltraFlag("V9_AGENT_FIREWALL_V2_ENABLED"),
  );

  app.post("/orgs/:orgId/rooms/:roomId/mcp/remote-verify", async (c) => {
    const actor = await authorizeFirewallRoom(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const requestId = c.get("requestId");

    const parsedBody = await readBoundedJsonBody(c);
    if (!parsedBody.ok) {
      if (parsedBody.reason === "too_large") {
        return c.json(
          {
            error: {
              code: "PAYLOAD_TOO_LARGE",
              message: "Request body exceeds 64 KiB limit.",
              request_id: requestId,
            },
          },
          413,
        );
      }
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "JSON object body is required.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const body = parsedBody.value;
    const sourceId =
      typeof body.source_id === "string" && body.source_id.trim()
        ? body.source_id.trim()
        : typeof body.server_id === "string" && body.server_id.trim()
          ? body.server_id.trim()
          : "";
    const toolName =
      typeof body.tool_name === "string" && body.tool_name.trim()
        ? body.tool_name.trim()
        : typeof body.name === "string" && body.name.trim()
          ? body.name.trim()
          : "";
    if (!sourceId || !toolName) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "source_id (or server_id) and tool_name (or name) are required.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const hasDescription = body.description !== undefined;
    const hasInputSchema = body.input_schema !== undefined || body.inputSchema !== undefined;
    if (!hasDescription && !hasInputSchema) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "description or input_schema is required for live tool schema verification.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    if (
      hasDescription &&
      (typeof body.description !== "string" || body.description.length > 8192)
    ) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "description must be a string of at most 8192 characters.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const rawInputSchema =
      body.input_schema !== undefined
        ? body.input_schema
        : body.inputSchema !== undefined
          ? body.inputSchema
          : {};
    if (!rawInputSchema || typeof rawInputSchema !== "object" || Array.isArray(rawInputSchema)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "input_schema must be a JSON object.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const pinCheck = await enforcePinnedToolSchemaIfEnabled(c.env, {
      orgId: actor.orgId,
      roomId: actor.roomId,
      sourceKind: "remote_mcp",
      sourceId,
      toolName,
      liveSchema: {
        description: typeof body.description === "string" ? body.description : "",
        inputSchema: rawInputSchema,
      },
      actorType: actor.actorType,
      actorId: actor.actorId,
    });

    if (!pinCheck.ok) {
      return c.json(
        {
          pin_id: pinCheck.pinId,
          expected_sha256: pinCheck.expectedSha256,
          ...(pinCheck.actualSha256 ? { actual_sha256: pinCheck.actualSha256 } : {}),
          error: {
            code: pinCheck.code,
            message: pinCheck.message,
            request_id: requestId,
          },
        },
        409,
      );
    }

    return c.json({
      ok: true,
      verified: true,
      pinned: pinCheck.pinned,
      pin_id: pinCheck.pinId ?? null,
      schema_jcs_sha256: pinCheck.schemaJcsSha256 ?? null,
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/elicitations", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const statusParam = c.req.query("status")?.trim() ?? "";
    if (
      statusParam &&
      statusParam !== "pending" &&
      statusParam !== "answered" &&
      statusParam !== "rejected" &&
      statusParam !== "expired"
    ) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "status must be pending, answered, rejected, or expired.",
            request_id: c.get("requestId"),
          },
        },
        400,
      );
    }

    const sql = statusParam
      ? `SELECT id, org_id, room_id, employee_id, prompt, schema_json, status,
                response_json, responded_by, created_at, responded_at
         FROM mcp_elicitations
         WHERE org_id = ? AND room_id = ? AND status = ?
         ORDER BY created_at DESC LIMIT 100`
      : `SELECT id, org_id, room_id, employee_id, prompt, schema_json, status,
                response_json, responded_by, created_at, responded_at
         FROM mcp_elicitations
         WHERE org_id = ? AND room_id = ?
         ORDER BY created_at DESC LIMIT 100`;

    const stmt = c.env.DB.prepare(sql);
    const res = await (
      statusParam
        ? stmt.bind(actor.orgId, actor.roomId, statusParam)
        : stmt.bind(actor.orgId, actor.roomId)
    ).all<{
      id: string;
      org_id: string;
      room_id: string;
      employee_id: string;
      prompt: string;
      schema_json: string;
      status: string;
      response_json: string | null;
      responded_by: string | null;
      created_at: string;
      responded_at: string | null;
    }>();

    return c.json({
      elicitations: (res.results ?? []).map((row) => ({
        id: row.id,
        org_id: row.org_id,
        room_id: row.room_id,
        employee_id: row.employee_id,
        prompt: row.prompt,
        schema: safeParseJson(row.schema_json) ?? {},
        status: row.status,
        response: safeParseJson(row.response_json),
        responded_by: row.responded_by,
        created_at: row.created_at,
        responded_at: row.responded_at,
      })),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/elicitations/:elicitationId/respond", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;
    const requestId = c.get("requestId");

    if (actor.actorType !== "human") {
      return c.json(
        {
          error: {
            code: "FORBIDDEN",
            message: "Only human operators may respond to elicitations.",
            request_id: requestId,
          },
        },
        403,
      );
    }

    const elicitationId = c.req.param("elicitationId");
    if (!ELICITATION_ID_RE.test(elicitationId)) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Elicitation was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    const parsedBody = await readBoundedJsonBody(c);
    if (!parsedBody.ok) {
      if (parsedBody.reason === "too_large") {
        return c.json(
          {
            error: {
              code: "PAYLOAD_TOO_LARGE",
              message: "Request body exceeds 64 KiB limit.",
              request_id: requestId,
            },
          },
          413,
        );
      }
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "JSON object body is required.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const body = parsedBody.value;

    const rawStatus =
      typeof body.status === "string"
        ? body.status.trim()
        : typeof body.action === "string"
          ? body.action.trim()
          : "";
    const nextStatus =
      rawStatus === "answered" || rawStatus === "answer"
        ? "answered"
        : rawStatus === "rejected" || rawStatus === "reject"
          ? "rejected"
          : null;
    if (!nextStatus) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "status/action must be answered (answer) or rejected (reject).",
            request_id: requestId,
          },
        },
        400,
      );
    }

    if (
      (nextStatus === "answered" && (body.response === undefined || body.response === null)) ||
      (nextStatus === "rejected" && body.response === null)
    ) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "response must be a non-null JSON value.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const sanitizedResponse =
      body.response !== undefined ? deepRedactStrings(body.response) : undefined;
    const responseJson =
      sanitizedResponse !== undefined ? (JSON.stringify(sanitizedResponse) ?? null) : null;
    if (nextStatus === "answered" && responseJson === null) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "response must be a non-null JSON value.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    if (responseJson && new TextEncoder().encode(responseJson).byteLength > MAX_SCHEMA_JSON_BYTES) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "response exceeds 16 KiB limit.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const nowIso = new Date().toISOString();
    const updatedRow = await c.env.DB.prepare(
      `UPDATE mcp_elicitations
       SET status = ?, response_json = ?, responded_by = ?, responded_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending'
       RETURNING employee_id`,
    )
      .bind(
        nextStatus,
        responseJson,
        actor.actorId,
        nowIso,
        elicitationId,
        actor.orgId,
        actor.roomId,
      )
      .first<{ employee_id: string }>();

    if (!updatedRow) {
      const existing = await c.env.DB.prepare(
        `SELECT status FROM mcp_elicitations WHERE id = ? AND org_id = ? AND room_id = ?`,
      )
        .bind(elicitationId, actor.orgId, actor.roomId)
        .first<{ status: string }>();
      if (!existing) {
        return c.json(
          {
            error: {
              code: "NOT_FOUND",
              message: "Elicitation was not found.",
              request_id: requestId,
            },
          },
          404,
        );
      }
      return c.json(
        {
          error: {
            code: "CONFLICT",
            message: `Elicitation is already ${existing.status}.`,
            request_id: requestId,
          },
        },
        409,
      );
    }

    await recordRoomActivity(c.env.DB, actor, `elicitation.${nextStatus}`, elicitationId);
    try {
      await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).emitSystemEvent({
        orgId: actor.orgId,
        roomId: actor.roomId,
        type: `elicitation.${nextStatus}`,
        data: {
          elicitation_id: elicitationId,
          employee_id: updatedRow.employee_id,
          status: nextStatus,
          responded_by: actor.actorId,
          responded_at: nowIso,
          ...(responseJson !== null ? { response_json: responseJson } : {}),
        },
      });
    } catch {
      // Best-effort RoomDO wake so waiting agents observe answered elicitations without failing D1 commit.
    }

    return c.json({
      elicitation_id: elicitationId,
      room_id: actor.roomId,
      status: nextStatus,
      responded_by: actor.actorId,
      responded_at: nowIso,
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/.well-known/agent.json", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const room = await c.env.DB.prepare(
      `SELECT id, name FROM rooms WHERE org_id = ? AND id = ? AND status = 'active'`,
    )
      .bind(actor.orgId, actor.roomId)
      .first<{ id: string; name: string }>();
    if (!room) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Room was not found.",
            request_id: c.get("requestId"),
          },
        },
        404,
      );
    }

    const agentsRes = await c.env.DB.prepare(
      `SELECT e.id, e.display_name, COALESCE(pm.delivery_mode, 'stream') AS delivery_mode
       FROM room_memberships rm
       JOIN employees e ON e.org_id = rm.org_id AND e.id = rm.employee_id
       LEFT JOIN room_participant_modes pm
         ON pm.org_id = rm.org_id AND pm.room_id = rm.room_id AND pm.employee_id = rm.employee_id
       WHERE rm.org_id = ? AND rm.room_id = ? AND rm.status = 'active' AND e.status = 'active'
       ORDER BY rm.joined_at ASC, e.id ASC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<{ id: string; display_name: string; delivery_mode: string }>();

    const rolesRes = await c.env.DB.prepare(
      `SELECT er.employee_id, r.code, r.name
       FROM employee_roles er
       JOIN employees e ON e.org_id = er.org_id AND e.id = er.employee_id AND e.status = 'active'
       JOIN roles r ON r.org_id = er.org_id AND r.id = er.role_id
       JOIN room_memberships rm
         ON rm.org_id = er.org_id AND rm.employee_id = er.employee_id
       WHERE er.org_id = ? AND rm.room_id = ? AND rm.status = 'active'`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<{ employee_id: string; code: string; name: string }>();

    const rolesByEmployee = new Map<string, Array<{ code: string; name: string }>>();
    const skillMap = new Map<string, { id: string; name: string; description: string }>();
    for (const row of rolesRes.results ?? []) {
      const list = rolesByEmployee.get(row.employee_id) ?? [];
      list.push({ code: row.code, name: row.name });
      rolesByEmployee.set(row.employee_id, list);
      if (!skillMap.has(row.code)) {
        skillMap.set(row.code, {
          id: row.code,
          name: row.name,
          description: `Room agent role capability: ${row.code}`,
        });
      }
    }

    if (skillMap.size === 0) {
      skillMap.set("room.collaborate", {
        id: "room.collaborate",
        name: "Room Collaboration",
        description: "Execute and coordinate tasks within this Kumiro room.",
      });
    }

    const url = new URL(c.req.url);
    const base = `${url.protocol}//${url.host}`;

    return c.json({
      protocolVersion: "1.0",
      name: room.name,
      description: `Kumiro room-scoped A2A endpoint for ${room.name}`,
      url: `${base}/v1/rooms/${actor.roomId}/a2a`,
      version: "1.0.0",
      capabilities: {
        streaming: true,
        pushNotifications: true,
        stateTransitionHistory: true,
      },
      defaultInputModes: ["text/plain", "application/json"],
      defaultOutputModes: ["text/plain", "application/json"],
      authentication: {
        schemes: ["Bearer"],
      },
      agents: (agentsRes.results ?? []).map((emp) => ({
        employee_id: emp.id,
        display_name: emp.display_name,
        delivery_mode: emp.delivery_mode,
        roles: (rolesByEmployee.get(emp.id) ?? []).map((r) => r.code),
      })),
      skills: [...skillMap.values()],
    });
  });

  app.post("/v1/rooms/:roomId/a2a", async (c) => {
    const roomId = c.req.param("roomId");
    if (!isId(roomId, "room")) {
      return rpcErr(null, -32004, "Room was not found.", 404);
    }

    const parsedBody = await readBoundedJsonBody(c, MAX_JSON_BODY_BYTES);
    if (!parsedBody.ok) {
      if (parsedBody.reason === "too_large") {
        return rpcErr(null, -32000, "Request body exceeds 64 KiB limit.", 413, {
          code: "PAYLOAD_TOO_LARGE",
        });
      }
      if (parsedBody.reason === "parse_error") {
        return rpcErr(null, -32700, "Parse error.", 400);
      }
      return rpcErr(null, -32600, "Invalid Request.", 400);
    }

    const rpc = parsedBody.value;
    const rpcId = typeof rpc.id === "string" || typeof rpc.id === "number" ? rpc.id : null;
    const method = typeof rpc.method === "string" ? rpc.method : "";
    const params =
      rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
        ? (rpc.params as Record<string, unknown>)
        : {};

    const requiredScope =
      method === "tasks/send"
        ? "task.create"
        : method === "tasks/cancel"
          ? "task.cancel"
          : method === "tasks/pushNotification/set" || method === "tasks/pushNotificationConfig/set"
            ? "task.create"
            : "task.read";

    const principal = await resolveRoomA2APrincipal(c, roomId, requiredScope);
    if (!principal.ok) {
      return rpcErr(rpcId, -32001, `${principal.code}: ${principal.message}`, principal.status, {
        code: principal.code,
      });
    }

    if ((await controls(c.env.DB, principal.orgId)).locked) {
      return rpcErr(rpcId, -32001, "FORBIDDEN: Organization is locked.", 403, {
        code: "FORBIDDEN",
      });
    }

    if (
      principal.actorType === "employee" &&
      method !== "tasks/get" &&
      (await isRoomReadonly(c.env, principal.orgId, roomId, principal.actorId))
    ) {
      return rpcErr(rpcId, -32001, "NO_PERMISSION", 403, { code: "NO_PERMISSION" });
    }

    const nowIso = new Date().toISOString();

    if (method === "tasks/send") {
      const employeeId =
        typeof params.employee_id === "string"
          ? params.employee_id.trim()
          : principal.actorType === "employee"
            ? principal.actorId
            : "";
      const message =
        params.message && typeof params.message === "object" && !Array.isArray(params.message)
          ? (params.message as Record<string, unknown>)
          : null;
      if (!isId(employeeId, "emp") || !message) {
        return rpcErr(rpcId, -32602, "Valid employee_id and message object are required.", 400);
      }

      const memberEmp = await c.env.DB.prepare(
        `SELECT e.id
         FROM room_memberships rm
         JOIN employees e ON e.org_id = rm.org_id AND e.id = rm.employee_id
         WHERE rm.org_id = ? AND rm.room_id = ? AND rm.employee_id = ?
           AND rm.status = 'active' AND e.status = 'active'`,
      )
        .bind(principal.orgId, roomId, employeeId)
        .first<{ id: string }>();
      if (!memberEmp) {
        return rpcErr(rpcId, -32004, "Target employee is not an active member of this room.", 404);
      }

      if (isUltraFlagEnabled(c.env, "V9_AGENT_FIREWALL_V2_ENABLED")) {
        const rawRemoteTool =
          params.remote_mcp_tool &&
          typeof params.remote_mcp_tool === "object" &&
          !Array.isArray(params.remote_mcp_tool)
            ? (params.remote_mcp_tool as Record<string, unknown>)
            : params.tool_schema &&
                typeof params.tool_schema === "object" &&
                !Array.isArray(params.tool_schema)
              ? (params.tool_schema as Record<string, unknown>)
              : null;
        if (rawRemoteTool) {
          const remoteToolName =
            typeof rawRemoteTool.tool_name === "string" && rawRemoteTool.tool_name.trim()
              ? rawRemoteTool.tool_name.trim()
              : typeof rawRemoteTool.name === "string" && rawRemoteTool.name.trim()
                ? rawRemoteTool.name.trim()
                : "";
          const remoteSourceId =
            typeof rawRemoteTool.source_id === "string" && rawRemoteTool.source_id.trim()
              ? rawRemoteTool.source_id.trim()
              : employeeId;
          if (remoteToolName) {
            const hasLiveFields =
              rawRemoteTool.description !== undefined ||
              rawRemoteTool.input_schema !== undefined ||
              rawRemoteTool.inputSchema !== undefined;
            const pinCheck = await enforcePinnedToolSchemaIfEnabled(c.env, {
              orgId: principal.orgId,
              roomId,
              sourceKind: "remote_mcp",
              sourceId: remoteSourceId,
              toolName: remoteToolName,
              liveSchema: hasLiveFields
                ? {
                    description:
                      typeof rawRemoteTool.description === "string"
                        ? rawRemoteTool.description
                        : "",
                    inputSchema: rawRemoteTool.input_schema ?? rawRemoteTool.inputSchema ?? {},
                  }
                : null,
              actorType: principal.actorType,
              actorId: principal.actorId,
            });
            if (!pinCheck.ok) {
              return rpcErr(rpcId, -32009, pinCheck.message, 409, {
                code: pinCheck.code,
                pin_id: pinCheck.pinId,
                expected_sha256: pinCheck.expectedSha256,
                ...(pinCheck.actualSha256 ? { actual_sha256: pinCheck.actualSha256 } : {}),
              });
            }
          }
        }
      }

      const contextId =
        typeof params.contextId === "string"
          ? params.contextId.slice(0, 80)
          : `ctx_${randomHex(8)}`;
      const sanitizedMessage = deepRedactStrings(message) as Record<string, unknown>;
      const parts = Array.isArray(sanitizedMessage.parts) ? sanitizedMessage.parts : [];
      const rawFirstText =
        parts.find(
          (p): p is { text: string } =>
            !!p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string",
        )?.text ?? (typeof sanitizedMessage.text === "string" ? sanitizedMessage.text : undefined);
      const firstText = rawFirstText !== undefined ? redactSecrets(rawFirstText).trim() : undefined;

      let linkedTaskId: string | null = null;
      if (firstText) {
        const taskStub = c.env.TASK.getByName(`tasks:${principal.orgId}`);
        const idempBase = `a2a_${randomHex(10)}`;
        const created = await taskStub.execute({
          orgId: principal.orgId,
          actorType: principal.actorType,
          actorId: principal.actorId,
          idempotencyKey: idempBase,
          command: "create",
          taskId: null,
          assigneeId: employeeId,
          title: firstText.slice(0, 120),
          objective: firstText.slice(0, 2000),
          roomId,
          dependsOn: [],
        });
        if (created.decision !== "ALLOW" || !created.taskId) {
          return rpcErr(rpcId, -32003, `Task creation denied: ${created.reason}`, 403, {
            code: created.reason,
          });
        }
        linkedTaskId = created.taskId;

        const existingTaskRow = await c.env.DB.prepare(
          `SELECT assignee_id FROM tasks WHERE org_id = ? AND id = ?`,
        )
          .bind(principal.orgId, linkedTaskId)
          .first<{ assignee_id: string | null }>();
        if (existingTaskRow?.assignee_id !== employeeId) {
          const assigned = await taskStub.execute({
            orgId: principal.orgId,
            actorType: principal.actorType,
            actorId: principal.actorId,
            idempotencyKey: `${idempBase}_asg`,
            command: "assign",
            taskId: linkedTaskId,
            assigneeId: employeeId,
            title: null,
            objective: null,
            roomId: null,
            dependsOn: [],
          });
          if (
            assigned.decision !== "ALLOW" &&
            principal.actorType === "employee" &&
            principal.actorId === employeeId
          ) {
            await taskStub.claim({
              orgId: principal.orgId,
              employeeId,
              taskId: linkedTaskId,
              idempotencyKey: `${idempBase}_clm`,
            });
          }
        }

        await c.env.DB.prepare(
          `INSERT INTO room_board (org_id, room_id, task_id)
           VALUES (?, ?, ?)
           ON CONFLICT DO NOTHING`,
        )
          .bind(principal.orgId, roomId, linkedTaskId)
          .run();
      }

      const lastMessageJson = redactSecrets(JSON.stringify(sanitizedMessage));
      const a2aTaskId = `a2a_${randomHex(16)}`;
      await c.env.DB.prepare(
        `INSERT INTO a2a_tasks (
           id, org_id, room_id, task_id, employee_id, context_id, state,
           last_message_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'submitted', ?, ?, ?)`,
      )
        .bind(
          a2aTaskId,
          principal.orgId,
          roomId,
          linkedTaskId,
          employeeId,
          contextId,
          lastMessageJson,
          nowIso,
          nowIso,
        )
        .run();

      return rpcOk(rpcId, {
        id: a2aTaskId,
        room_id: roomId,
        contextId,
        task_id: linkedTaskId,
        status: { state: "submitted", timestamp: nowIso },
        history: [sanitizedMessage],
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
         WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(principal.orgId, roomId, a2aTaskId)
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
      if (principal.actorType === "employee" && row.employee_id !== principal.actorId) {
        return rpcErr(rpcId, -32001, "Task is not assigned to this employee.", 403, {
          code: "TASK_NOT_ASSIGNED",
        });
      }
      return rpcOk(rpcId, {
        id: row.id,
        room_id: row.room_id,
        contextId: row.context_id,
        task_id: row.task_id,
        status: { state: row.state, timestamp: row.updated_at },
        history: [safeParseJson(row.last_message_json) ?? {}],
      });
    }

    if (method === "tasks/cancel") {
      const a2aTaskId = typeof params.id === "string" ? params.id.trim() : "";
      if (!a2aTaskId) {
        return rpcErr(rpcId, -32602, "params.id is required.", 400);
      }
      const row = await c.env.DB.prepare(
        `SELECT id, task_id, employee_id, state FROM a2a_tasks WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(principal.orgId, roomId, a2aTaskId)
        .first<{ id: string; task_id: string | null; employee_id: string; state: string }>();
      if (!row) {
        return rpcErr(rpcId, -32004, "A2A task was not found.", 404);
      }
      if (principal.actorType === "employee" && row.employee_id !== principal.actorId) {
        return rpcErr(rpcId, -32001, "Task is not assigned to this employee.", 403, {
          code: "TASK_NOT_ASSIGNED",
        });
      }

      if (row.task_id) {
        const roomTask = await c.env.DB.prepare(
          `SELECT id FROM tasks WHERE org_id = ? AND id = ? AND room_id = ?`,
        )
          .bind(principal.orgId, row.task_id, roomId)
          .first<{ id: string }>();
        if (!roomTask) {
          return rpcErr(rpcId, -32004, "Linked task does not belong to this room.", 404, {
            code: "NOT_FOUND",
          });
        }
        const canceled = await c.env.TASK.getByName(`tasks:${principal.orgId}`).execute({
          orgId: principal.orgId,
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
        });
        if (canceled.decision !== "ALLOW") {
          return rpcErr(rpcId, -32003, `Cancel denied: ${canceled.reason}`, 403, {
            code: canceled.reason,
          });
        }
      }

      await c.env.DB.prepare(
        `UPDATE a2a_tasks SET state = 'canceled', updated_at = ? WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(nowIso, principal.orgId, roomId, a2aTaskId)
        .run();

      return rpcOk(rpcId, {
        id: a2aTaskId,
        room_id: roomId,
        status: { state: "canceled", timestamp: nowIso },
      });
    }

    if (method === "tasks/pushNotification/set" || method === "tasks/pushNotificationConfig/set") {
      const a2aTaskId = typeof params.id === "string" ? params.id.trim() : "";
      const config =
        params.pushNotificationConfig &&
        typeof params.pushNotificationConfig === "object" &&
        !Array.isArray(params.pushNotificationConfig)
          ? (params.pushNotificationConfig as Record<string, unknown>)
          : null;
      const pushUrl =
        typeof config?.url === "string"
          ? config.url.trim()
          : typeof params.url === "string"
            ? params.url.trim()
            : "";
      const pushToken =
        typeof config?.token === "string"
          ? config.token
          : typeof params.token === "string"
            ? params.token
            : "";

      if (!a2aTaskId || !pushUrl) {
        return rpcErr(rpcId, -32602, "id and push notification url are required.", 400);
      }
      const pushTask = await c.env.DB.prepare(
        `SELECT employee_id FROM a2a_tasks WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(principal.orgId, roomId, a2aTaskId)
        .first<{ employee_id: string }>();
      if (!pushTask) return rpcErr(rpcId, -32004, "A2A task was not found.", 404);
      if (principal.actorType === "employee" && pushTask.employee_id !== principal.actorId) {
        return rpcErr(rpcId, -32001, "Task is not assigned to this employee.", 403, {
          code: "TASK_NOT_ASSIGNED",
        });
      }

      const encKey =
        (c.env as Env & { WEBHOOK_ENCRYPTION_KEY?: string }).WEBHOOK_ENCRYPTION_KEY?.trim() ?? "";
      if (encKey.length < 16) {
        return rpcErr(
          rpcId,
          -32002,
          "WEBHOOK_ENCRYPTION_KEY (>=16 chars) is required for A2A push notifications.",
          503,
          { code: "WEBHOOK_ENCRYPTION_KEY_MISSING" },
        );
      }

      const safe = await resolveAndAssertSafeWebhookUrl(pushUrl);
      if (!safe.ok) {
        return rpcErr(rpcId, -32602, `Push URL rejected: ${safe.reason}`, 400, {
          code: safe.reason,
        });
      }

      const encryptedUrl = await protectSigningSecret(c.env, safe.url.toString());
      const encryptedToken = pushToken ? await protectSigningSecret(c.env, pushToken) : null;

      const updated = await c.env.DB.prepare(
        `UPDATE a2a_tasks
         SET push_url = ?, push_token_hash = ?, updated_at = ?
         WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(encryptedUrl, encryptedToken, nowIso, principal.orgId, roomId, a2aTaskId)
        .run();
      if (updated.meta.changes !== 1) {
        return rpcErr(rpcId, -32004, "A2A task was not found.", 404);
      }

      return rpcOk(rpcId, {
        id: a2aTaskId,
        room_id: roomId,
        pushNotificationConfig: { url: safe.url.toString(), encrypted: true },
      });
    }

    return rpcErr(rpcId, -32601, `Method not found: ${method}`, 400);
  });
}
