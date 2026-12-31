import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isId } from "@ai-company/domain";
import { z } from "zod";
import { mapRoomDeny, mapTaskDeny } from "./errors";
import { describeToolAccess, v14McpToolEnabled } from "./permissions";
import { toolErr, toolOk } from "./results";
import { sessionArgSchema } from "./schemas";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";

/**
 * V14 D3 piece 3: lets a room member record a task review that the TaskDO review gate counts.
 * Registered only while KUMIRO_V14_TASK_REVIEW=1. Without it the gate blocks approve/complete
 * with no way to satisfy it. The TaskDO still refuses self-review and terminal tasks.
 */
export function registerTaskReviewTool(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
): void {
  if (!v14McpToolEnabled(env, "task_review")) return;
  server.registerTool(
    "task_review",
    {
      description: describeToolAccess(
        "task_review",
        "Record your review verdict on a room task (approve or request_changes). Completion needs the configured number of approvals from reviewers other than the assignee; the latest verdict per reviewer counts.",
      ),
      inputSchema: {
        ...sessionArgSchema,
        task_id: z.string().min(1),
        verdict: z.enum(["approve", "request_changes"]),
      },
    },
    async (args) => {
      if (!isAuthenticatedEmployee(employee)) {
        return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
      }
      if (!isId(args.task_id, "task")) {
        return toolErr("VALIDATION", "task_id is not valid.");
      }
      const scopeCheck = await verifyEmployeeScope(env, employee, "artifact.review");
      if (!scopeCheck.ok) {
        return toolErr(scopeCheck.code, scopeCheck.message);
      }
      const task = await env.DB.prepare(`SELECT room_id FROM tasks WHERE org_id = ? AND id = ?`)
        .bind(employee.orgId, args.task_id)
        .first<{ room_id: string | null }>();
      if (!task) {
        return toolErr("NOT_FOUND", "Task was not found.");
      }
      if (!task.room_id) {
        return toolErr("FORBIDDEN", "Only room tasks can be reviewed over MCP.");
      }
      const authz = await env.ORGANIZATION.getByName(`org:${employee.orgId}`).authorize({
        orgId: employee.orgId,
        actorType: "employee",
        actorId: employee.employeeId,
        action: "artifact.review",
        resourceType: "room",
        resourceId: task.room_id,
        creatorId: null,
      });
      if (authz.decision !== "ALLOW") {
        return toolErr("FORBIDDEN", "Not authorized to review tasks in this room.");
      }
      // Active room membership, same check as task_list.
      const member = await env.ROOM.getByName(`room:${employee.orgId}:${task.room_id}`).history({
        orgId: employee.orgId,
        roomId: task.room_id,
        actorType: "employee",
        actorId: employee.employeeId,
        beforeSeq: null,
        limit: 1,
      });
      if (member.decision !== "ALLOW") {
        const mapped = mapRoomDeny(member.reason);
        return toolErr(mapped.code, mapped.message);
      }
      const recorded = await env.TASK.getByName(`tasks:${employee.orgId}`).recordTaskReview({
        orgId: employee.orgId,
        taskId: args.task_id,
        reviewerId: employee.employeeId,
        verdict: args.verdict,
      });
      if (!recorded.ok) {
        const mapped = mapTaskDeny(recorded.reason);
        return toolErr(mapped.code, mapped.message, undefined, { reason: recorded.reason });
      }
      return toolOk({
        task_id: args.task_id,
        room_id: task.room_id,
        verdict: args.verdict,
        approvals: recorded.approvals,
      });
    },
  );
}
