import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isId } from "@ai-company/domain";
import { mapRoomDeny } from "./errors";
import { boundRoomContextPayload, formatEventForMcp, isRelevantEvent } from "./events";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { IDEMPOTENCY_RE, sessionArgSchema } from "./schemas";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";

export function registerRoomContextTools(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
): void {
  server.registerTool(
    "room_note",
    {
      description: describeToolAccess(
        "room_note",
        "Record or supersede room memory; never include secrets.",
      ),
      inputSchema: {
        ...sessionArgSchema,
        room_id: z.string(),
        kind: z.enum(["summary", "decision", "fact"]),
        body: z.string().min(1),
        supersedes: z.string().optional(),
        idempotency_key: z.string().regex(IDEMPOTENCY_RE),
      },
    },
    async (args) => {
      if (!isAuthenticatedEmployee(employee))
        return toolErr("NOT_AUTHENTICATED", "A session is required.");
      if (!isId(args.room_id, "room")) return toolErr("VALIDATION", "Invalid room.");
      const scope = await verifyEmployeeScope(env, employee, "room.message.send");
      if (!scope.ok) return toolErr(scope.code, scope.message);
      const result = await env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`).note({
        orgId: employee.orgId,
        roomId: args.room_id,
        actorType: "employee",
        actorId: employee.employeeId,
        body: args.body,
        kind: args.kind,
        ...(args.supersedes ? { supersedes: args.supersedes } : {}),
        idempotencyKey: args.idempotency_key,
      });
      if (result.decision !== "ALLOW")
        return toolErr(
          result.reason === "SECRET_DETECTED"
            ? "SECRET_DETECTED"
            : result.reason === "INVALID_SUPERSESSION"
              ? "VALIDATION"
              : mapRoomDeny(result.reason).code,
          "Room note rejected: " + result.reason,
        );
      return toolOk({ id: result.id });
    },
  );
  if (ALL_MCP_TOOLS.has("room_context")) {
    server.registerTool(
      "room_context",
      {
        description: describeToolAccess(
          "room_context",
          "Return a deterministic, bounded (<= 16 KiB) summary of room state, members, caller's open tasks, leases, recent relevant events, and active artifacts.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        // RoomDO.history enforces OrganizationDO room.read + active room membership
        const log = await env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`).history({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          beforeSeq: null,
          limit: 50,
        });
        if (log.decision !== "ALLOW") {
          const mapped = mapRoomDeny(log.reason);
          return toolErr(mapped.code, mapped.message);
        }

        const roomRow = await env.DB.prepare(
          `SELECT id, name, status FROM rooms WHERE org_id = ? AND id = ?`,
        )
          .bind(employee.orgId, args.room_id)
          .first<{ id: string; name: string; status: string }>();
        if (!roomRow) {
          return toolErr("FORBIDDEN", "Access to this room is forbidden.");
        }

        const memberRows = (
          await env.DB.prepare(
            `SELECT e.id AS employee_id, e.display_name,
                    COALESCE((SELECT r.code FROM employee_roles er
                              JOIN roles r ON r.org_id = er.org_id AND r.id = er.role_id
                              WHERE er.org_id = e.org_id AND er.employee_id = e.id
                              ORDER BY er.assigned_at LIMIT 1), 'employee') AS role
             FROM room_memberships m
             JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id
             WHERE m.org_id = ? AND m.room_id = ? AND m.status = 'active'
             ORDER BY m.joined_at, e.id
             LIMIT 30`,
          )
            .bind(employee.orgId, args.room_id)
            .all<{ employee_id: string; display_name: string; role: string }>()
        ).results;

        const myTasksRows = (
          await env.DB.prepare(
            `SELECT id, title, state, assignee_id, handoff_count, updated_at
             FROM tasks
             WHERE org_id = ? AND room_id = ? AND assignee_id = ?
               AND state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED')
             ORDER BY updated_at DESC
             LIMIT 20`,
          )
            .bind(employee.orgId, args.room_id, employee.employeeId)
            .all<{
              id: string;
              title: string;
              state: string;
              assignee_id: string | null;
              handoff_count: number;
              updated_at: string;
            }>()
        ).results;

        const assignedTaskIds = new Set(myTasksRows.map((t) => t.id));
        const recentEvents = log.events
          .filter((ev) => isRelevantEvent(ev, employee.employeeId, assignedTaskIds))
          .slice(-20)
          .map(formatEventForMcp);

        const activeArtifacts: Array<Record<string, unknown>> = [];
        if (myTasksRows.length > 0) {
          const placeholders = myTasksRows.map(() => "?").join(", ");
          const artifactRows = (
            await env.DB.prepare(
              `SELECT a.id AS artifact_id, a.task_id, a.canonical_version AS version,
                      v.filename, v.media_type, v.size
               FROM artifacts a
               JOIN artifact_versions v
                 ON v.org_id = a.org_id AND v.artifact_id = a.id AND v.version = a.canonical_version
               WHERE a.org_id = ? AND a.room_id = ? AND a.task_id IN (${placeholders})
               ORDER BY a.updated_at DESC
               LIMIT 15`,
            )
              .bind(employee.orgId, args.room_id, ...myTasksRows.map((t) => t.id))
              .all<{
                artifact_id: string;
                task_id: string | null;
                version: number;
                filename: string | null;
                media_type: string;
                size: number;
              }>()
          ).results;
          for (const art of artifactRows) {
            activeArtifacts.push({
              artifact_id: art.artifact_id,
              task_id: art.task_id,
              version: art.version,
              filename: art.filename,
              media_type: art.media_type,
              size: art.size,
            });
          }
        }

        const myLeasesRes = await env.TASK.getByName(`tasks:${employee.orgId}`).listLeases({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          roomId: args.room_id,
          onlyMine: true,
        });
        const myLeases =
          myLeasesRes.decision === "ALLOW"
            ? myLeasesRes.leases.map((lease) => ({
                lease_id: lease.leaseId,
                task_id: lease.taskId,
                repo: lease.repo,
                paths: lease.paths,
                expires_at: lease.expiresAt,
              }))
            : [];

        const memory = await env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`).memory({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
        });
        if (memory.decision !== "ALLOW") return toolErr("FORBIDDEN", "Room memory unavailable.");
        const bounded = boundRoomContextPayload({
          summary: memory.notes.find((n) => n.kind === "summary") ?? null,
          memory: memory.notes.filter((n) => n.kind !== "summary"),
          recent_messages: memory.messages,
          room: { id: roomRow.id, name: roomRow.name, status: roomRow.status },
          members: memberRows.map((m) => ({
            employee_id: m.employee_id,
            display_name: m.display_name,
            role: m.role,
          })),
          my_tasks: myTasksRows.map((t) => ({
            task_id: t.id,
            title: t.title,
            state: t.state,
            assignee_id: t.assignee_id,
            handoff_count: t.handoff_count,
            updated_at: t.updated_at,
          })),
          my_leases: myLeases,
          recent_events: recentEvents,
          active_artifacts: activeArtifacts,
        });

        return toolOk(bounded);
      },
    );
  }
}
