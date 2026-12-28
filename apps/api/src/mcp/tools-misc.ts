import { isId } from "@ai-company/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkFeature } from "../entitlements";
import { controls } from "../platform-control";
import { isUltraFlagEnabled } from "../ultra-flags";
import { createGlassBoxElicitation, emitGlassBoxAgentActivity } from "../v9-glassbox-route";
import { normalizeMemoryTag, searchRoomMemoryWithFilters } from "../w2-memory-search";
import type { McpErrorCode } from "./errors";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { sessionArgSchema } from "./schemas";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";

export function registerRepoMemoryGlassBoxTools(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
): void {
  if (ALL_MCP_TOOLS.has("repo_list")) {
    server.registerTool(
      "repo_list",
      {
        description: describeToolAccess(
          "repo_list",
          "List GitHub repositories linked to the current organization.",
        ),
        inputSchema: { ...sessionArgSchema },
      },
      async () => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const rows = await env.DB.prepare(
          `SELECT r.repo_full_name, r.default_branch
           FROM org_repos r
           JOIN github_installations i
             ON i.org_id = r.org_id AND i.installation_id = r.installation_id
           WHERE r.org_id = ? AND i.revoked_at IS NULL
           ORDER BY r.repo_full_name ASC LIMIT 100`,
        )
          .bind(employee.orgId)
          .all<{ repo_full_name: string; default_branch: string }>();
        return toolOk({ repositories: rows.results });
      },
    );
  }

  if (isUltraFlagEnabled(env, "W2_MEMORY_SEARCH_ENABLED")) {
    server.registerTool(
      "room_memory_search",
      {
        description: describeToolAccess(
          "room_memory_search",
          "Search active room memory notes by text query, tag, and kind.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          q: z.string().max(120).optional(),
          tag: z.string().max(32).optional(),
          kind: z.enum(["summary", "decision", "fact"]).optional(),
          limit: z.number().int().min(1).max(100).optional().default(50),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        if (args.q !== undefined && args.q.includes("\0")) {
          return toolErr("VALIDATION", "q must not contain null bytes.");
        }
        let normalizedTag: string | undefined;
        if (args.tag !== undefined && args.tag.trim().length > 0) {
          const parsedTag = normalizeMemoryTag(args.tag);
          if (!parsedTag) {
            return toolErr("VALIDATION", "tag must match ^[a-z0-9_-]{1,32}$.");
          }
          normalizedTag = parsedTag;
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const member = await env.DB.prepare(
          `SELECT 1 AS ok
           FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id
           WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ?
             AND m.status = 'active' AND r.status = 'active'`,
        )
          .bind(employee.orgId, args.room_id, employee.employeeId)
          .first<{ ok: number }>();
        if (!member?.ok) {
          return toolErr("FORBIDDEN", "Access to this room is forbidden.");
        }
        if (!(await controls(env.DB, employee.orgId, env)).memory) {
          return toolErr("FORBIDDEN", "Room memory is unavailable.");
        }
        if (await checkFeature(env, employee.orgId, "room_memory")) {
          return toolErr("FORBIDDEN", "Room memory is not included in the workspace plan.");
        }
        const notes = await searchRoomMemoryWithFilters(env.DB, {
          orgId: employee.orgId,
          roomId: args.room_id,
          q: args.q,
          tag: normalizedTag,
          kind: args.kind,
          limit: args.limit,
        });
        return toolOk({ room_id: args.room_id, notes, count: notes.length });
      },
    );
  }

  if (isUltraFlagEnabled(env, "V9_GLASSBOX_STREAM_ENABLED")) {
    const mapGlassBoxErrorCode = (code: string, status: number): McpErrorCode => {
      if (code === "ROOM_PAUSED") return "ROOM_PAUSED";
      if (code === "AGENT_MUTED") return "AGENT_MUTED";
      if (code === "AGENT_READ_ONLY") return "AGENT_READ_ONLY";
      if (code === "RATE_LIMITED" || code === "ELICITATION_LIMIT_EXCEEDED" || status === 429) {
        return "RATE_LIMITED";
      }
      if (code === "NOT_FOUND" || status === 404) return "NOT_FOUND";
      if (status === 400) return "VALIDATION";
      return "FORBIDDEN";
    };

    server.registerTool(
      "room_emit_activity",
      {
        description: describeToolAccess(
          "room_emit_activity",
          "Stream an ephemeral Glass-Box agent thought or tool_call trace frame to live room WebSocket observers with zero database writes.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          activity_id: z.string().min(1).max(128).optional(),
          kind: z.enum(["thought", "tool_call"]),
          summary: z.string().min(1).max(4096),
          tool_name: z.string().min(1).max(128).optional(),
          status: z.enum(["running", "completed", "failed"]).optional().default("running"),
          duration_ms: z.number().int().min(0).max(3_600_000).optional(),
          task_id: z.string().optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const emitted = await emitGlassBoxAgentActivity(
          env,
          {
            orgId: employee.orgId,
            roomId: args.room_id,
            employeeId: employee.employeeId,
          },
          {
            ...(args.activity_id !== undefined ? { activity_id: args.activity_id } : {}),
            kind: args.kind,
            summary: args.summary,
            ...(args.tool_name !== undefined ? { tool_name: args.tool_name } : {}),
            status: args.status,
            ...(args.duration_ms !== undefined ? { duration_ms: args.duration_ms } : {}),
            ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
          },
        );
        if (!emitted.ok) {
          return toolErr(mapGlassBoxErrorCode(emitted.code, emitted.status), emitted.message);
        }
        return toolOk(emitted.result);
      },
    );

    server.registerTool(
      "room_request_input",
      {
        description: describeToolAccess(
          "room_request_input",
          "Request structured human input in the room with 1 to 5 interactive 1-tap choice chips. Call room_wait afterwards to receive the agent.elicitation.responded event.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          question: z.string().min(1).max(1000),
          options: z
            .array(
              z.object({
                id: z.string().min(1).max(32),
                label: z.string().min(1).max(120),
                description: z.string().max(300).optional(),
              }),
            )
            .min(1)
            .max(5),
          allow_free_text: z.boolean().optional().default(true),
          task_id: z.string().optional(),
          ttl_seconds: z.number().int().min(60).max(86_400).optional().default(3600),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const created = await createGlassBoxElicitation(
          env,
          {
            orgId: employee.orgId,
            roomId: args.room_id,
            employeeId: employee.employeeId,
          },
          {
            question: args.question,
            options: args.options,
            allow_free_text: args.allow_free_text,
            ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
            ttl_seconds: args.ttl_seconds,
          },
        );
        if (!created.ok) {
          return toolErr(mapGlassBoxErrorCode(created.code, created.status), created.message);
        }
        return toolOk({
          elicitation_id: created.elicitation.id,
          status: created.elicitation.status,
          request_seq: created.elicitation.request_seq,
          expires_at: created.elicitation.expires_at,
          elicitation: created.elicitation,
        });
      },
    );
  }
}
