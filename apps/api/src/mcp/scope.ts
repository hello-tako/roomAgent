import { isId } from "@ai-company/domain";
import type { DpopTaskTokenBinding } from "../v10-protocol-mesh";
import type { McpErrorCode } from "./errors";
import { MCP_TOOL_PERMISSION_REQUIREMENTS } from "./permissions";

export interface AuthenticatedEmployee {
  orgId: string;
  employeeId: string;
  displayName: string;
  token: string;
  sessionId: string;
  roles: string[];
  permissions: Set<string>;
  authKind?: "agent_session" | "gateway_token";
  roomId?: string | null;
  dpopBinding?: DpopTaskTokenBinding;
}

export function isAuthenticatedEmployee(value: unknown): value is AuthenticatedEmployee {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<AuthenticatedEmployee>;
  return (
    typeof candidate.orgId === "string" &&
    typeof candidate.employeeId === "string" &&
    typeof candidate.displayName === "string" &&
    typeof candidate.token === "string" &&
    typeof candidate.sessionId === "string" &&
    Array.isArray(candidate.roles) &&
    candidate.permissions instanceof Set
  );
}

export function permittedToolsFor(employee: AuthenticatedEmployee | null): Set<string> {
  const allowed = new Set<string>();
  for (const [toolName, requirement] of Object.entries(MCP_TOOL_PERMISSION_REQUIREMENTS)) {
    if (!employee) {
      if (toolName === "room_join" || toolName === "room_whoami") {
        allowed.add(toolName);
      }
      continue;
    }
    if (toolName === "room_join") {
      continue;
    }
    const permissionMatch =
      requirement.kind === "none" ||
      (requirement.kind === "all" &&
        requirement.permissions.every((p) => employee.permissions.has(p))) ||
      (requirement.kind === "any" &&
        requirement.permissions.some((p) => employee.permissions.has(p)));
    if (permissionMatch) {
      allowed.add(toolName);
    }
  }
  return allowed;
}

export async function taskTransitionScope(
  env: Env,
  employee: AuthenticatedEmployee,
  taskId: string,
  transition: string,
) {
  switch (transition) {
    case "deliver":
    case "complete":
      return "task.assign";
    case "request_revision":
      return "artifact.review";
    case "cancel":
      return "task.cancel";
    case "fail": {
      const task = await env.DB.prepare(`SELECT assignee_id FROM tasks WHERE org_id = ? AND id = ?`)
        .bind(employee.orgId, taskId)
        .first<{ assignee_id: string | null }>();
      return task?.assignee_id === employee.employeeId ? "task.accept" : "task.cancel";
    }
    default:
      return "task.accept";
  }
}

export function uploadScope(artifactId: unknown) {
  return artifactId ? "artifact.modify" : "artifact.create";
}

// The two action-dependent tools need a narrower check than their discovery rule.
export async function gatewayActionAllowed(
  env: Env,
  employee: AuthenticatedEmployee,
  name: string,
  args: unknown,
) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return true;
  const fields = args as Record<string, unknown>;
  if (name === "artifact_upload") return employee.permissions.has(uploadScope(fields.artifact_id));
  if (
    name === "task_update" &&
    typeof fields.transition === "string" &&
    typeof fields.task_id === "string" &&
    isId(fields.task_id, "task")
  ) {
    return employee.permissions.has(
      await taskTransitionScope(env, employee, fields.task_id, fields.transition),
    );
  }
  return true;
}

export async function verifyEmployeeScope(
  env: Env,
  employee: AuthenticatedEmployee,
  scope: string,
): Promise<{ ok: true } | { ok: false; code: McpErrorCode; message: string }> {
  if (employee.authKind === "gateway_token") {
    return employee.permissions.has(scope)
      ? { ok: true }
      : { ok: false, code: "FORBIDDEN", message: `Token lacks ${scope} scope.` };
  }
  const verified = await env.AGENT.getByName(
    `agent:${employee.orgId}:${employee.employeeId}`,
  ).verify({
    orgId: employee.orgId,
    employeeId: employee.employeeId,
    token: employee.token,
    scope,
  });
  if (verified.decision !== "ALLOW") {
    return verified.reason === "NO_SCOPE"
      ? { ok: false, code: "FORBIDDEN", message: `Session lacks ${scope} scope.` }
      : { ok: false, code: "NOT_AUTHENTICATED", message: "Session is not valid." };
  }
  return { ok: true };
}
