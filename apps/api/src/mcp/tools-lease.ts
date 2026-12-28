import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  DEFAULT_LEASE_TTL_S,
  MAX_LEASE_PATHS,
  MAX_LEASE_TTL_S,
  MIN_LEASE_TTL_S,
  isId,
  isLeaseGlob,
  isRepoSlug,
  normalizeRepoSlug,
} from "@ai-company/domain";
import { mapTaskDeny } from "./errors";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { IDEMPOTENCY_RE, sessionArgSchema } from "./schemas";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";

export function registerLeaseTools(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
): void {
  if (ALL_MCP_TOOLS.has("lease_acquire")) {
    server.registerTool(
      "lease_acquire",
      {
        description: describeToolAccess(
          "lease_acquire",
          "Acquire a path lease on a repository via TaskDO (conservative glob overlap; default TTL 600s).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          repo: z.string().trim().min(3).max(120),
          paths: z.array(z.string().min(1).max(200)).min(1).max(MAX_LEASE_PATHS),
          ttl_s: z
            .number()
            .int()
            .min(MIN_LEASE_TTL_S)
            .max(MAX_LEASE_TTL_S)
            .optional()
            .default(DEFAULT_LEASE_TTL_S),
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
        const repo = normalizeRepoSlug(args.repo);
        if (!isRepoSlug(repo)) {
          return toolErr("VALIDATION", "repo must be in owner/name format.");
        }
        if (!args.paths.every((p) => isLeaseGlob(p))) {
          return toolErr("VALIDATION", "One or more lease path globs are not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.accept");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const res = await env.TASK.getByName(`tasks:${employee.orgId}`).acquireLease({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          taskId: args.task_id,
          repo,
          paths: args.paths,
          ttlS: args.ttl_s,
          idempotencyKey: args.idempotency_key,
        });
        if (res.decision !== "ALLOW" || !res.lease) {
          const mapped = mapTaskDeny(res.reason);
          return toolErr(
            mapped.code,
            mapped.message,
            undefined,
            res.reason === "LEASE_CONFLICT" ? { holders: res.holders ?? [] } : undefined,
          );
        }
        return toolOk({
          lease_id: res.lease.leaseId,
          task_id: res.lease.taskId,
          room_id: res.lease.roomId,
          employee_id: res.lease.employeeId,
          repo: res.lease.repo,
          paths: res.lease.paths,
          status: res.lease.status,
          acquired_at: res.lease.acquiredAt,
          expires_at: res.lease.expiresAt,
          duplicate: res.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("lease_renew")) {
    server.registerTool(
      "lease_renew",
      {
        description: describeToolAccess(
          "lease_renew",
          "Renew an active lease held by the caller (maximum 4 hours total from acquisition).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          lease_id: z.string().min(1),
          ttl_s: z
            .number()
            .int()
            .min(MIN_LEASE_TTL_S)
            .max(MAX_LEASE_TTL_S)
            .optional()
            .default(DEFAULT_LEASE_TTL_S),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.lease_id, "lse")) {
          return toolErr("VALIDATION", "lease_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.accept");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (employee.dpopBinding) {
          const leaseRow = await env.DB.prepare(
            `SELECT room_id, task_id FROM leases WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, args.lease_id)
            .first<{ room_id: string | null; task_id: string }>();
          if (
            !leaseRow ||
            leaseRow.task_id !== employee.dpopBinding.taskId ||
            (leaseRow.room_id !== null && leaseRow.room_id !== employee.dpopBinding.roomId)
          ) {
            return toolErr(
              "FORBIDDEN",
              "DPoP ephemeral task token is strictly scoped to leases on its bound room and task.",
            );
          }
        }
        const res = await env.TASK.getByName(`tasks:${employee.orgId}`).renewLease({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          leaseId: args.lease_id,
          ttlS: args.ttl_s,
          idempotencyKey: args.idempotency_key,
        });
        if (res.decision !== "ALLOW" || !res.lease) {
          const mapped = mapTaskDeny(res.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          lease_id: res.lease.leaseId,
          task_id: res.lease.taskId,
          repo: res.lease.repo,
          paths: res.lease.paths,
          status: res.lease.status,
          acquired_at: res.lease.acquiredAt,
          expires_at: res.lease.expiresAt,
          duplicate: res.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("lease_release")) {
    server.registerTool(
      "lease_release",
      {
        description: describeToolAccess(
          "lease_release",
          "Release an active lease held by the caller.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          lease_id: z.string().min(1),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.lease_id, "lse")) {
          return toolErr("VALIDATION", "lease_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.accept");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (employee.dpopBinding) {
          const leaseRow = await env.DB.prepare(
            `SELECT room_id, task_id FROM leases WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, args.lease_id)
            .first<{ room_id: string | null; task_id: string }>();
          if (
            !leaseRow ||
            leaseRow.task_id !== employee.dpopBinding.taskId ||
            (leaseRow.room_id !== null && leaseRow.room_id !== employee.dpopBinding.roomId)
          ) {
            return toolErr(
              "FORBIDDEN",
              "DPoP ephemeral task token is strictly scoped to leases on its bound room and task.",
            );
          }
        }
        const res = await env.TASK.getByName(`tasks:${employee.orgId}`).releaseLease({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          leaseId: args.lease_id,
          idempotencyKey: args.idempotency_key,
        });
        if (res.decision !== "ALLOW" || !res.lease) {
          const mapped = mapTaskDeny(res.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          lease_id: res.lease.leaseId,
          status: res.lease.status,
          released_at: res.lease.releasedAt,
          duplicate: res.duplicate,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("lease_list")) {
    server.registerTool(
      "lease_list",
      {
        description: describeToolAccess(
          "lease_list",
          "List active leases filtered by room_id and/or repo.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1).optional(),
          repo: z.string().trim().min(3).max(120).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (args.room_id !== undefined && !isId(args.room_id, "room")) {
          return toolErr("VALIDATION", "room_id is not valid.");
        }
        const repo = args.repo !== undefined ? normalizeRepoSlug(args.repo) : null;
        if (repo !== null && !isRepoSlug(repo)) {
          return toolErr("VALIDATION", "repo must be in owner/name format.");
        }
        const scope = employee.permissions.has("room.read") ? "room.read" : "task.read";
        const scopeCheck = await verifyEmployeeScope(env, employee, scope);
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (
          employee.dpopBinding &&
          args.room_id !== undefined &&
          args.room_id !== employee.dpopBinding.roomId
        ) {
          return toolErr(
            "FORBIDDEN",
            "DPoP ephemeral task token is strictly scoped to its bound room.",
          );
        }
        const pinnedRoomId = employee.dpopBinding?.roomId ?? employee.roomId ?? null;
        const res = await env.TASK.getByName(`tasks:${employee.orgId}`).listLeases({
          orgId: employee.orgId,
          employeeId: employee.employeeId,
          roomId: pinnedRoomId ?? args.room_id ?? null,
          repo,
        });
        if (res.decision !== "ALLOW") {
          const mapped = mapTaskDeny(res.reason);
          return toolErr(mapped.code, mapped.message);
        }
        const filteredLeases = employee.dpopBinding
          ? res.leases.filter(
              (lease) =>
                lease.taskId === employee.dpopBinding!.taskId &&
                (lease.roomId === null || lease.roomId === employee.dpopBinding!.roomId),
            )
          : employee.roomId
            ? res.leases.filter((lease) => lease.roomId === employee.roomId)
            : res.leases;
        return toolOk({
          leases: filteredLeases.map((lease) => ({
            lease_id: lease.leaseId,
            room_id: lease.roomId,
            task_id: lease.taskId,
            employee_id: lease.employeeId,
            repo: lease.repo,
            paths: lease.paths,
            status: lease.status,
            acquired_at: lease.acquiredAt,
            expires_at: lease.expiresAt,
          })),
        });
      },
    );
  }
}
