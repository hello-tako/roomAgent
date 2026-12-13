import { isId, type TaskCommandName } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { randomHex, resolveGatewayPrincipal } from "./gateway-auth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

const V1_TASK_COMMANDS: Record<string, string> = {
  ack: "task.accept",
  start: "task.accept",
  submit: "task.accept",
  deliver: "task.assign",
  complete: "task.assign",
  request_revision: "artifact.review",
  cancel: "task.cancel",
  fail: "task.cancel",
};

function buildOpenApiSpec(baseUrl: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Kumiro Universal Agent Gateway API",
      version: "1.0.0",
      description:
        "Single-header Bearer API (Scoped Bot PAT kmr_bot_* or OAuth 2.1 kmr_at_*) for coding agents, daily-work bots, and automations.",
    },
    servers: [{ url: baseUrl }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "kmr_bot_* | kmr_at_*",
        },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      "/v1/me": {
        get: {
          operationId: "getMe",
          summary: "Return authenticated principal identity, organization, and effective scopes.",
          responses: { "200": { description: "Principal details" } },
        },
      },
      "/v1/rooms": {
        get: {
          operationId: "listRooms",
          summary: "List active rooms accessible to the authenticated principal.",
          responses: { "200": { description: "List of rooms" } },
        },
      },
      "/v1/rooms/{roomId}/messages": {
        get: {
          operationId: "listRoomMessages",
          summary: "Read recent chronological events/messages in a room.",
          parameters: [
            { name: "roomId", in: "path", required: true, schema: { type: "string" } },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 100 },
            },
          ],
          responses: { "200": { description: "Room event history" } },
        },
        post: {
          operationId: "postRoomMessage",
          summary: "Post a message to a room.",
          parameters: [{ name: "roomId", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["text"],
                  properties: {
                    text: { type: "string", minLength: 1, maxLength: 2000 },
                    reply_to_seq: { type: "integer", minimum: 1 },
                    task_id: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "201": { description: "Message created" } },
        },
      },
      "/v1/rooms/{roomId}/memory": {
        get: {
          operationId: "getRoomMemory",
          summary: "Read active room memory notes.",
          parameters: [{ name: "roomId", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Room memory notes" } },
        },
      },
      "/v1/tasks": {
        get: {
          operationId: "listTasks",
          summary: "List tasks in the workspace (optionally filtered by room_id or state).",
          parameters: [
            { name: "room_id", in: "query", required: false, schema: { type: "string" } },
            { name: "state", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: { "200": { description: "List of tasks" } },
        },
        post: {
          operationId: "createTask",
          summary: "Create a new task in a room.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["room_id", "title", "objective"],
                  properties: {
                    room_id: { type: "string" },
                    title: { type: "string", minLength: 1, maxLength: 120 },
                    objective: { type: "string", minLength: 1, maxLength: 2000 },
                    depends_on: { type: "array", items: { type: "string" } },
                  },
                },
              },
            },
          },
          responses: { "201": { description: "Task created" } },
        },
      },
      "/v1/tasks/{taskId}/commands": {
        post: {
          operationId: "runTaskCommand",
          summary:
            "Transition a task state (ack, start, submit, complete, cancel, fail, request_revision).",
          parameters: [{ name: "taskId", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["command"],
                  properties: {
                    command: {
                      type: "string",
                      enum: [
                        "ack",
                        "start",
                        "submit",
                        "deliver",
                        "complete",
                        "request_revision",
                        "cancel",
                        "fail",
                      ],
                    },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Task transitioned" } },
        },
      },
      "/v1/bot-templates": {
        get: {
          operationId: "listBotTemplates",
          summary:
            "List curated coding and daily-work bot templates (Claude, Codex, Gemini, Muse, Grokbot, Cue).",
          responses: { "200": { description: "Curated bot templates" } },
        },
      },
      "/v1/playbooks": {
        get: {
          operationId: "listPlaybooks",
          summary: "List built-in daily-work and engineering room playbooks.",
          responses: { "200": { description: "Built-in playbooks" } },
        },
      },
      "/v1/orgs/{orgId}/bots/quick-connect": {
        post: {
          operationId: "quickConnectBot",
          summary:
            "One-click zero-trust bot onboarding: hires employee, assigns least-privilege role, joins room, and issues scoped PAT.",
          parameters: [{ name: "orgId", in: "path", required: true, schema: { type: "string" } }],
          responses: { "201": { description: "Bot provisioned with protocol connection bundle" } },
        },
      },
      "/v1/orgs/{orgId}/rooms/{roomId}/playbooks/{playbookId}/run": {
        post: {
          operationId: "runRoomPlaybook",
          summary:
            "Execute a curated room playbook to create structured tasks/DAG and post kickoff announcement.",
          parameters: [
            { name: "orgId", in: "path", required: true, schema: { type: "string" } },
            { name: "roomId", in: "path", required: true, schema: { type: "string" } },
            { name: "playbookId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "201": { description: "Playbook tasks created" } },
        },
      },
      "/acp/v1/capabilities": {
        get: {
          operationId: "getAcpCapabilities",
          summary: "Discover Agent Client Protocol (ACP) 2-way JSON-RPC 2.0 gateway capabilities.",
          responses: { "200": { description: "ACP capabilities" } },
        },
      },
    },
  };
}

function denyResponse(c: Ctx, reason: string): Response {
  const status = reason === "NO_SCOPE" || reason === "SUSPENDED_AGENT_DENY" ? 403 : 401;
  return c.json(
    {
      error: {
        code: reason,
        message:
          status === 403
            ? "Token lacks required scope or principal is suspended."
            : "Valid gateway bearer token is required.",
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

export function registerV1RestRoutes(app: ApiApp): void {
  app.get("/v1/openapi.json", (c) => {
    const url = new URL(c.req.url);
    return c.json(buildOpenApiSpec(`${url.protocol}//${url.host}`));
  });

  app.get("/v1/me", async (c) => {
    const principal = await resolveGatewayPrincipal(c.env, c.req.header("authorization"));
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);
    return c.json({
      org_id: principal.orgId,
      actor_type: principal.actorType,
      actor_id: principal.actorId,
      display_name: principal.displayName,
      token_id: principal.tokenId,
      token_kind: principal.tokenKind,
      roles: principal.roles,
      scopes: principal.scopes,
    });
  });

  app.get("/v1/rooms", async (c) => {
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      "room.read",
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);

    if (principal.actorType === "employee") {
      const rows = await c.env.DB.prepare(
        `SELECT r.id, r.name, r.status, r.created_at
         FROM room_memberships m
         JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
         WHERE m.org_id = ? AND m.employee_id = ? AND m.status = 'active' AND r.status = 'active'
         ORDER BY r.id ASC
         LIMIT 100`,
      )
        .bind(principal.orgId, principal.actorId)
        .all<{ id: string; name: string; status: string; created_at: string }>();
      return c.json({ rooms: rows.results });
    }

    const rows = await c.env.DB.prepare(
      `SELECT id, name, status, created_at
       FROM rooms
       WHERE org_id = ? AND status = 'active'
       ORDER BY id ASC
       LIMIT 100`,
    )
      .bind(principal.orgId)
      .all<{ id: string; name: string; status: string; created_at: string }>();
    return c.json({ rooms: rows.results });
  });

  app.get("/v1/rooms/:roomId/messages", async (c) => {
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      "room.read",
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);

    const roomId = c.req.param("roomId");
    const requestId = c.get("requestId");
    if (!isId(roomId, "room")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Room was not found.", request_id: requestId } },
        404,
      );
    }
    const rawLimit = Number(c.req.query("limit") ?? "50");
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 100 ? rawLimit : 50;

    const log = await c.env.ROOM.getByName(`room:${principal.orgId}:${roomId}`).history({
      orgId: principal.orgId,
      roomId,
      actorType: principal.actorType,
      actorId: principal.actorId,
      beforeSeq: null,
      limit,
    });
    if (log.decision !== "ALLOW") {
      return c.json(
        {
          error: { code: log.reason, message: "Room history was rejected.", request_id: requestId },
        },
        log.reason === "TENANT_BOUNDARY" ? 404 : 403,
      );
    }
    return c.json({ room_id: roomId, events: log.events });
  });

  app.post("/v1/rooms/:roomId/messages", async (c) => {
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      "room.message.send",
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);

    const roomId = c.req.param("roomId");
    const requestId = c.get("requestId");
    if (!isId(roomId, "room")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Room was not found.", request_id: requestId } },
        404,
      );
    }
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
          error: { code: "INVALID_INPUT", message: "Expected JSON object.", request_id: requestId },
        },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
    const text =
      typeof rec.text === "string"
        ? rec.text.trim()
        : typeof rec.body === "string"
          ? rec.body.trim()
          : "";
    if (!text || text.length > 2000) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "text (1..2000 chars) is required.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const idempotencyKey = c.req.header("x-idempotency-key")?.trim() || `v1msg_${randomHex(10)}`;
    const posted = await c.env.ROOM.getByName(`room:${principal.orgId}:${roomId}`).postMessage({
      orgId: principal.orgId,
      roomId,
      actorType: principal.actorType,
      actorId: principal.actorId,
      body: text,
      idempotencyKey,
      replyToSeq: typeof rec.reply_to_seq === "number" ? rec.reply_to_seq : null,
      taskId: typeof rec.task_id === "string" && isId(rec.task_id, "task") ? rec.task_id : null,
    });
    if (posted.decision !== "ALLOW" || !posted.event) {
      return c.json(
        { error: { code: posted.reason, message: "Message was rejected.", request_id: requestId } },
        posted.reason === "TENANT_BOUNDARY" ? 404 : 403,
      );
    }
    return c.json(
      {
        room_id: roomId,
        seq: posted.event.seq,
        event_id: posted.event.event_id,
        duplicate: posted.duplicate,
      },
      posted.duplicate ? 200 : 201,
    );
  });

  app.get("/v1/rooms/:roomId/memory", async (c) => {
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      "room.read",
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);

    const roomId = c.req.param("roomId");
    const requestId = c.get("requestId");
    if (!isId(roomId, "room")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Room was not found.", request_id: requestId } },
        404,
      );
    }
    const memory = await c.env.ROOM.getByName(`room:${principal.orgId}:${roomId}`).memory({
      orgId: principal.orgId,
      roomId,
      actorType: principal.actorType,
      actorId: principal.actorId,
    });
    if (memory.decision !== "ALLOW") {
      return c.json(
        {
          error: {
            code: memory.reason,
            message: "Room memory unavailable.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    return c.json({ room_id: roomId, notes: memory.notes });
  });

  app.get("/v1/tasks", async (c) => {
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      "task.read",
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);

    const roomId = c.req.query("room_id");
    const state = c.req.query("state");
    const requestId = c.get("requestId");
    if (roomId && !isId(roomId, "room")) {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid room_id.", request_id: requestId } },
        400,
      );
    }
    const rows = await c.env.DB.prepare(
      `SELECT id, room_id, title, objective, state, assignee_id, updated_at
       FROM tasks
       WHERE org_id = ?
         AND (? IS NULL OR room_id = ?)
         AND (? IS NULL OR state = ?)
       ORDER BY updated_at DESC
       LIMIT 50`,
    )
      .bind(
        principal.orgId,
        roomId ?? null,
        roomId ?? null,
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
    return c.json({ tasks: rows.results });
  });

  app.post("/v1/tasks", async (c) => {
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      "task.create",
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);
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
          error: { code: "INVALID_INPUT", message: "Expected JSON object.", request_id: requestId },
        },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
    const roomId = typeof rec.room_id === "string" ? rec.room_id.trim() : "";
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const objective = typeof rec.objective === "string" ? rec.objective.trim() : "";
    const dependsOn = Array.isArray(rec.depends_on)
      ? rec.depends_on.filter((d): d is string => typeof d === "string")
      : [];
    if (!isId(roomId, "room") || !title || !objective) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "room_id, title, and objective are required.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const idempotencyKey = c.req.header("x-idempotency-key")?.trim() || `v1tsk_${randomHex(10)}`;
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
      return c.json(
        {
          error: {
            code: res.reason,
            message: "Task creation was rejected.",
            request_id: requestId,
          },
        },
        res.reason === "TENANT_BOUNDARY" ? 404 : 403,
      );
    }
    return c.json(
      { task_id: res.taskId, state: res.state, duplicate: res.duplicate },
      res.duplicate ? 200 : 201,
    );
  });

  app.post("/v1/tasks/:taskId/commands", async (c) => {
    const taskId = c.req.param("taskId");
    const requestId = c.get("requestId");
    if (!isId(taskId, "task")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Task was not found.", request_id: requestId } },
        404,
      );
    }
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
          error: { code: "INVALID_INPUT", message: "Expected JSON object.", request_id: requestId },
        },
        400,
      );
    }
    const command =
      typeof (body as Record<string, unknown>).command === "string"
        ? ((body as Record<string, unknown>).command as string)
        : "";
    const requiredScope = V1_TASK_COMMANDS[command];
    if (!requiredScope) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Unsupported task command.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      requiredScope,
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);

    const idempotencyKey = c.req.header("x-idempotency-key")?.trim() || `v1cmd_${randomHex(10)}`;
    const res = await c.env.TASK.getByName(`tasks:${principal.orgId}`).execute({
      orgId: principal.orgId,
      actorType: principal.actorType,
      actorId: principal.actorId,
      idempotencyKey,
      command: command as TaskCommandName,
      taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    if (res.decision !== "ALLOW") {
      return c.json(
        {
          error: { code: res.reason, message: "Task command was rejected.", request_id: requestId },
        },
        res.reason === "INVALID_TRANSITION" ? 400 : 403,
      );
    }
    return c.json({ task_id: res.taskId, state: res.state, duplicate: res.duplicate });
  });
}
