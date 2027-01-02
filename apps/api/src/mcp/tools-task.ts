import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  artifactExpectations,
  canonicalMediaType,
  isArtifactFilename,
  isId,
  workKinds,
  type TaskCommandName,
  type WorkKind,
} from "@ai-company/domain";
import { z } from "zod";
import { mapArtifactDeny, mapRoomDeny, mapTaskDeny } from "./errors";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import {
  AGENT_TASK_TRANSITIONS,
  HEX_64_RE,
  IDEMPOTENCY_RE,
  MCP_ALLOWED_MEDIA_TYPES,
  SKILL_RE,
  sessionArgSchema,
} from "./schemas";
import {
  isAuthenticatedEmployee,
  taskTransitionScope,
  uploadScope,
  verifyEmployeeScope,
  type AuthenticatedEmployee,
} from "./scope";

const MAX_MCP_ARTIFACT_BYTES = 25 * 1_048_576;

// MCP maps NOT_MEMBER to FORBIDDEN. With KUMIRO_V14_TASK_MEMBERSHIP=1, also return
// TaskDO's reason (as task_plan does). Flag off keeps the payload unchanged.
function membershipDetail(env: Env, reason: string): { reason: string } | undefined {
  const flags = env as unknown as { KUMIRO_V14_TASK_MEMBERSHIP?: string };
  return flags.KUMIRO_V14_TASK_MEMBERSHIP === "1" && reason === "NOT_MEMBER"
    ? { reason }
    : undefined;
}

export function registerTaskTools(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
  requestUrl: string,
): void {
  server.registerTool(
    "task_plan",
    {
      description: describeToolAccess(
        "task_plan",
        "Create a room-scoped dependency plan atomically, with up to 50 nodes and depth 10.",
      ),
      inputSchema: {
        ...sessionArgSchema,
        room_id: z.string(),
        idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        tasks: z.array(
          z.object({
            key: z.string(),
            title: z.string(),
            objective: z.string(),
            depends_on: z.array(z.string()),
            suggested_paths: z.array(z.string()).default([]),
            work_kind: z.enum(workKinds).optional(),
          }),
        ),
      },
    },
    async (args) => {
      if (!isAuthenticatedEmployee(employee))
        return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
      const scope = await verifyEmployeeScope(env, employee, "task.create");
      if (!scope.ok) return toolErr(scope.code, scope.message);
      const result = await env.TASK.getByName(`tasks:${employee.orgId}`).plan({
        orgId: employee.orgId,
        employeeId: employee.employeeId,
        roomId: args.room_id,
        idempotencyKey: args.idempotency_key,
        tasks: args.tasks,
      });
      if (result.reason !== "ALLOWED") {
        const code =
          result.reason === "DAG_CYCLE" || result.reason === "DAG_INVALID"
            ? result.reason
            : mapTaskDeny(result.reason).code;
        return toolErr(code, "Task plan was rejected.", undefined, {
          reason: result.reason,
          keys: result.keys ?? [],
        });
      }
      return toolOk({ tasks: result.tasks });
    },
  );

  if (ALL_MCP_TOOLS.has("task_create")) {
    server.registerTool(
      "task_create",
      {
        description: describeToolAccess("task_create", "Create a new task in a room via TaskDO."),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          title: z.string().trim().min(1).max(120),
          objective: z.string().trim().min(1).max(2000),
          assignee_id: z.string().min(1).optional(),
          depends_on: z.array(z.string().min(1)).max(8).optional(),
          paths: z.array(z.string().min(1).max(200)).max(20).optional(),
          skills_required: z.array(z.string().regex(SKILL_RE)).max(12).optional(),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        if (args.assignee_id !== undefined && !isId(args.assignee_id, "emp")) {
          return toolErr("VALIDATION", "assignee_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.create");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const taskStub = env.TASK.getByName(`tasks:${employee.orgId}`);
        const created = await taskStub.execute({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          command: "create",
          taskId: null,
          assigneeId: null,
          title: args.title,
          objective: args.objective,
          roomId: args.room_id,
          dependsOn: args.depends_on ?? [],
        });
        if (created.decision !== "ALLOW" || !created.taskId) {
          const mapped = mapTaskDeny(created.reason);
          return toolErr(
            mapped.code,
            mapped.message,
            undefined,
            membershipDetail(env, created.reason),
          );
        }
        let finalState = created.state;
        let assigneeId: string | null = null;
        if (args.assignee_id && !created.duplicate) {
          const assigned = await taskStub.execute({
            orgId: employee.orgId,
            actorType: "employee",
            actorId: employee.employeeId,
            idempotencyKey: `${args.idempotency_key.slice(0, 74)}_asg`,
            command: "assign",
            taskId: created.taskId,
            assigneeId: args.assignee_id,
            title: null,
            objective: null,
            roomId: null,
            dependsOn: [],
          });
          if (assigned.decision === "ALLOW") {
            finalState = assigned.state;
            assigneeId = args.assignee_id;
          }
        }
        if (
          !created.duplicate &&
          (args.paths?.length || args.skills_required?.length || !assigneeId)
        ) {
          try {
            await env.ROOM.getByName(`room:${employee.orgId}:${args.room_id}`).emitSystemEvent({
              orgId: employee.orgId,
              roomId: args.room_id,
              type: "task.created",
              data: {
                task_id: created.taskId,
                actor_id: employee.employeeId,
                actor_type: "employee",
                state: finalState,
                assignee_id: assigneeId,
                depends_on_json: JSON.stringify(args.depends_on ?? []),
                dependencies_completed: (args.depends_on ?? []).length === 0,
                paths_json: JSON.stringify(args.paths ?? []),
                skills_json: JSON.stringify(args.skills_required ?? []),
                skills_required_json: JSON.stringify(args.skills_required ?? []),
              },
            });
          } catch {
            // Best-effort metadata event.
          }
        }
        return toolOk({
          task_id: created.taskId,
          room_id: args.room_id,
          state: finalState,
          assignee_id: assigneeId,
          handoff_count: created.handoffCount,
          ...(args.paths ? { paths: args.paths } : {}),
          ...(args.skills_required ? { skills_required: args.skills_required } : {}),
          duplicate: created.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("task_list")) {
    server.registerTool(
      "task_list",
      {
        description: describeToolAccess(
          "task_list",
          "List tasks in a room, optionally filtered by state or assignee ('me' allowed).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          ready: z.boolean().optional(),
          state: z.string().min(1).max(40).optional(),
          assignee: z.string().min(1).max(80).optional(),
          limit: z.number().int().min(1).max(50).optional().default(20),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        // Authorize task.read via OrganizationDO and active room membership via RoomDO
        const authz = await env.ORGANIZATION.getByName(`org:${employee.orgId}`).authorize({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          action: "task.read",
          resourceType: "room",
          resourceId: args.room_id,
          creatorId: null,
        });
        if (authz.decision !== "ALLOW") {
          return toolErr("FORBIDDEN", "Not authorized to read tasks in this room.");
        }
        const memberCheck = await env.ROOM.getByName(
          `room:${employee.orgId}:${args.room_id}`,
        ).history({
          orgId: employee.orgId,
          roomId: args.room_id,
          actorType: "employee",
          actorId: employee.employeeId,
          beforeSeq: null,
          limit: 1,
        });
        if (memberCheck.decision !== "ALLOW") {
          const mapped = mapRoomDeny(memberCheck.reason);
          return toolErr(mapped.code, mapped.message);
        }

        const assigneeId =
          args.assignee === undefined
            ? null
            : args.assignee === "me"
              ? employee.employeeId
              : args.assignee;
        if (assigneeId !== null && !isId(assigneeId, "emp")) {
          return toolErr("VALIDATION", "assignee must be 'me' or a valid employee_id.");
        }

        const conditions = ["org_id = ?", "room_id = ?"];
        const bindings: Array<string | number> = [employee.orgId, args.room_id];
        if (employee.dpopBinding) {
          if (args.room_id !== employee.dpopBinding.roomId) {
            return toolErr(
              "FORBIDDEN",
              "DPoP ephemeral task token is strictly scoped to its bound room.",
            );
          }
          conditions.push("id = ?");
          bindings.push(employee.dpopBinding.taskId);
        }
        const blocking =
          "SELECT p.id FROM task_dependencies d JOIN tasks p ON p.org_id=d.org_id AND p.id=d.depends_on WHERE d.org_id=tasks.org_id AND d.task_id=tasks.id AND p.room_id=tasks.room_id AND p.state!='COMPLETED' AND NOT EXISTS (SELECT 1 FROM task_dependency_waivers w WHERE w.org_id=d.org_id AND w.task_id=d.task_id AND w.parent_id=p.id)";
        if (args.ready)
          conditions.push(
            `state IN ('CREATED','QUEUED') AND assignee_id IS NULL AND NOT EXISTS (${blocking})`,
          );
        if (args.state) {
          conditions.push("state = ?");
          bindings.push(args.state.toUpperCase());
        }
        if (assigneeId) {
          conditions.push("assignee_id = ?");
          bindings.push(assigneeId);
        }
        bindings.push(args.limit);

        const rows = (
          await env.DB.prepare(
            `SELECT (SELECT json_group_array(id) FROM (${blocking})) AS blocked_by_json,
                    (SELECT n.work_kind FROM task_plan_nodes n WHERE (n.org_id,n.room_id,n.task_id)=(tasks.org_id,tasks.room_id,tasks.id)) AS work_kind,
                    (SELECT json_object('artifact_id',h.artifact_id,'version',h.artifact_version,'sha256',h.sha256,'kind',h.kind,'approval',CASE WHEN h.approved_by IS NULL THEN 'pending' ELSE 'approved' END) FROM typed_task_handoffs h WHERE (h.org_id,h.room_id,h.task_id)=(tasks.org_id,tasks.room_id,tasks.id) ORDER BY h.task_version DESC LIMIT 1) AS handoff,
                    (SELECT n.plan_id FROM task_plan_nodes n WHERE n.org_id=tasks.org_id AND n.room_id=tasks.room_id AND n.task_id=tasks.id) AS plan_id,
                    (SELECT n.suggested_paths_json FROM task_plan_nodes n WHERE n.org_id=tasks.org_id AND n.room_id=tasks.room_id AND n.task_id=tasks.id) AS plan_paths, id, title, objective, state, assignee_id, handoff_count, human_review_required,
                    pause_reason, created_at, updated_at
             FROM tasks
             WHERE ${conditions.join(" AND ")}
             ORDER BY updated_at DESC, id DESC
             LIMIT ?`,
          )
            .bind(...bindings)
            .all<{
              blocked_by_json: string;
              plan_id: string | null;
              work_kind: WorkKind | null;
              handoff: string | null;
              plan_paths: string | null;
              id: string;
              title: string;
              objective: string;
              state: string;
              assignee_id: string | null;
              handoff_count: number;
              human_review_required: number;
              pause_reason: string | null;
              created_at: string;
              updated_at: string;
            }>()
        ).results;

        const canReadHandoffs =
          rows.some((r) => !!r.handoff) &&
          employee.permissions.has("artifact.read") &&
          (await verifyEmployeeScope(env, employee, "artifact.read")).ok;
        return toolOk({
          tasks: rows.map((row) => ({
            task_id: row.id,
            ...(row.plan_id
              ? {
                  work_kind: row.work_kind ?? "coding",
                  artifact_expectation: artifactExpectations[row.work_kind ?? "coding"],
                  typed_handoff_required: row.work_kind !== null,
                  artifact_handoff:
                    row.handoff && canReadHandoffs ? (JSON.parse(row.handoff) as unknown) : null,
                  plan_id: row.plan_id,
                  paths: JSON.parse(row.plan_paths ?? "[]") as string[],
                }
              : {}),
            blocked_by: JSON.parse(row.blocked_by_json) as string[],
            title: row.title,
            objective: row.objective,
            state: row.state,
            assignee_id: row.assignee_id,
            handoff_count: row.handoff_count,
            human_review_required: row.human_review_required === 1,
            pause_reason: row.pause_reason,
            created_at: row.created_at,
            updated_at: row.updated_at,
          })),
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("task_claim")) {
    server.registerTool(
      "task_claim",
      {
        description: describeToolAccess(
          "task_claim",
          "Claim an unassigned CREATED task whose dependencies are all COMPLETED via TaskDO.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.accept");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const claimed = await env.TASK.getByName(`tasks:${employee.orgId}`).claim({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          taskId: args.task_id,
          idempotencyKey: args.idempotency_key,
        });
        if (claimed.decision !== "ALLOW") {
          if (claimed.reason === "AGENT_COOLDOWN")
            return toolErr("AGENT_COOLDOWN", "Employee is temporarily on cooldown.", undefined, {
              reason: "AGENT_COOLDOWN",
            });
          if (claimed.reason === "DEPENDENCY_PENDING")
            return toolErr("DEPENDENCY_PENDING", "Complete upstream tasks first.", undefined, {
              reason: claimed.reason,
              blocked_by: claimed.blockedBy ?? [],
            });
          const mapped = mapTaskDeny(claimed.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          task_id: claimed.taskId,
          state: claimed.state,
          assignee_id: employee.employeeId,
          handoff_count: claimed.handoffCount,
          duplicate: claimed.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("task_update")) {
    server.registerTool(
      "task_update",
      {
        description: describeToolAccess(
          "task_update",
          "Apply an existing TaskDO state machine transition (workflow.approve remains human-only).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          transition: z.enum(AGENT_TASK_TRANSITIONS),
          note: z.string().max(500).optional(),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        const transition: TaskCommandName = args.transition;
        const requiredScope = await taskTransitionScope(env, employee, args.task_id, transition);
        const scopeCheck = await verifyEmployeeScope(env, employee, requiredScope);
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const updated = await env.TASK.getByName(`tasks:${employee.orgId}`).execute({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          command: transition,
          taskId: args.task_id,
          assigneeId: null,
          title: null,
          objective: null,
          roomId: null,
          dependsOn: [],
        });
        if (updated.decision !== "ALLOW") {
          const mapped = mapTaskDeny(updated.reason);
          return toolErr(
            mapped.code,
            mapped.message,
            undefined,
            membershipDetail(env, updated.reason),
          );
        }
        if (!updated.duplicate && args.note?.trim()) {
          const target = await env.DB.prepare(
            `SELECT room_id FROM tasks WHERE org_id = ? AND id = ?`,
          )
            .bind(employee.orgId, args.task_id)
            .first<{ room_id: string | null }>();
          if (target?.room_id) {
            try {
              await env.ROOM.getByName(`room:${employee.orgId}:${target.room_id}`).emitSystemEvent({
                orgId: employee.orgId,
                roomId: target.room_id,
                type: "task.note",
                data: {
                  task_id: args.task_id,
                  transition,
                  note: args.note.trim(),
                  actor_id: employee.employeeId,
                },
              });
            } catch {
              // Best-effort note event.
            }
          }
        }
        return toolOk({
          task_id: updated.taskId,
          state: updated.state,
          handoff_count: updated.handoffCount,
          human_review_required: updated.humanReviewRequired,
          pause_reason: updated.pauseReason,
          duplicate: updated.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("task_handoff")) {
    server.registerTool(
      "task_handoff",
      {
        description: describeToolAccess(
          "task_handoff",
          "Hand off a task to another employee via TaskDO (enforcing the 8-handoff cap).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          to_employee_id: z.string().min(1),
          reason: z.string().trim().min(1).max(500),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task") || !isId(args.to_employee_id, "emp")) {
          return toolErr("VALIDATION", "task_id and to_employee_id must be valid IDs.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.assign");
        if (!scopeCheck.ok) {
          const acceptCheck = await verifyEmployeeScope(env, employee, "task.accept");
          if (!acceptCheck.ok) {
            return toolErr(scopeCheck.code, scopeCheck.message);
          }
        }
        const handed = await env.TASK.getByName(`tasks:${employee.orgId}`).execute({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          command: "assign",
          isHandoff: true,
          taskId: args.task_id,
          assigneeId: args.to_employee_id,
          title: null,
          objective: null,
          roomId: null,
          dependsOn: [],
        });
        if (handed.reason === "LOOP_GUARD") {
          return toolErr(
            "HANDOFF_CAP",
            "Task exceeded maximum handoff limit of 8 and was paused for human review.",
          );
        }
        if (handed.decision !== "ALLOW") {
          const mapped = mapTaskDeny(handed.reason);
          return toolErr(
            mapped.code,
            mapped.message,
            undefined,
            membershipDetail(env, handed.reason),
          );
        }
        if (!handed.duplicate && args.reason.trim()) {
          const target = await env.DB.prepare(
            `SELECT room_id FROM tasks WHERE org_id = ? AND id = ?`,
          )
            .bind(employee.orgId, args.task_id)
            .first<{ room_id: string | null }>();
          if (target?.room_id) {
            try {
              await env.ROOM.getByName(`room:${employee.orgId}:${target.room_id}`).emitSystemEvent({
                orgId: employee.orgId,
                roomId: target.room_id,
                type: "task.handoff_note",
                data: {
                  task_id: args.task_id,
                  to_employee_id: args.to_employee_id,
                  reason: args.reason.trim(),
                  actor_id: employee.employeeId,
                },
              });
            } catch {
              // Best-effort handoff reason event.
            }
          }
        }
        return toolOk({
          task_id: handed.taskId,
          state: handed.state,
          assignee_id: args.to_employee_id,
          handoff_count: handed.handoffCount,
          duplicate: handed.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("artifact_upload")) {
    server.registerTool(
      "artifact_upload",
      {
        description: describeToolAccess(
          "artifact_upload",
          "Reserve a short-lived direct-upload URL for an artifact (<= 25 MiB). Bytes never pass through MCP.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          artifact_id: z.string().min(1).optional(),
          filename: z.string().trim().min(1).max(80),
          media_type: z.string().trim().min(1).max(120),
          size: z.number().int().min(1).max(MAX_MCP_ARTIFACT_BYTES),
          sha256: z.string().regex(HEX_64_RE),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        if (args.artifact_id !== undefined && !isId(args.artifact_id, "art")) {
          return toolErr("VALIDATION", "artifact_id is not valid.");
        }
        if (!isArtifactFilename(args.filename)) {
          return toolErr("VALIDATION", "filename is not valid.");
        }
        const normalizedMedia = canonicalMediaType(args.media_type);
        if (!normalizedMedia || !MCP_ALLOWED_MEDIA_TYPES.has(normalizedMedia)) {
          return toolErr("VALIDATION", "media_type is not in the allowed list.");
        }
        const requiredScope = uploadScope(args.artifact_id);
        const scopeCheck = await verifyEmployeeScope(env, employee, requiredScope);
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const taskRow = await env.DB.prepare(
          `SELECT room_id FROM tasks WHERE org_id = ? AND id = ?`,
        )
          .bind(employee.orgId, args.task_id)
          .first<{ room_id: string | null }>();
        if (!taskRow || !taskRow.room_id) {
          return toolErr("NOT_FOUND", "Task was not found or has no room.");
        }
        const reserved = await env.ARTIFACT.getByName(`artifacts:${employee.orgId}`).reserveUpload({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          roomId: args.artifact_id ? null : taskRow.room_id,
          artifactId: args.artifact_id ?? null,
          taskId: args.task_id,
          mediaType: normalizedMedia,
          filename: args.filename,
          checksum: args.sha256,
          size: args.size,
        });
        if (reserved.decision !== "ALLOW" || !reserved.artifactId) {
          const mapped = mapArtifactDeny(reserved.reason);
          return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
        }
        const uploadUrl = reserved.uploadToken
          ? new URL(
              `/orgs/${encodeURIComponent(employee.orgId)}/artifacts/uploads/${reserved.uploadToken}`,
              requestUrl,
            ).toString()
          : null;
        return toolOk({
          artifact_id: reserved.artifactId,
          version: reserved.version,
          sha256: reserved.sha256,
          upload_url: uploadUrl,
          commit_url: uploadUrl ? `${uploadUrl}/commit` : null,
          expires_at: reserved.expiresAt ? new Date(reserved.expiresAt).toISOString() : null,
          duplicate: reserved.duplicate,
        });
      },
    );
  }
}
