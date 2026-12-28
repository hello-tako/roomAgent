import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isUltraFlagEnabled } from "../ultra-flags";
import {
  v10EvalRun,
  v10FinopsRouteModel,
  v10GetElicitation,
  v10PolicySimulate,
  v10RemoteMcpInvoke,
  v10RemoteMcpList,
  v10ReplayCreate,
  v10ReplayFork,
  v10TaskTokenExchange,
  v10TraceEmitSpans,
  v10WorktreeExec,
  v10WorktreeLogs,
  type V10ActorContext,
  type V10OperationResult,
} from "../v10-protocol-mesh";
import type { McpErrorCode } from "./errors";
import { describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { sessionArgSchema } from "./schemas";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";

export function registerV10ProtocolMeshTools(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
): void {
  if (isUltraFlagEnabled(env, "V10_PROTOCOL_MESH_ENABLED")) {
    const toV10Actor = (emp: AuthenticatedEmployee): V10ActorContext => ({
      orgId: emp.orgId,
      actorType: "employee",
      actorId: emp.employeeId,
      displayName: emp.displayName,
      tokenId: emp.authKind === "gateway_token" ? emp.sessionId : undefined,
      permissions: emp.permissions,
      roomId: emp.dpopBinding?.roomId ?? emp.roomId,
      dpopBinding: emp.dpopBinding,
    });

    const mapV10Result = <T extends Record<string, unknown>>(res: V10OperationResult<T>) => {
      if (res.ok) return toolOk(res.data);
      const code: McpErrorCode =
        res.status === 404
          ? "NOT_FOUND"
          : res.status === 400
            ? "VALIDATION"
            : res.status === 401
              ? "NOT_AUTHENTICATED"
              : res.status === 402
                ? "PLAN_LIMIT_REACHED"
                : res.status === 429
                  ? "RATE_LIMITED"
                  : res.code === "WORKTREE_LEASE_CONFLICT"
                    ? "LEASE_CONFLICT"
                    : res.status === 409
                      ? "TASK_STATE"
                      : "FORBIDDEN";
      return toolErr(code, res.message, undefined, {
        v10_code: res.code,
        ...(res.extra ?? {}),
      });
    };

    server.registerTool(
      "kumiro_identity",
      {
        description:
          "Read the opaque organization and employee IDs of your own authenticated session.",
        inputSchema: { ...sessionArgSchema },
      },
      async () => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        return toolOk({ org_id: employee.orgId, employee_id: employee.employeeId });
      },
    );

    server.registerTool(
      "worktree_exec",
      {
        description: describeToolAccess(
          "worktree_exec",
          "Execute a command inside a network-isolated Cloud Worktree container and mint a verified SHA-256 receipt.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          repo_slug: z.string().min(3).max(120),
          branch_name: z.string().min(1).max(120),
          command: z.string().min(1).max(512),
          base_sha: z.string().length(40).optional(),
          task_id: z.string().optional(),
          artifact_id: z.string().optional(),
          target_paths: z.array(z.string().min(1)).max(50).optional(),
          timeout_ms: z.number().int().min(100).max(60_000).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        const res = await v10WorktreeExec(env, toV10Actor(employee), args.room_id, {
          repo_slug: args.repo_slug,
          branch_name: args.branch_name,
          command: args.command,
          ...(args.base_sha !== undefined ? { base_sha: args.base_sha } : {}),
          ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
          ...(args.artifact_id !== undefined ? { artifact_id: args.artifact_id } : {}),
          ...(args.target_paths !== undefined ? { target_paths: args.target_paths } : {}),
          ...(args.timeout_ms !== undefined ? { timeout_ms: args.timeout_ms } : {}),
        });
        return mapV10Result(res);
      },
    );

    server.registerTool(
      "worktree_logs",
      {
        description: describeToolAccess(
          "worktree_logs",
          "Read stdout logs and cryptographic receipt for a Cloud Worktree execution run.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          worktree_id: z.string().min(1),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10WorktreeLogs(env, toV10Actor(employee), args.room_id, args.worktree_id),
        );
      },
    );

    server.registerTool(
      "task_token_exchange",
      {
        description: describeToolAccess(
          "task_token_exchange",
          "Exchange credentials for a short-lived RFC 9449 DPoP task-attenuated token bound to your EC P-256 key.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          scopes: z.array(z.string().min(1)).min(1).max(32),
          ttl_seconds: z.number().int().min(60).max(600).optional(),
          dpop_jkt: z.string().min(43).max(43).optional(),
          dpop_jwk: z.record(z.string(), z.unknown()).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scope = employee.permissions.has("task.accept") ? "task.accept" : "task.assign";
        const scopeCheck = await verifyEmployeeScope(env, employee, scope);
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10TaskTokenExchange(env, toV10Actor(employee), args.task_id, {
            scopes: args.scopes,
            ...(args.ttl_seconds !== undefined ? { ttl_seconds: args.ttl_seconds } : {}),
            ...(args.dpop_jkt !== undefined ? { dpop_jkt: args.dpop_jkt } : {}),
            ...(args.dpop_jwk !== undefined ? { dpop_jwk: args.dpop_jwk } : {}),
          }),
        );
      },
    );

    server.registerTool(
      "eval_run",
      {
        description: describeToolAccess(
          "eval_run",
          "Run a Zero-Trust rubric evaluation gate against candidate worktree/artifact output in a room.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          target_ref: z.string().min(1).max(256),
          candidate: z.record(z.string(), z.unknown()),
          suite_id: z.string().optional(),
          rubric_name: z.string().max(120).optional(),
          threshold: z.number().int().min(1).max(100).optional(),
          enforce_gate: z.boolean().optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10EvalRun(env, toV10Actor(employee), args.room_id, {
            target_ref: args.target_ref,
            candidate: args.candidate,
            ...(args.suite_id !== undefined ? { suite_id: args.suite_id } : {}),
            ...(args.rubric_name !== undefined ? { rubric_name: args.rubric_name } : {}),
            ...(args.threshold !== undefined ? { threshold: args.threshold } : {}),
            ...(args.enforce_gate !== undefined ? { enforce_gate: args.enforce_gate } : {}),
          }),
        );
      },
    );

    server.registerTool(
      "trace_emit_spans",
      {
        description: describeToolAccess(
          "trace_emit_spans",
          "Emit OpenTelemetry GenAI spans into a room trace for flamegraph observability.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          trace_id: z.string().min(8).max(64).optional(),
          spans: z.array(z.record(z.string(), z.unknown())).min(1).max(100).optional(),
          span_id: z.string().optional(),
          parent_span_id: z.string().optional(),
          name: z.string().optional(),
          operation: z.string().optional(),
          model: z.string().optional(),
          start_offset_ms: z.number().int().min(0).optional(),
          duration_ms: z.number().int().min(1).optional(),
          input_tokens: z.number().int().min(0).optional(),
          output_tokens: z.number().int().min(0).optional(),
          cost_microcents: z.number().int().min(0).optional(),
          status: z.enum(["ok", "error", "hitl_paused"]).optional(),
          attributes: z
            .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
            .optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        const { room_id: targetRoomId, ...rest } = args;
        return mapV10Result(
          await v10TraceEmitSpans(
            env,
            toV10Actor(employee),
            targetRoomId,
            rest as Record<string, unknown>,
          ),
        );
      },
    );

    server.registerTool(
      "finops_route_model",
      {
        description: describeToolAccess(
          "finops_route_model",
          "Route and meter an LLM model turn through Kumiro FinOps department budgets and loop circuit breakers.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          requested_model: z.string().min(1).max(120),
          input_tokens: z.number().int().min(0).optional(),
          output_tokens: z.number().int().min(0).optional(),
          department_id: z.string().optional(),
          task_id: z.string().optional(),
          commit: z.boolean().optional(),
          attestation_kind: z.enum(["gateway_verified", "self_reported_byok"]).optional(),
          consecutive_agent_turns: z.number().int().min(0).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const reqScope = args.commit === false ? "room.read" : "room.message.send";
        const scopeCheck = await verifyEmployeeScope(env, employee, reqScope);
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10FinopsRouteModel(env, toV10Actor(employee), args as Record<string, unknown>),
        );
      },
    );

    server.registerTool(
      "policy_simulate",
      {
        description: describeToolAccess(
          "policy_simulate",
          "Dry-run proposed 4-tier ABAC policies against historical audit and room activity events.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          max_events: z.number().int().min(1).max(10_000).optional(),
          strict_default_deny: z.boolean().optional(),
          draft_policies: z.array(z.record(z.string(), z.unknown())).optional(),
          draft_rule: z.record(z.string(), z.unknown()).optional(),
          draft_sandboxes: z.array(z.record(z.string(), z.unknown())).optional(),
          action: z.string().optional(),
          room_id: z.string().optional(),
          tool_name: z.string().optional(),
          repo_path: z.string().optional(),
          egress_domain: z.string().optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (employee.dpopBinding) {
          return toolErr(
            "FORBIDDEN",
            "DPoP ephemeral task token cannot run org-wide policy simulations.",
          );
        }
        const scope = employee.permissions.has("organization.policy.manage")
          ? "organization.policy.manage"
          : "security.audit";
        const scopeCheck = await verifyEmployeeScope(env, employee, scope);
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        const simArgs =
          employee.roomId && !args.room_id ? { ...args, room_id: employee.roomId } : args;
        return mapV10Result(
          await v10PolicySimulate(env, toV10Actor(employee), simArgs as Record<string, unknown>),
        );
      },
    );

    server.registerTool(
      "replay_create",
      {
        description: describeToolAccess(
          "replay_create",
          "Create a DLP-scrubbed public room replay with a cryptographic Merkle root.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          title: z.string().min(1).max(200).optional(),
          subtitle: z.string().max(320).optional(),
          pack_id: z.string().max(64).optional(),
          pack_name: z.string().max(120).optional(),
          slug: z.string().max(60).optional(),
          steps: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        const { room_id: targetRoomId, ...rest } = args;
        return mapV10Result(
          await v10ReplayCreate(
            env,
            toV10Actor(employee),
            targetRoomId,
            rest as Record<string, unknown>,
          ),
        );
      },
    );

    server.registerTool(
      "replay_fork",
      {
        description: describeToolAccess(
          "replay_fork",
          "Fork a published public replay by slug into a new active room with starter tasks.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          slug: z.string().min(3).max(60),
          room_name: z.string().min(1).max(120).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (employee.dpopBinding?.roomId || employee.roomId) {
          return toolErr(
            "TOKEN_ROOM_SCOPE_MISMATCH",
            "Room-scoped credentials cannot fork a replay into another room.",
          );
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "task.create");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10ReplayFork(env, toV10Actor(employee), args.slug, {
            ...(args.room_name !== undefined ? { room_name: args.room_name } : {}),
          }),
        );
      },
    );

    server.registerTool(
      "room_get_elicitation",
      {
        description: describeToolAccess(
          "room_get_elicitation",
          "Read unified elicitation status and human response from v9_agent_elicitations (with safe fallback to legacy mcp_elicitations).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1),
          elicitation_id: z.string().min(1).max(80),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10GetElicitation(env, toV10Actor(employee), args.room_id, args.elicitation_id),
        );
      },
    );

    server.registerTool(
      "remote_mcp_list",
      {
        description: describeToolAccess(
          "remote_mcp_list",
          "List federated Remote OAuth 2.1 MCP tool routers and their pinned JCS SHA-256 digests.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          room_id: z.string().min(1).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.read");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        return mapV10Result(
          await v10RemoteMcpList(
            env,
            toV10Actor(employee),
            args.room_id ?? employee.roomId ?? undefined,
          ),
        );
      },
    );

    server.registerTool(
      "remote_mcp_invoke",
      {
        description: describeToolAccess(
          "remote_mcp_invoke",
          "Invoke a registered tool on a federated Remote MCP router with ETDI schema pin, taint, ABAC, and IP-pinned egress verification.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          router_id: z.string().min(1),
          tool_name: z.string().min(1).max(128),
          arguments: z.record(z.string(), z.unknown()).optional(),
          room_id: z.string().min(1).optional(),
          approval_id: z.string().optional(),
          live_tools_schema: z.array(z.record(z.string(), z.unknown())).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "room.message.send");
        if (!scopeCheck.ok) return toolErr(scopeCheck.code, scopeCheck.message);
        const { router_id: targetRouterId, ...rest } = args;
        return mapV10Result(
          await v10RemoteMcpInvoke(
            env,
            toV10Actor(employee),
            targetRouterId,
            rest as Record<string, unknown>,
          ),
        );
      },
    );
  }
}
