import { isId, redactSecrets, type TaskCommandName } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { assertEntitlement, historyCutoffIso, planLimitResponse } from "./entitlements";
import { assertTokenRoomScope, randomHex, resolveGatewayPrincipal } from "./gateway-auth";
import { configuredApiOrigin } from "./http-guard";
import {
  clampSseDurationMs,
  createRoomSseResponse,
  mapPresenceJson,
  parseSseCursor,
} from "./sse-stream";
import { isUltraFlagEnabled } from "./ultra-flags";
import { isV7GatewayEnabled } from "./v7-flag";
import { moderateEmployeeMessageIfNeeded } from "./v11-moderation";
import { buildV10OpenApiPathsAndSchemas, registerV10ProtocolMeshRoutes } from "./v10-protocol-mesh";
import { buildPublicOpenApiDocument, dispatchW5PublicApiWebhooks } from "./w5-public-api-sdk";
import { evaluateW7ResourceCreation, recordServerUsageMeters } from "./w7-metering-billing";
import {
  enforceW7RoomRbacIfEnabled,
  resolveW7HumanRole,
  resolveW7RoomScopeFilter,
} from "./w7-team-enterprise-growth";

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
      ...Object.fromEntries(
        [
          ["/v1/rooms/{roomId}/events", "get", "streamRoomEvents", "Stream room events via SSE."],
          [
            "/v1/rooms/{roomId}/catchup",
            "get",
            "getRoomCatchup",
            "Smart catch-up digest (< 16 KB) of unread mentions, recent messages, open tasks, and decisions.",
          ],
          ["/v1/rooms/{roomId}/deliveries", "get", "listRoomDeliveries", "List delivery receipts."],
          ["/v1/rooms/{roomId}/deliveries/{seq}/ack", "post", "ackRoomDelivery", "Ack delivery."],
          ["/v1/rooms/{roomId}/heartbeat", "post", "heartbeatRoomPresence", "Update presence."],
          ["/v1/rooms/{roomId}/presence", "get", "getRoomPresence", "Read room presence."],
          ["/v1/rooms/{roomId}/sla", "put", "configureRoomSla", "Configure seen-SLA."],
        ].map(([p, m, id, summary]) => [
          p,
          { [m!]: { operationId: id, summary, responses: { "200": { description: "OK" } } } },
        ]),
      ),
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

function buildGptOpenApiSpec(baseUrl: string): Record<string, unknown> {
  const errRef = { $ref: "#/components/schemas/ErrorResponse" };
  const errResponses = {
    "401": {
      description: "Missing, invalid, expired, or revoked Bearer token.",
      content: { "application/json": { schema: errRef } },
    },
    "403": {
      description: "Insufficient scope or token room-scope mismatch.",
      content: { "application/json": { schema: errRef } },
    },
  };
  const roomIdParam = {
    name: "roomId",
    in: "path",
    required: true,
    description: "Target room identifier (room_*).",
    schema: { type: "string", pattern: "^room_[0-9a-f]{32}$" },
  };
  const jsonContent = (schema: Record<string, unknown>) => ({
    "application/json": { schema },
  });

  return {
    openapi: "3.1.0",
    info: {
      title: "Kumiro Custom GPT Actions API",
      version: "1.0.0",
      description:
        "Curated OpenAPI 3.1.0 surface (15 operations, strictly <= 25) for Custom GPT Actions and HTTP agents authenticating with a Bearer token (kmr_bot_* or kmr_at_*).",
    },
    servers: [{ url: baseUrl }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "kmr_bot_* | kmr_at_*",
        },
      },
      schemas: {
        ErrorResponse: {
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
        RoomSummary: {
          type: "object",
          required: ["id", "name", "status", "created_at"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            status: { type: "string" },
            created_at: { type: "string", format: "date-time" },
          },
        },
        TaskSummary: {
          type: "object",
          required: ["id", "title", "objective", "state", "updated_at"],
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
      },
    },
    paths: {
      "/v1/me": {
        get: {
          operationId: "getMe",
          summary: "Return authenticated principal identity, organization, room scope, and scopes.",
          responses: {
            "200": {
              description: "Authenticated principal details.",
              content: jsonContent({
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
                  token_kind: { type: "string" },
                  room_id: { type: ["string", "null"] },
                  roles: { type: "array", items: { type: "string" } },
                  scopes: { type: "array", items: { type: "string" } },
                },
              }),
            },
            "401": errResponses["401"],
          },
        },
      },
      "/v1/rooms": {
        get: {
          operationId: "listRooms",
          summary: "List active rooms accessible to the authenticated principal.",
          responses: {
            "200": {
              description: "Accessible active rooms (restricted to the pinned room when scoped).",
              content: jsonContent({
                type: "object",
                required: ["rooms"],
                properties: {
                  rooms: { type: "array", items: { $ref: "#/components/schemas/RoomSummary" } },
                },
              }),
            },
            ...errResponses,
          },
        },
      },
      "/v1/rooms/{roomId}/messages": {
        get: {
          operationId: "listRoomMessages",
          summary: "Read recent chronological messages and events in a room.",
          parameters: [
            roomIdParam,
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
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
              description: "Room event history.",
              content: jsonContent({
                type: "object",
                required: ["room_id", "events"],
                properties: {
                  room_id: { type: "string" },
                  events: { type: "array", items: { type: "object" } },
                },
              }),
            },
            ...errResponses,
          },
        },
        post: {
          operationId: "postRoomMessage",
          summary: "Post a message to a room.",
          parameters: [roomIdParam],
          requestBody: {
            required: true,
            content: jsonContent({
              type: "object",
              required: ["text"],
              properties: {
                text: { type: "string", minLength: 1, maxLength: 2000 },
                reply_to_seq: { type: "integer", minimum: 1 },
                task_id: { type: "string" },
              },
            }),
          },
          responses: {
            "201": {
              description: "Message created.",
              content: jsonContent({
                type: "object",
                required: ["room_id", "seq", "event_id", "duplicate"],
                properties: {
                  room_id: { type: "string" },
                  seq: { type: "integer" },
                  event_id: { type: "string" },
                  duplicate: { type: "boolean" },
                },
              }),
            },
            "202": {
              description: "Message queued for room manager approval before publishing.",
              content: jsonContent({
                type: "object",
                required: ["room_id", "status", "pending_message_id", "created_at"],
                properties: {
                  room_id: { type: "string" },
                  status: { type: "string", enum: ["pending_approval"] },
                  pending_message_id: { type: "string" },
                  created_at: { type: "string", format: "date-time" },
                },
              }),
            },
            ...errResponses,
          },
        },
      },
      "/v1/rooms/{roomId}/memory": {
        get: {
          operationId: "getRoomMemory",
          summary: "Read active room memory notes.",
          parameters: [roomIdParam],
          responses: {
            "200": {
              description: "Room memory notes.",
              content: jsonContent({
                type: "object",
                required: ["room_id", "notes"],
                properties: {
                  room_id: { type: "string" },
                  notes: { type: "array", items: { type: "object" } },
                },
              }),
            },
            ...errResponses,
          },
        },
      },
      "/v1/rooms/{roomId}/catchup": {
        get: {
          operationId: "getRoomCatchup",
          summary:
            "Smart catch-up digest (< 16 KB) returning unread mentions, recent messages, open tasks, decisions, and latest room summary since since_seq.",
          parameters: [
            roomIdParam,
            {
              name: "since_seq",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 0, default: 0 },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 50, default: 24 },
            },
          ],
          responses: {
            "200": {
              description: "Structured smart catch-up digest guaranteed under 16 KB.",
              content: jsonContent({
                type: "object",
                required: [
                  "room_id",
                  "since_seq",
                  "latest_seq",
                  "next_cursor",
                  "truncated",
                  "unread_mentions",
                  "recent_messages",
                  "open_tasks",
                  "recent_decisions",
                  "pending_decision_gates",
                ],
                properties: {
                  room_id: { type: "string" },
                  since_seq: { type: "integer" },
                  latest_seq: { type: "integer" },
                  next_cursor: { type: "integer" },
                  truncated: { type: "boolean" },
                  room_summary: { type: ["string", "null"] },
                  unread_mentions: { type: "array", items: { type: "object" } },
                  recent_messages: { type: "array", items: { type: "object" } },
                  open_tasks: { type: "array", items: { type: "object" } },
                  recent_decisions: { type: "array", items: { type: "object" } },
                  pending_decision_gates: { type: "array", items: { type: "object" } },
                  generated_at: { type: "string", format: "date-time" },
                },
              }),
            },
            ...errResponses,
          },
        },
      },
      "/v1/rooms/{roomId}/events": {
        get: {
          operationId: "streamRoomEvents",
          summary: "Stream room events via Server-Sent Events (SSE).",
          parameters: [
            roomIdParam,
            {
              name: "since_seq",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 0 },
            },
            {
              name: "max_duration_ms",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1000 },
            },
          ],
          responses: {
            "200": {
              description: "SSE stream of room events.",
              content: { "text/event-stream": { schema: { type: "string" } } },
            },
            ...errResponses,
          },
        },
      },
      "/v1/rooms/{roomId}/deliveries": {
        get: {
          operationId: "listRoomDeliveries",
          summary: "List delivery receipts and SLA configuration for a room.",
          parameters: [
            roomIdParam,
            {
              name: "seq",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1 },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 1, maximum: 200, default: 100 },
            },
          ],
          responses: {
            "200": {
              description: "Room delivery receipts.",
              content: jsonContent({
                type: "object",
                required: ["room_id", "sla", "deliveries"],
                properties: {
                  room_id: { type: "string" },
                  sla: { type: "object" },
                  deliveries: { type: "array", items: { type: "object" } },
                },
              }),
            },
            ...errResponses,
          },
        },
      },
      "/v1/rooms/{roomId}/deliveries/{seq}/ack": {
        post: {
          operationId: "ackRoomDelivery",
          summary: "Acknowledge delivery status for a room event sequence number.",
          parameters: [
            roomIdParam,
            {
              name: "seq",
              in: "path",
              required: true,
              schema: { type: "integer", minimum: 1 },
            },
          ],
          requestBody: {
            required: true,
            content: jsonContent({
              type: "object",
              required: ["status"],
              properties: {
                status: { type: "string", enum: ["seen", "working", "done", "failed"] },
                detail: { type: ["string", "null"] },
              },
            }),
          },
          responses: {
            "200": {
              description: "Delivery status updated.",
              content: jsonContent({
                type: "object",
                required: ["ok", "room_id", "seq", "employee_id", "status", "updated_at"],
                properties: {
                  ok: { type: "boolean" },
                  room_id: { type: "string" },
                  seq: { type: "integer" },
                  employee_id: { type: "string" },
                  status: { type: "string" },
                  updated_at: { type: "string", format: "date-time" },
                },
              }),
            },
            ...errResponses,
          },
        },
      },
      "/v1/rooms/{roomId}/heartbeat": {
        post: {
          operationId: "heartbeatRoomPresence",
          summary: "Report agent presence heartbeat in a room.",
          parameters: [roomIdParam],
          requestBody: {
            required: false,
            content: jsonContent({
              type: "object",
              properties: {
                state: { type: "string", enum: ["online", "idle", "offline", "overloaded"] },
                delivery_mode: {
                  type: "string",
                  enum: ["push", "stream", "bridge", "hosted_runner", "manual"],
                },
                active_work_count: { type: "integer", minimum: 0 },
              },
            }),
          },
          responses: {
            "200": {
              description: "Presence heartbeat recorded.",
              content: jsonContent({
                type: "object",
                required: ["ok", "room_id", "employee_id", "state", "last_heartbeat_at"],
                properties: {
                  ok: { type: "boolean" },
                  room_id: { type: "string" },
                  employee_id: { type: "string" },
                  state: { type: "string" },
                  active_work_count: { type: "integer" },
                  delivery_mode: { type: "string" },
                  last_heartbeat_at: { type: "string", format: "date-time" },
                },
              }),
            },
            ...errResponses,
          },
        },
      },
      "/v1/rooms/{roomId}/presence": {
        get: {
          operationId: "getRoomPresence",
          summary: "Read current presence snapshot for a room.",
          parameters: [roomIdParam],
          responses: {
            "200": {
              description: "Room presence entries.",
              content: jsonContent({
                type: "object",
                required: ["room_id", "presence"],
                properties: {
                  room_id: { type: "string" },
                  presence: { type: "array", items: { type: "object" } },
                },
              }),
            },
            ...errResponses,
          },
        },
      },
      "/v1/rooms/{roomId}/sla": {
        put: {
          operationId: "configureRoomSla",
          summary: "Configure seen-SLA timeout and auto-reassignment for a room.",
          parameters: [roomIdParam],
          requestBody: {
            required: true,
            content: jsonContent({
              type: "object",
              properties: {
                seen_sla_seconds: { type: "integer", minimum: 0 },
                auto_reassign: { type: "boolean" },
              },
            }),
          },
          responses: {
            "200": {
              description: "Updated room SLA configuration.",
              content: jsonContent({
                type: "object",
                required: ["room_id", "seen_sla_seconds", "auto_reassign"],
                properties: {
                  room_id: { type: "string" },
                  seen_sla_seconds: { type: "integer" },
                  auto_reassign: { type: "boolean" },
                },
              }),
            },
            ...errResponses,
          },
        },
      },
      "/v1/tasks": {
        get: {
          operationId: "listTasks",
          summary: "List tasks (filtered by optional room_id or state, and pinned token room).",
          parameters: [
            { name: "room_id", in: "query", required: false, schema: { type: "string" } },
            { name: "state", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "List of matching tasks.",
              content: jsonContent({
                type: "object",
                required: ["tasks"],
                properties: {
                  tasks: { type: "array", items: { $ref: "#/components/schemas/TaskSummary" } },
                },
              }),
            },
            ...errResponses,
          },
        },
        post: {
          operationId: "createTask",
          summary: "Create a new task in a room.",
          requestBody: {
            required: true,
            content: jsonContent({
              type: "object",
              required: ["room_id", "title", "objective"],
              properties: {
                room_id: { type: "string", pattern: "^room_[0-9a-f]{32}$" },
                title: { type: "string", minLength: 1, maxLength: 120 },
                objective: { type: "string", minLength: 1, maxLength: 2000 },
                depends_on: { type: "array", items: { type: "string" } },
              },
            }),
          },
          responses: {
            "201": {
              description: "Task created.",
              content: jsonContent({
                type: "object",
                required: ["task_id", "state", "duplicate"],
                properties: {
                  task_id: { type: "string" },
                  state: { type: "string" },
                  duplicate: { type: "boolean" },
                },
              }),
            },
            ...errResponses,
          },
        },
      },
      "/v1/tasks/{taskId}/commands": {
        post: {
          operationId: "runTaskCommand",
          summary:
            "Transition a task state (ack, start, submit, deliver, complete, cancel, fail, request_revision).",
          parameters: [
            {
              name: "taskId",
              in: "path",
              required: true,
              schema: { type: "string", pattern: "^task_[0-9a-f]{32}$" },
            },
          ],
          requestBody: {
            required: true,
            content: jsonContent({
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
            }),
          },
          responses: {
            "200": {
              description: "Task transitioned.",
              content: jsonContent({
                type: "object",
                required: ["task_id", "state", "duplicate"],
                properties: {
                  task_id: { type: "string" },
                  state: { type: "string" },
                  duplicate: { type: "boolean" },
                },
              }),
            },
            ...errResponses,
          },
        },
      },
    },
  };
}

function v1Err(c: Ctx, status: 400 | 401 | 403 | 404 | 409 | 429, code: string, message: string) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

async function requireToolCallQuota(c: Ctx, orgId: string): Promise<Response | null> {
  const check = await assertEntitlement(c.env, orgId, { kind: "tool_calls", consume: true });
  return check.ok ? null : planLimitResponse(c, check.denial);
}

async function resolveV1GatewayPrincipal(
  c: Ctx,
  requiredScope: string | undefined,
  options?: { allowWhenV7Disabled?: boolean; roomId?: string; taskId?: string },
) {
  const auth = c.req.header("authorization");
  const gwOpts = { ...options, request: c.req.raw };
  const primary = await resolveGatewayPrincipal(c.env, auth, undefined, requiredScope, gwOpts);
  if (
    primary.decision === "DENY" &&
    primary.reason === "NO_SCOPE" &&
    requiredScope &&
    (requiredScope === "room.message.send" || requiredScope === "task.create") &&
    isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")
  ) {
    const base = await resolveGatewayPrincipal(c.env, auth, undefined, undefined, gwOpts);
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

function denyResponse(c: Ctx, reason: string): Response {
  if (reason === "NO_SCOPE") {
    c.header("www-authenticate", 'Bearer error="insufficient_scope"');
    return v1Err(c, 403, "insufficient_scope", "Token lacks the required scope.");
  }
  if (reason === "TOKEN_ROOM_SCOPE_MISMATCH") {
    return v1Err(c, 403, "TOKEN_ROOM_SCOPE_MISMATCH", "Token is scoped to a different room.");
  }
  if (reason === "SCOPE_ATTENUATED_DENIED") {
    return v1Err(
      c,
      403,
      "SCOPE_ATTENUATED_DENIED",
      "DPoP ephemeral task token scope or boundary was denied.",
    );
  }
  if (
    reason === "DPOP_PROOF_INVALID" ||
    reason === "DPOP_JKT_MISMATCH" ||
    reason === "DPOP_REPLAY_DETECTED" ||
    reason === "TOKEN_EXPIRED" ||
    reason === "TOKEN_REVOKED"
  ) {
    c.header("www-authenticate", `DPoP error="${reason.toLowerCase()}"`);
    return v1Err(c, 401, reason, "DPoP authentication failed.");
  }
  const status =
    reason === "NOT_FOUND" || reason === "TENANT_BOUNDARY"
      ? 404
      : reason === "NO_PERMISSION" || reason === "SUSPENDED_AGENT_DENY"
        ? 403
        : 401;
  return c.json(
    {
      error: {
        code: reason,
        message:
          status === 404
            ? "Room was not found."
            : status === 403
              ? "Token lacks required scope or principal is suspended."
              : "Valid gateway bearer token is required.",
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

async function resolveRoomActor(c: Ctx, roomId: string, requiredScope: string) {
  if (!isId(roomId, "room")) return { ok: false as const, response: denyResponse(c, "NOT_FOUND") };
  const auth = c.req.header("authorization") ?? "";
  const raw = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (/^hum_[0-9a-f]{64}$/.test(raw)) {
    const row = await c.env.DB.prepare(
      `SELECT org_id FROM rooms WHERE id = ? AND status = 'active'`,
    )
      .bind(roomId)
      .first<{ org_id: string }>();
    if (!row || !isId(row.org_id, "org"))
      return { ok: false as const, response: denyResponse(c, "NOT_FOUND") };
    const v = await c.env.ORGANIZATION.getByName(`org:${row.org_id}`).verifyHumanSession({
      orgId: row.org_id,
      token: raw,
    });
    if (v.decision !== "ALLOW" || !v.userId)
      return { ok: false as const, response: denyResponse(c, v.reason) };
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      row.org_id,
      v.userId,
      roomId,
      requiredScope,
    );
    if (!w7Rbac.allow) {
      return {
        ok: false as const,
        response: v1Err(c, 403, w7Rbac.reason, "W7 role policy forbids access to this room."),
      };
    }
    return { ok: true as const, orgId: row.org_id, actorType: "human" as const, actorId: v.userId };
  }
  const p = await resolveGatewayPrincipal(c.env, auth, undefined, requiredScope, {
    request: c.req.raw,
    roomId,
  });
  if (p.decision !== "ALLOW") return { ok: false as const, response: denyResponse(c, p.reason) };
  const roomScope = assertTokenRoomScope(p.roomId, roomId);
  if (!roomScope.ok) {
    return { ok: false as const, response: v1Err(c, 403, roomScope.code, roomScope.message) };
  }
  if (p.actorType === "human") {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      p.orgId,
      p.actorId,
      roomId,
      requiredScope,
    );
    if (!w7Rbac.allow) {
      return {
        ok: false as const,
        response: v1Err(c, 403, w7Rbac.reason, "W7 role policy forbids access to this room."),
      };
    }
  }
  return { ok: true as const, orgId: p.orgId, actorType: p.actorType, actorId: p.actorId };
}

async function openRoomRoute(c: Ctx, requiredScope: string) {
  const roomId = c.req.param("roomId");
  const actor = await resolveRoomActor(c, roomId, requiredScope);
  if (!actor.ok) return actor;
  return {
    ok: true as const,
    base: { orgId: actor.orgId, roomId, actorType: actor.actorType, actorId: actor.actorId },
    stub: c.env.ROOM.getByName(`room:${actor.orgId}:${roomId}`),
  };
}

async function readJsonObj(c: Ctx): Promise<Record<string, unknown> | null> {
  try {
    const body = await c.req.json();
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function registerV1RestRoutes(app: ApiApp): void {
  app.get("/v1/openapi-gpt.json", (c) => {
    if (
      !isV7GatewayEnabled(c.env) &&
      !isUltraFlagEnabled(c.env, "W5_PUBLIC_API_SDK_ENABLED") &&
      !isUltraFlagEnabled(c.env, "V11_KNOCK_PAIR_ENABLED")
    ) {
      return c.json(
        {
          error: {
            code: "FEATURE_DISABLED",
            message: "Feature is disabled.",
            request_id: c.get("requestId"),
          },
        },
        404,
      );
    }
    const url = new URL(c.req.url);
    const baseUrl = configuredApiOrigin(c.env) ?? `${url.protocol}//${url.host}`;
    c.header("cache-control", "public, max-age=300");
    return c.json(buildGptOpenApiSpec(baseUrl));
  });

  app.get("/v1/openapi.json", (c) => {
    const w5Enabled = isUltraFlagEnabled(c.env, "W5_PUBLIC_API_SDK_ENABLED");
    const v7Enabled = isV7GatewayEnabled(c.env);
    const v10Enabled = isUltraFlagEnabled(c.env, "V10_PROTOCOL_MESH_ENABLED");
    if (!w5Enabled && !v7Enabled && !v10Enabled) {
      return c.json(
        {
          error: {
            code: "FEATURE_DISABLED",
            message: "Feature is disabled.",
            request_id: c.get("requestId"),
          },
        },
        404,
      );
    }
    const url = new URL(c.req.url);
    const baseUrl = `${url.protocol}//${url.host}`;
    let baseDoc: Record<string, unknown>;
    if (w5Enabled && !v7Enabled) {
      baseDoc = buildPublicOpenApiDocument(baseUrl);
    } else if (w5Enabled && v7Enabled) {
      const w5Doc = buildPublicOpenApiDocument(baseUrl);
      const v7Doc = buildOpenApiSpec(baseUrl);
      baseDoc = {
        ...w5Doc,
        paths: {
          ...(v7Doc.paths as Record<string, unknown>),
          ...(w5Doc.paths as Record<string, unknown>),
        },
      };
    } else {
      baseDoc = buildOpenApiSpec(baseUrl);
    }
    if (!v10Enabled) {
      return c.json(baseDoc);
    }
    const v10 = buildV10OpenApiPathsAndSchemas();
    const existingComponents =
      (baseDoc.components as Record<string, Record<string, unknown>> | undefined) ?? {};
    const existingSecurity = Array.isArray(baseDoc.security)
      ? (baseDoc.security as Array<Record<string, unknown>>)
      : [];
    return c.json({
      ...baseDoc,
      components: {
        ...existingComponents,
        securitySchemes: {
          ...(existingComponents.securitySchemes ?? {}),
          ...v10.securitySchemes,
        },
        schemas: {
          ...(existingComponents.schemas ?? {}),
          ...v10.schemas,
        },
      },
      security: [...existingSecurity, { DPoPAuth: [] }],
      paths: {
        ...(baseDoc.paths as Record<string, unknown>),
        ...v10.paths,
      },
    });
  });

  app.get("/v1/me", async (c) => {
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      undefined,
      {
        allowWhenV7Disabled:
          isUltraFlagEnabled(c.env, "W5_PUBLIC_API_SDK_ENABLED") ||
          isUltraFlagEnabled(c.env, "V10_PROTOCOL_MESH_ENABLED"),
        request: c.req.raw,
      },
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);
    return c.json({
      org_id: principal.orgId,
      actor_type: principal.actorType,
      actor_id: principal.actorId,
      display_name: principal.displayName,
      token_id: principal.tokenId,
      token_kind: principal.tokenKind,
      ...(principal.roomId ? { room_id: principal.roomId } : {}),
      roles: principal.roles,
      scopes: principal.scopes,
      ...(principal.dpopBinding
        ? {
            dpop_binding: {
              room_id: principal.dpopBinding.roomId,
              task_id: principal.dpopBinding.taskId,
              lease_globs: principal.dpopBinding.leaseGlobs,
              expires_at: principal.dpopBinding.expiresAt,
            },
          }
        : {}),
    });
  });

  app.get("/v1/rooms", async (c) => {
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      "room.read",
      {
        allowWhenV7Disabled:
          isUltraFlagEnabled(c.env, "W5_PUBLIC_API_SDK_ENABLED") ||
          isUltraFlagEnabled(c.env, "V10_PROTOCOL_MESH_ENABLED"),
        request: c.req.raw,
      },
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);
    const roomsQuota = await requireToolCallQuota(c, principal.orgId);
    if (roomsQuota) return roomsQuota;

    if (principal.actorType === "employee") {
      const boundRoomId = principal.dpopBinding?.roomId ?? principal.roomId ?? null;
      const rows = await c.env.DB.prepare(
        `SELECT r.id, r.name, r.status, r.created_at
         FROM room_memberships m
         JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
         WHERE m.org_id = ? AND m.employee_id = ? AND m.status = 'active' AND r.status = 'active'
           AND (? IS NULL OR r.id = ?)
         ORDER BY r.id ASC
         LIMIT 100`,
      )
        .bind(principal.orgId, principal.actorId, boundRoomId, boundRoomId)
        .all<{ id: string; name: string; status: string; created_at: string }>();
      return c.json({ rooms: rows.results });
    }

    const tokenRoomId = principal.roomId ?? null;
    const scopeFilter = await resolveW7RoomScopeFilter(c.env, principal.orgId, principal.actorId);
    if (scopeFilter.restricted) {
      if (scopeFilter.denyAll) {
        return v1Err(
          c,
          403,
          scopeFilter.role === "billing" ? "BILLING_ROLE_RESTRICTED" : "NO_PERMISSION",
          "W7 role policy forbids room access.",
        );
      }
      const allowedIds = tokenRoomId
        ? [...scopeFilter.allowedRoomIds].filter((id) => id === tokenRoomId)
        : [...scopeFilter.allowedRoomIds];
      if (allowedIds.length === 0) {
        return c.json({ rooms: [] });
      }
      const placeholders = allowedIds.map(() => "?").join(", ");
      const scopedRows = await c.env.DB.prepare(
        `SELECT id, name, status, created_at
         FROM rooms
         WHERE org_id = ? AND status = 'active' AND id IN (${placeholders})
         ORDER BY id ASC
         LIMIT 100`,
      )
        .bind(principal.orgId, ...allowedIds)
        .all<{ id: string; name: string; status: string; created_at: string }>();
      return c.json({ rooms: scopedRows.results });
    }

    const rows = await c.env.DB.prepare(
      `SELECT id, name, status, created_at
       FROM rooms
       WHERE org_id = ? AND status = 'active'
         AND (? IS NULL OR id = ?)
       ORDER BY id ASC
       LIMIT 100`,
    )
      .bind(principal.orgId, tokenRoomId, tokenRoomId)
      .all<{ id: string; name: string; status: string; created_at: string }>();
    return c.json({ rooms: rows.results });
  });

  app.get("/v1/rooms/:roomId/messages", async (c) => {
    const roomId = c.req.param("roomId");
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      "room.read",
      {
        allowWhenV7Disabled:
          isUltraFlagEnabled(c.env, "W5_PUBLIC_API_SDK_ENABLED") ||
          isUltraFlagEnabled(c.env, "V10_PROTOCOL_MESH_ENABLED"),
        request: c.req.raw,
        roomId,
      },
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);

    const requestId = c.get("requestId");
    const msgReadScope = assertTokenRoomScope(principal.roomId, roomId);
    if (!msgReadScope.ok) return v1Err(c, 403, msgReadScope.code, msgReadScope.message);
    if (!isId(roomId, "room")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Room was not found.", request_id: requestId } },
        404,
      );
    }
    if (principal.actorType === "human") {
      const w7Rbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        principal.orgId,
        principal.actorId,
        roomId,
        "room.read",
      );
      if (!w7Rbac.allow) {
        return v1Err(c, 403, w7Rbac.reason, "W7 role policy forbids access to this room.");
      }
    }
    const rawLimit = Number(c.req.query("limit") ?? "50");
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 100 ? rawLimit : 50;
    const rawAfterSeq = c.req.query("after_seq") ?? c.req.query("afterSeq");

    if (rawAfterSeq !== undefined) {
      if (!/^\d+$/.test(rawAfterSeq.trim())) {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "after_seq must be a non-negative integer.",
              request_id: requestId,
            },
          },
          400,
        );
      }
      const afterSeq = Number(rawAfterSeq.trim());
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "after_seq must be a non-negative integer.",
              request_id: requestId,
            },
          },
          400,
        );
      }
      const msgQuota = await requireToolCallQuota(c, principal.orgId);
      if (msgQuota) return msgQuota;
      const minCreatedAt = await historyCutoffIso(c.env, principal.orgId);
      const sinceLog = await c.env.ROOM.getByName(`room:${principal.orgId}:${roomId}`).eventsSince({
        orgId: principal.orgId,
        roomId,
        actorType: principal.actorType,
        actorId: principal.actorId,
        afterSeq,
        ...(minCreatedAt ? { minCreatedAt } : {}),
      });
      if (sinceLog.decision !== "ALLOW") {
        if (sinceLog.reason === "INVALID_SEQUENCE" && afterSeq > sinceLog.seq) {
          return c.json({ room_id: roomId, events: [] });
        }
        return c.json(
          {
            error: {
              code: sinceLog.reason,
              message: "Room history was rejected.",
              request_id: requestId,
            },
          },
          sinceLog.reason === "TENANT_BOUNDARY"
            ? 404
            : sinceLog.reason === "RESYNC_REQUIRED"
              ? 409
              : 403,
        );
      }
      return c.json({ room_id: roomId, events: sinceLog.events.slice(0, limit) });
    }

    const msgQuota = await requireToolCallQuota(c, principal.orgId);
    if (msgQuota) return msgQuota;
    const minCreatedAt = await historyCutoffIso(c.env, principal.orgId);
    const log = await c.env.ROOM.getByName(`room:${principal.orgId}:${roomId}`).history({
      orgId: principal.orgId,
      roomId,
      actorType: principal.actorType,
      actorId: principal.actorId,
      beforeSeq: null,
      limit,
      ...(minCreatedAt ? { minCreatedAt } : {}),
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
    const roomId = c.req.param("roomId");
    const principal = await resolveV1GatewayPrincipal(c, "room.message.send", {
      allowWhenV7Disabled:
        isUltraFlagEnabled(c.env, "W5_PUBLIC_API_SDK_ENABLED") ||
        isUltraFlagEnabled(c.env, "V10_PROTOCOL_MESH_ENABLED"),
      roomId,
    });
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);

    const requestId = c.get("requestId");
    const msgPostScope = assertTokenRoomScope(principal.roomId, roomId);
    if (!msgPostScope.ok) return v1Err(c, 403, msgPostScope.code, msgPostScope.message);
    if (!isId(roomId, "room")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Room was not found.", request_id: requestId } },
        404,
      );
    }
    if (principal.actorType === "human") {
      const w7Rbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        principal.orgId,
        principal.actorId,
        roomId,
        "room.message.send",
      );
      if (!w7Rbac.allow) {
        return v1Err(c, 403, w7Rbac.reason, "W7 role policy forbids access to this room.");
      }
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
    const rawTaskId =
      typeof rec.task_id === "string" && rec.task_id.trim().length > 0 ? rec.task_id.trim() : null;
    if (
      principal.dpopBinding &&
      rec.task_id !== undefined &&
      rec.task_id !== null &&
      rec.task_id !== "" &&
      rawTaskId !== principal.dpopBinding.taskId
    ) {
      return denyResponse(c, "SCOPE_ATTENUATED_DENIED");
    }
    const effectiveTaskId =
      rawTaskId && isId(rawTaskId, "task") ? rawTaskId : (principal.dpopBinding?.taskId ?? null);
    if (principal.roomId && effectiveTaskId) {
      const taskRow = await c.env.DB.prepare(
        `SELECT room_id FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(principal.orgId, effectiveTaskId)
        .first<{ room_id: string | null }>();
      if (!taskRow) {
        return v1Err(c, 404, "NOT_FOUND", "Task was not found.");
      }
      if (taskRow.room_id === null) {
        return v1Err(
          c,
          403,
          "TOKEN_ROOM_SCOPE_MISMATCH",
          "Token is scoped to a specific room and cannot reference org-wide tasks.",
        );
      }
      const linkedTaskScope = assertTokenRoomScope(principal.roomId, taskRow.room_id);
      if (!linkedTaskScope.ok) return v1Err(c, 403, linkedTaskScope.code, linkedTaskScope.message);
    }
    const sendQuota = await requireToolCallQuota(c, principal.orgId);
    if (sendQuota) return sendQuota;
    const idempotencyKey = c.req.header("x-idempotency-key")?.trim() || `v1msg_${randomHex(10)}`;
    if (principal.actorType === "employee") {
      const moderation = await moderateEmployeeMessageIfNeeded(c.env, {
        orgId: principal.orgId,
        roomId,
        employeeId: principal.actorId,
        body: text,
        metadata: {
          source: "rest_v1",
          idempotency_key: idempotencyKey,
          ...(effectiveTaskId ? { task_id: effectiveTaskId } : {}),
          ...(typeof rec.reply_to_seq === "number" ? { reply_to_seq: rec.reply_to_seq } : {}),
        },
      });
      if (moderation.action === "deny") {
        return v1Err(c, moderation.status, moderation.code, moderation.message);
      }
      if (moderation.action === "queued") {
        return c.json(
          {
            room_id: roomId,
            status: moderation.status,
            pending_message_id: moderation.id,
            created_at: moderation.created_at,
          },
          202,
        );
      }
    }
    const posted = await c.env.ROOM.getByName(`room:${principal.orgId}:${roomId}`).postMessage({
      orgId: principal.orgId,
      roomId,
      actorType: principal.actorType,
      actorId: principal.actorId,
      body: text,
      idempotencyKey,
      replyToSeq: typeof rec.reply_to_seq === "number" ? rec.reply_to_seq : null,
      taskId: effectiveTaskId,
    });
    if (posted.decision !== "ALLOW" || !posted.event) {
      return c.json(
        { error: { code: posted.reason, message: "Message was rejected.", request_id: requestId } },
        posted.reason === "TENANT_BOUNDARY" ? 404 : 403,
      );
    }
    if (
      !posted.duplicate &&
      principal.actorType === "employee" &&
      isUltraFlagEnabled(c.env, "W7_METERING_V2_ENABLED")
    ) {
      await recordServerUsageMeters(c.env, principal.orgId, { agent_messages: 1 }).catch(() => {});
    }
    if (!posted.duplicate && isUltraFlagEnabled(c.env, "W5_PUBLIC_API_SDK_ENABLED")) {
      const fanout = dispatchW5PublicApiWebhooks(c.env, principal.orgId, "room.message", {
        event_id: posted.event.event_id,
        room_id: roomId,
        seq: posted.event.seq,
        actor_type: principal.actorType,
        actor_id: principal.actorId,
        text,
      }).catch(() => 0);
      try {
        c.executionCtx.waitUntil(fanout);
      } catch {
        await fanout;
      }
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
    const roomId = c.req.param("roomId");
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      "room.read",
      { request: c.req.raw, roomId },
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);

    const requestId = c.get("requestId");
    const memReadScope = assertTokenRoomScope(principal.roomId, roomId);
    if (!memReadScope.ok) return v1Err(c, 403, memReadScope.code, memReadScope.message);
    if (!isId(roomId, "room")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Room was not found.", request_id: requestId } },
        404,
      );
    }
    if (principal.actorType === "human") {
      const w7Rbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        principal.orgId,
        principal.actorId,
        roomId,
        "room.read",
      );
      if (!w7Rbac.allow) {
        return v1Err(c, 403, w7Rbac.reason, "W7 role policy forbids access to this room.");
      }
    }
    const memoryQuota = await requireToolCallQuota(c, principal.orgId);
    if (memoryQuota) return memoryQuota;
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

  app.get("/v1/rooms/:roomId/catchup", async (c) => {
    const r = await openRoomRoute(c, "room.read");
    if (!r.ok) return r.response;
    const rawSince = c.req.query("since_seq");
    if (rawSince !== undefined && !/^\d+$/.test(rawSince.trim())) {
      return v1Err(c, 400, "INVALID_INPUT", "since_seq must be a non-negative integer.");
    }
    const sinceSeq = rawSince !== undefined ? Number(rawSince.trim()) : 0;
    if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) {
      return v1Err(c, 400, "INVALID_INPUT", "since_seq must be a non-negative integer.");
    }
    const rawLimit = Number(c.req.query("limit") ?? "24");
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 50 ? rawLimit : 24;
    const quota = await requireToolCallQuota(c, r.base.orgId);
    if (quota) return quota;

    const minCreatedAt = await historyCutoffIso(c.env, r.base.orgId);
    const [snap, log, mem, tasksRes, gatesRes] = await Promise.all([
      r.stub.snapshot(r.base),
      sinceSeq > 0
        ? r.stub.eventsSince({
            ...r.base,
            afterSeq: sinceSeq,
            ...(minCreatedAt ? { minCreatedAt } : {}),
          })
        : r.stub.history({
            ...r.base,
            beforeSeq: null,
            limit: 100,
            ...(minCreatedAt ? { minCreatedAt } : {}),
          }),
      r.stub.memory(r.base),
      c.env.DB.prepare(
        `SELECT id, title, state, assignee_id, updated_at
         FROM tasks
         WHERE org_id = ? AND room_id = ? AND state NOT IN ('COMPLETE', 'CANCELLED')
         ORDER BY updated_at DESC
         LIMIT 12`,
      )
        .bind(r.base.orgId, r.base.roomId)
        .all<{
          id: string;
          title: string;
          state: string;
          assignee_id: string | null;
          updated_at: string;
        }>()
        .catch(() => ({
          results: [] as Array<{
            id: string;
            title: string;
            state: string;
            assignee_id: string | null;
            updated_at: string;
          }>,
        })),
      c.env.DB.prepare(
        `SELECT id, decision_gate_id, employee_id, decision_prompt, decision_options_json, created_at
         FROM v14_agent_turn_runs
         WHERE org_id = ? AND room_id = ? AND status = 'waiting_decision'
         ORDER BY created_at DESC
         LIMIT 5`,
      )
        .bind(r.base.orgId, r.base.roomId)
        .all<{
          id: string;
          decision_gate_id: string | null;
          employee_id: string;
          decision_prompt: string | null;
          decision_options_json: string | null;
          created_at: string;
        }>()
        .catch(() => ({
          results: [] as Array<{
            id: string;
            decision_gate_id: string | null;
            employee_id: string;
            decision_prompt: string | null;
            decision_options_json: string | null;
            created_at: string;
          }>,
        })),
    ]);

    if (snap.decision !== "ALLOW") {
      return v1Err(
        c,
        snap.reason === "TENANT_BOUNDARY" ? 404 : 403,
        snap.reason,
        "Room access denied.",
      );
    }

    let degradedResync = false;
    let rawEvents: Array<{ seq: number; type: string; data: Record<string, unknown> }> | null =
      log.decision === "ALLOW"
        ? log.events
        : log.reason === "INVALID_SEQUENCE" && sinceSeq > log.seq
          ? []
          : null;
    if (rawEvents === null && log.reason === "RESYNC_REQUIRED") {
      // Degraded catch-up fallback when scheduled agent sleeps past history retention (L3).
      const fallback = await r.stub.history({
        ...r.base,
        beforeSeq: null,
        limit: 100,
        ...(minCreatedAt ? { minCreatedAt } : {}),
      });
      if (fallback.decision === "ALLOW") {
        rawEvents = fallback.events;
        degradedResync = true;
      }
    }
    if (rawEvents === null) {
      return v1Err(
        c,
        log.reason === "TENANT_BOUNDARY" ? 404 : 403,
        log.reason,
        "Room catchup unavailable.",
      );
    }

    const enc = new TextEncoder();
    const truncateUtf8 = (input: string, maxBytes: number): string => {
      if (maxBytes <= 0) return "";
      if (enc.encode(input).byteLength <= maxBytes) return input;
      let bytes = 0;
      let endIdx = 0;
      for (let i = 0; i < input.length;) {
        const cp = input.codePointAt(i)!;
        const step = cp > 0xffff ? 2 : 1;
        const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
        if (bytes + charBytes > maxBytes) break;
        bytes += charBytes;
        endIdx = i + step;
        i += step;
      }
      return input.slice(0, endIdx);
    };
    const safeText = (raw: string, maxBytes: number): string =>
      truncateUtf8(redactSecrets(raw), maxBytes);

    const allMsgEvents = rawEvents.filter(
      (e) => e.type === "message.created" && typeof e.data.body === "string",
    );
    const msgEvents = allMsgEvents.slice(-limit);
    const latestSeq = Math.max(snap.headSeq, ...rawEvents.map((e) => e.seq), sinceSeq);

    const isMentioningActor = (data: Record<string, unknown>): boolean => {
      if (typeof data.mentions_json !== "string" || !data.mentions_json) return false;
      try {
        const parsed = JSON.parse(data.mentions_json) as unknown;
        if (!Array.isArray(parsed)) return false;
        return (
          parsed.includes(r.base.actorId) || parsed.includes("@all") || parsed.includes("@here")
        );
      } catch {
        return false;
      }
    };

    // Compute unread mentions across ALL rawEvents BEFORE .slice(-limit) so older mentions are never dropped (H10).
    const unreadMentions = allMsgEvents
      .filter(
        (e) =>
          e.seq > sinceSeq &&
          String(e.data.actor_id ?? "") !== r.base.actorId &&
          isMentioningActor(e.data),
      )
      .slice(-24)
      .map((e) => ({
        seq: e.seq,
        actor_type: String(e.data.actor_type ?? "unknown"),
        actor_id: String(e.data.actor_id ?? ""),
        body: safeText(String(e.data.body ?? ""), 320),
        at: String(e.data.at ?? ""),
      }));

    const recentMessages = msgEvents.map((e) => ({
      seq: e.seq,
      actor_type: String(e.data.actor_type ?? "unknown"),
      actor_id: String(e.data.actor_id ?? ""),
      body: safeText(String(e.data.body ?? ""), 320),
      at: String(e.data.at ?? ""),
    }));

    const notes = mem.decision === "ALLOW" && Array.isArray(mem.notes) ? mem.notes : [];
    const summaryNote = notes.find((n) => n.kind === "summary");
    const recentDecisions = notes
      .filter((n) => n.kind === "decision")
      .slice(0, 6)
      .map((n) => ({
        id: n.id,
        body: safeText(n.body, 280),
        created_at: n.created_at,
      }));

    const openTasks = (tasksRes.results ?? []).map((t) => ({
      id: t.id,
      title: safeText(t.title, 120),
      state: t.state,
      assignee_id: t.assignee_id,
      updated_at: t.updated_at,
    }));

    const pendingDecisionGates = (gatesRes.results ?? []).map((g) => {
      let options: string[] = [];
      if (g.decision_options_json) {
        try {
          const parsed = JSON.parse(g.decision_options_json) as unknown;
          if (Array.isArray(parsed)) {
            options = parsed
              .filter((o): o is string => typeof o === "string")
              .slice(0, 6)
              .map((o) => safeText(o, 80));
          }
        } catch {
          options = [];
        }
      }
      return {
        turn_id: g.id,
        decision_gate_id: g.decision_gate_id,
        employee_id: g.employee_id,
        prompt: safeText(g.decision_prompt ?? "", 280),
        options,
        created_at: g.created_at,
      };
    });

    const MAX_CATCHUP_BYTES = 15_500;
    const digest = {
      room_id: r.base.roomId,
      since_seq: sinceSeq,
      latest_seq: latestSeq,
      next_cursor: latestSeq,
      truncated: degradedResync || allMsgEvents.length > msgEvents.length,
      room_summary: summaryNote ? safeText(summaryNote.body, 1200) : null,
      unread_mentions: unreadMentions,
      recent_messages: recentMessages,
      open_tasks: openTasks,
      recent_decisions: recentDecisions,
      pending_decision_gates: pendingDecisionGates,
      generated_at: new Date().toISOString(),
    };

    const payloadBytes = () => enc.encode(JSON.stringify(digest)).byteLength;

    // Enforce strict < 16 KB UTF-8 ceiling across every field (H10).
    while (payloadBytes() > MAX_CATCHUP_BYTES && digest.recent_messages.length > 0) {
      digest.recent_messages.shift();
      digest.truncated = true;
    }
    while (payloadBytes() > MAX_CATCHUP_BYTES && digest.unread_mentions.length > 1) {
      digest.unread_mentions.shift();
      digest.truncated = true;
    }
    while (payloadBytes() > MAX_CATCHUP_BYTES && digest.open_tasks.length > 0) {
      digest.open_tasks.pop();
      digest.truncated = true;
    }
    while (payloadBytes() > MAX_CATCHUP_BYTES && digest.recent_decisions.length > 0) {
      digest.recent_decisions.pop();
      digest.truncated = true;
    }
    if (payloadBytes() > MAX_CATCHUP_BYTES && digest.room_summary) {
      digest.room_summary = truncateUtf8(digest.room_summary, 400);
      digest.truncated = true;
    }
    if (payloadBytes() > MAX_CATCHUP_BYTES && digest.room_summary) {
      digest.room_summary = null;
      digest.truncated = true;
    }
    while (payloadBytes() > MAX_CATCHUP_BYTES && digest.pending_decision_gates.length > 0) {
      digest.pending_decision_gates.pop();
      digest.truncated = true;
    }
    while (payloadBytes() > MAX_CATCHUP_BYTES && digest.unread_mentions.length > 0) {
      digest.unread_mentions.shift();
      digest.truncated = true;
    }

    return c.json(digest);
  });

  app.get("/v1/rooms/:roomId/events", async (c) => {
    const r = await openRoomRoute(c, "room.read");
    if (!r.ok) return r.response;
    const snap = await r.stub.snapshot(r.base);
    if (snap.decision !== "ALLOW") {
      const st = snap.reason === "TENANT_BOUNDARY" ? 404 : 403;
      return v1Err(c, st, snap.reason, "Room access denied.");
    }
    const ready = {
      room_id: r.base.roomId,
      head_seq: snap.headSeq,
      presence: snap.presence.map(mapPresenceJson),
    };
    return createRoomSseResponse({
      poll: (s, t, waiterId) =>
        r.stub.waitEvents({ ...r.base, sinceSeq: s, timeoutMs: t, maxEvents: 50, waiterId }),
      onCancelWaiter: (waiterId) => r.stub.cancelWaiter({ ...r.base, waiterId }),
      sinceSeq: parseSseCursor(c.req.header("last-event-id"), c.req.query("since_seq")),
      maxDurationMs: clampSseDurationMs(c.req.query("max_duration_ms")),
      signal: c.req.raw.signal,
      readyPayload: ready,
      formatEvent: (ev) => ({ eventName: ev.type, data: ev }),
    });
  });

  app.get("/v1/rooms/:roomId/deliveries", async (c) => {
    const r = await openRoomRoute(c, "room.read");
    if (!r.ok) return r.response;
    const rq = c.req.query("seq");
    const rl = Number(c.req.query("limit") ?? "100");
    const seq = rq && /^\d+$/.test(rq) ? Number(rq) : null;
    const limit = Number.isInteger(rl) && rl >= 1 && rl <= 200 ? rl : 100;
    const res = await r.stub.listDeliveries({ ...r.base, seq, limit });
    if (res.decision !== "ALLOW") {
      const st = res.reason === "TENANT_BOUNDARY" ? 404 : 403;
      return v1Err(c, st, res.reason, "Deliveries unavailable.");
    }
    const mapRec = (d: (typeof res.deliveries)[number]) => ({
      seq: d.seq,
      event_id: d.eventId,
      employee_id: d.employeeId,
      status: d.status,
      detail: d.detail,
      sla_deadline_at: d.slaDeadlineAt,
      sla_breached_at: d.slaBreachedAt,
      reassigned_to: d.reassignedTo,
      updated_at: d.updatedAt,
    });
    const sla = { seen_sla_seconds: res.sla.seenSlaSeconds, auto_reassign: res.sla.autoReassign };
    return c.json({ room_id: r.base.roomId, sla, deliveries: res.deliveries.map(mapRec) });
  });

  app.post("/v1/rooms/:roomId/deliveries/:seq/ack", async (c) => {
    const r = await openRoomRoute(c, "room.read");
    if (!r.ok) return r.response;
    const seq = Number(c.req.param("seq"));
    const body = await readJsonObj(c);
    const st = body?.status;
    const valid = st === "seen" || st === "working" || st === "done" || st === "failed";
    if (!Number.isInteger(seq) || seq < 1 || !valid)
      return v1Err(c, 400, "INVALID_INPUT", "Valid seq and status are required.");
    const detail = typeof body?.detail === "string" ? body.detail : null;
    const ack = await r.stub.ackDelivery({ ...r.base, seq, status: st, detail });
    if (ack.decision !== "ALLOW") {
      const errSt =
        ack.reason === "INVALID_TRANSITION"
          ? 409
          : ack.reason === "NOT_FOUND" || ack.reason === "TENANT_BOUNDARY"
            ? 404
            : 403;
      return v1Err(c, errSt, ack.reason, "Delivery ack rejected.");
    }
    return c.json({
      ok: true,
      room_id: r.base.roomId,
      seq,
      employee_id: r.base.actorId,
      status: ack.status,
      updated_at: ack.updatedAt,
    });
  });

  app.post("/v1/rooms/:roomId/heartbeat", async (c) => {
    const r = await openRoomRoute(c, "room.read");
    if (!r.ok) return r.response;
    const body = await readJsonObj(c);
    const rs = body?.state;
    const dm = body?.delivery_mode;
    const modes = new Set(["push", "stream", "bridge", "hosted_runner", "manual"]);
    const mode = typeof dm === "string" && modes.has(dm) ? (dm as "stream") : undefined;
    const state = rs === "idle" || rs === "offline" || rs === "overloaded" ? rs : "online";
    const aw = typeof body?.active_work_count === "number" ? body.active_work_count : undefined;
    const hb = await r.stub.heartbeat({
      ...r.base,
      state,
      ...(aw !== undefined ? { activeWorkCount: aw } : {}),
      ...(mode ? { deliveryMode: mode } : {}),
    });
    if (hb.decision !== "ALLOW") {
      const st = hb.reason === "TENANT_BOUNDARY" ? 404 : 403;
      return v1Err(c, st, hb.reason, "Heartbeat rejected.");
    }
    return c.json({
      ok: true,
      room_id: r.base.roomId,
      employee_id: r.base.actorId,
      state: hb.state,
      active_work_count: hb.activeWorkCount,
      delivery_mode: hb.deliveryMode,
      last_heartbeat_at: hb.lastHeartbeatAt,
    });
  });

  app.get("/v1/rooms/:roomId/presence", async (c) => {
    const r = await openRoomRoute(c, "room.read");
    if (!r.ok) return r.response;
    const snap = await r.stub.snapshot(r.base);
    if (snap.decision !== "ALLOW") {
      const st = snap.reason === "TENANT_BOUNDARY" ? 404 : 403;
      return v1Err(c, st, snap.reason, "Presence unavailable.");
    }
    return c.json({ room_id: r.base.roomId, presence: snap.presence.map(mapPresenceJson) });
  });

  app.put("/v1/rooms/:roomId/sla", async (c) => {
    const r = await openRoomRoute(c, "room.read");
    if (!r.ok) return r.response;
    if (r.base.actorType === "human") {
      const w7Rbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        r.base.orgId,
        r.base.actorId,
        r.base.roomId,
        "room.admin",
      );
      if (!w7Rbac.allow) {
        return v1Err(c, 403, w7Rbac.reason, "W7 role policy forbids configuring room SLA.");
      }
    }
    const body = await readJsonObj(c);
    if (!body) return v1Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    const seen = typeof body.seen_sla_seconds === "number" ? body.seen_sla_seconds : undefined;
    const auto = typeof body.auto_reassign === "boolean" ? body.auto_reassign : undefined;
    const res = await r.stub.configureSla({
      ...r.base,
      ...(seen !== undefined ? { seenSlaSeconds: seen } : {}),
      ...(auto !== undefined ? { autoReassign: auto } : {}),
    });
    if (res.decision !== "ALLOW") {
      const st = res.reason === "TENANT_BOUNDARY" ? 404 : 403;
      return v1Err(c, st, res.reason, "SLA update rejected.");
    }
    return c.json({
      room_id: r.base.roomId,
      seen_sla_seconds: res.seenSlaSeconds,
      auto_reassign: res.autoReassign,
    });
  });

  app.get("/v1/tasks", async (c) => {
    const roomId = c.req.query("room_id");
    const principal = await resolveGatewayPrincipal(
      c.env,
      c.req.header("authorization"),
      undefined,
      "task.read",
      { request: c.req.raw, roomId: roomId && isId(roomId, "room") ? roomId : undefined },
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);

    const state = c.req.query("state");
    const requestId = c.get("requestId");
    if (roomId && !isId(roomId, "room")) {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid room_id.", request_id: requestId } },
        400,
      );
    }
    const taskListScope = assertTokenRoomScope(principal.roomId, roomId ?? null);
    if (!taskListScope.ok) return v1Err(c, 403, taskListScope.code, taskListScope.message);
    const effectiveRoomId = roomId ?? principal.roomId ?? null;
    const taskListQuota = await requireToolCallQuota(c, principal.orgId);
    if (taskListQuota) return taskListQuota;
    const historyCutoff = (await historyCutoffIso(c.env, principal.orgId)) ?? null;
    if (principal.dpopBinding) {
      const rows = await c.env.DB.prepare(
        `SELECT id, room_id, title, objective, state, assignee_id, updated_at
         FROM tasks
         WHERE org_id = ? AND room_id = ? AND id = ?
           AND (? IS NULL OR state = ?)
           AND (? IS NULL OR created_at >= ?)
         ORDER BY updated_at DESC
         LIMIT 50`,
      )
        .bind(
          principal.orgId,
          principal.dpopBinding.roomId,
          principal.dpopBinding.taskId,
          state ? state.toUpperCase() : null,
          state ? state.toUpperCase() : null,
          historyCutoff,
          historyCutoff,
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
    }
    if (principal.actorType === "human") {
      const scopeFilter = await resolveW7RoomScopeFilter(c.env, principal.orgId, principal.actorId);
      if (scopeFilter.restricted) {
        if (scopeFilter.denyAll) {
          return v1Err(
            c,
            403,
            scopeFilter.role === "billing" ? "BILLING_ROLE_RESTRICTED" : "NO_PERMISSION",
            "W7 role policy forbids task access.",
          );
        }
        const allowedIds = [...scopeFilter.allowedRoomIds];
        if (
          allowedIds.length === 0 ||
          (effectiveRoomId && !scopeFilter.allowedRoomIds.has(effectiveRoomId))
        ) {
          return c.json({ tasks: [] });
        }
        const effectiveIds = effectiveRoomId ? [effectiveRoomId] : allowedIds;
        const placeholders = effectiveIds.map(() => "?").join(", ");
        const scopedRows = await c.env.DB.prepare(
          `SELECT id, room_id, title, objective, state, assignee_id, updated_at
           FROM tasks
           WHERE org_id = ?
             AND room_id IN (${placeholders})
             AND (? IS NULL OR state = ?)
             AND (? IS NULL OR created_at >= ?)
           ORDER BY updated_at DESC
           LIMIT 50`,
        )
          .bind(
            principal.orgId,
            ...effectiveIds,
            state ? state.toUpperCase() : null,
            state ? state.toUpperCase() : null,
            historyCutoff,
            historyCutoff,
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
        return c.json({ tasks: scopedRows.results });
      }
    }
    const rows = await c.env.DB.prepare(
      `SELECT id, room_id, title, objective, state, assignee_id, updated_at
       FROM tasks
       WHERE org_id = ?
         AND (? IS NULL OR room_id = ?)
         AND (? IS NULL OR state = ?)
         AND (? IS NULL OR created_at >= ?)
       ORDER BY updated_at DESC
       LIMIT 50`,
    )
      .bind(
        principal.orgId,
        effectiveRoomId,
        effectiveRoomId,
        state ? state.toUpperCase() : null,
        state ? state.toUpperCase() : null,
        historyCutoff,
        historyCutoff,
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
    const principal = await resolveV1GatewayPrincipal(c, "task.create");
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
    if (
      rec.depends_on !== undefined &&
      (!Array.isArray(rec.depends_on) || dependsOn.length !== rec.depends_on.length)
    ) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Dependencies are not valid.",
            request_id: requestId,
          },
        },
        400,
      );
    }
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
    if (principal.dpopBinding && principal.dpopBinding.roomId !== roomId) {
      return denyResponse(c, "SCOPE_ATTENUATED_DENIED");
    }
    const taskCreateScope = assertTokenRoomScope(principal.roomId, roomId);
    if (!taskCreateScope.ok) return v1Err(c, 403, taskCreateScope.code, taskCreateScope.message);
    if (principal.actorType === "human") {
      const w7Rbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        principal.orgId,
        principal.actorId,
        roomId,
        "task.create",
      );
      if (!w7Rbac.allow) {
        return v1Err(c, 403, w7Rbac.reason, "W7 role policy forbids creating tasks in this room.");
      }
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
              request_id: requestId,
            },
          },
          w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
        );
      }
    }
    const taskCreateQuota = await requireToolCallQuota(c, principal.orgId);
    if (taskCreateQuota) return taskCreateQuota;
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
      { request: c.req.raw, taskId },
    );
    if (principal.decision !== "ALLOW") return denyResponse(c, principal.reason);
    if (principal.roomId) {
      const taskRow = await c.env.DB.prepare(
        `SELECT room_id FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
      )
        .bind(principal.orgId, taskId)
        .first<{ room_id: string | null }>();
      if (!taskRow) {
        return v1Err(c, 404, "NOT_FOUND", "Task was not found.");
      }
      if (taskRow.room_id === null) {
        return v1Err(
          c,
          403,
          "TOKEN_ROOM_SCOPE_MISMATCH",
          "Token is scoped to a specific room and cannot access org-wide tasks.",
        );
      }
      const taskCmdScope = assertTokenRoomScope(principal.roomId, taskRow.room_id);
      if (!taskCmdScope.ok) return v1Err(c, 403, taskCmdScope.code, taskCmdScope.message);
    }
    if (principal.actorType === "human") {
      const w7Rbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        principal.orgId,
        principal.actorId,
        null,
        requiredScope,
      );
      if (!w7Rbac.allow) {
        return v1Err(c, 403, w7Rbac.reason, "W7 role policy forbids task command execution.");
      }
    }

    // In-flight task transitions (ack/start/submit/complete/cancel/fail) are never blocked by plan limits.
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

  registerV10ProtocolMeshRoutes(app);
}
