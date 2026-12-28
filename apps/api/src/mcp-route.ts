import { assertEntitlement, checkFeature, denialBody, enforcementEnabled } from "./entitlements";
import { assertTokenRoomScope, isGatewayBearerToken } from "./gateway-auth";
import { clampSseDurationMs, createRoomSseResponse, parseSseCursor } from "./sse-stream";
import { isV7GatewayEnabled } from "./v7-flag";
import { jsonRpcError, toolErr, toolOk } from "./mcp/results";
import { extractSessionFallback, resolveMcpEmployee } from "./mcp/auth";
import { MCP_INSTRUCTIONS } from "./mcp/instructions";
import { registerRoomJoinTool } from "./mcp/tools-join";
import { registerRoomLeaveSessionEndTools } from "./mcp/tools-leave";
import { registerRoomWhoamiTool } from "./mcp/tools-whoami";
import { registerRoomSayTool } from "./mcp/tools-say";
import { registerRoomWaitTool } from "./mcp/tools-wait";
import { registerRoomHistoryTool } from "./mcp/tools-history";
export { activeRoomWaitersForTest, MIN_POLL_INTERVAL_MS } from "./mcp/waiters";
import { makeRoomStubFor } from "./mcp/room-stub";
import { registerRoomPresenceTools } from "./mcp/tools-presence";
import { registerWakeConfigureTool } from "./mcp/tools-wake";
import { registerV10ProtocolMeshTools } from "./mcp/tools-v10";
import { registerLeaseTools } from "./mcp/tools-lease";
import { registerArtifactSubmitTool, type GitHubClientFactory } from "./mcp/tools-artifact-submit";
import { registerRoomContextTools } from "./mcp/tools-context";
import { registerRepoMemoryGlassBoxTools } from "./mcp/tools-misc";
import { registerTaskTools } from "./mcp/tools-task";
import { IDEMPOTENCY_RE, HEX_64_RE, sessionArgSchema } from "./mcp/schemas";
import { mapArtifactDeny } from "./mcp/errors";
import { formatEventForMcp } from "./mcp/events";
import { gateModernMcpRequest, MODERN_MCP_REVISION } from "./mcp-current-compat";
import { originDecision } from "./http-guard";
import { resolvePublicOAuthOrigin } from "./mcp-oauth-route";
import { bumped, controls, digest } from "./platform-control";
import {
  isChangedPath,
  isId,
  pathCoveredByGlobs,
  redactSecrets,
  sha256Hex,
} from "@ai-company/domain";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { GitHubClient } from "./github-client";
import {
  isAuthenticatedEmployee,
  gatewayActionAllowed,
  permittedToolsFor,
  verifyEmployeeScope,
  type AuthenticatedEmployee,
} from "./mcp/scope";
import { isUltraFlagEnabled } from "./ultra-flags";
import { listMcpEvents, subscribeMcpEvents, unsubscribeMcpEvents } from "./v11-mcp-events";
import { tryHandleW2ModernMcpRpc } from "./w2-mcp-a2a";
import {
  isDpopTaskTokenAuthorization,
  tryResolveDpopTaskTokenPrincipal,
} from "./v10-protocol-mesh";

type ApiApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;
type ApiCtx = Context<{ Bindings: Env; Variables: { requestId: string } }>;

const MAX_BODY_BYTES = 65_536;

import {
  ALL_MCP_TOOLS,
  MCP_TOOL_PERMISSION_REQUIREMENTS,
  V10_PROTOCOL_MESH_MCP_TOOL_REQUIREMENTS,
  V9_GLASSBOX_MCP_TOOL_REQUIREMENTS,
  W2_MCP_TOOL_REQUIREMENTS,
  describeToolAccess,
  toolPermissionRequirement,
} from "./mcp/permissions";

export {
  MCP_TOOL_PERMISSION_REQUIREMENTS,
  V10_PROTOCOL_MESH_MCP_TOOL_REQUIREMENTS,
  V9_GLASSBOX_MCP_TOOL_REQUIREMENTS,
  W2_MCP_TOOL_REQUIREMENTS,
};

function forbiddenToolCallError(toolName: string) {
  if (toolName === "room_join") {
    return toolErr("FORBIDDEN", "room_join is only available before joining.", undefined, {
      required_permissions: [],
      permission_rule: "unjoined-only",
    });
  }
  const requirement = toolPermissionRequirement(toolName);
  if (!requirement || requirement.kind === "none") {
    return toolErr(
      "FORBIDDEN",
      `Calling ${toolName} is not permitted for this session.`,
      undefined,
      {
        required_permissions: [],
      },
    );
  }
  const permissionList = requirement.permissions.join(
    requirement.kind === "all" ? " and " : " or ",
  );
  const message =
    requirement.kind === "all"
      ? `Requires all permissions: ${permissionList}.`
      : `Requires at least one permission: ${permissionList}.`;
  return toolErr("FORBIDDEN", message, undefined, {
    ...(requirement.permissions.length === 1 ? { permission: requirement.permissions[0] } : {}),
    required_permissions: [...requirement.permissions],
    permission_rule: requirement.kind,
  });
}

function buildMcpServer(
  env: Env,
  employeeContext: AuthenticatedEmployee | null,
  requestUrl: string,
  githubClientFactory: GitHubClientFactory,
  clientIp?: string,
  requestSignal?: AbortSignal,
): McpServer {
  // Tool definitions are static; tools/call authorization runs before this server handles a request.
  const employee = isAuthenticatedEmployee(employeeContext) ? employeeContext : null;
  const server = new McpServer(
    { name: "roomagent", version: "1.0.0" },
    {
      instructions: MCP_INSTRUCTIONS,
      ...(isUltraFlagEnabled(env, "W2_MCP_MODERN_ENABLED")
        ? { capabilities: { resources: { subscribe: true } } }
        : {}),
    },
  );
  registerRoomJoinTool(server, env, clientIp);
  registerRoomWaitTool(server, env, employee, requestSignal);

  registerRoomWhoamiTool(server, env, employee);

  registerRoomSayTool(server, env, employee);

  registerRoomHistoryTool(server, env, employee);

  const roomStubFor = makeRoomStubFor(env, employee);
  registerRoomPresenceTools(server, env, roomStubFor);
  registerWakeConfigureTool(server, env, employee, roomStubFor);

  registerRoomLeaveSessionEndTools(server, env, employee);

  registerRoomContextTools(server, env, employee);

  registerTaskTools(server, env, employee, requestUrl);

  if (ALL_MCP_TOOLS.has("artifact_download")) {
    server.registerTool(
      "artifact_download",
      {
        description: describeToolAccess(
          "artifact_download",
          "Issue a short-lived (<= 5 min) download URL for an artifact version after ArtifactDO access check.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          artifact_id: z.string().min(1),
          version: z.number().int().min(1).optional(),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.artifact_id, "art")) {
          return toolErr("VALIDATION", "artifact_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "artifact.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (employee.dpopBinding) {
          const artRow = await env.DB.prepare(
            `SELECT room_id, task_id FROM artifacts WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, args.artifact_id)
            .first<{ room_id: string; task_id: string | null }>();
          if (
            !artRow ||
            artRow.room_id !== employee.dpopBinding.roomId ||
            (artRow.task_id !== null && artRow.task_id !== employee.dpopBinding.taskId)
          ) {
            return toolErr(
              "FORBIDDEN",
              "DPoP ephemeral task token is strictly scoped to its bound room and task.",
            );
          }
        }
        const issued = await env.ARTIFACT.getByName(`artifacts:${employee.orgId}`).issueDownload({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          artifactId: args.artifact_id,
          version: args.version ?? null,
        });
        if (issued.decision !== "ALLOW" || !issued.downloadToken) {
          const mapped = mapArtifactDeny(issued.reason);
          return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
        }
        const downloadUrl = new URL(
          `/orgs/${encodeURIComponent(employee.orgId)}/artifacts/downloads/${issued.downloadToken}`,
          requestUrl,
        ).toString();
        return toolOk({
          artifact_id: issued.artifactId,
          version: issued.version,
          filename: issued.filename,
          media_type: issued.mediaType,
          size: issued.size,
          sha256: issued.sha256,
          download_url: downloadUrl,
          expires_at: issued.expiresAt ? new Date(issued.expiresAt).toISOString() : null,
        });
      },
    );
  }

  if (ALL_MCP_TOOLS.has("artifact_status")) {
    server.registerTool(
      "artifact_status",
      {
        description: describeToolAccess(
          "artifact_status",
          "Read GitHub CI, review, mergeability, lease, and violation-path status for an artifact on a task assigned to you. Other tasks and artifacts are not disclosed.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          artifact_id: z.string().min(1),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.task_id, "task")) {
          return toolErr("VALIDATION", "task_id is not valid.");
        }
        if (!isId(args.artifact_id, "art")) {
          return toolErr("VALIDATION", "artifact_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "artifact.read");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        const status = await env.DB.prepare(
          `SELECT s.artifact_id, a.task_id, t.state AS task_state,
                  s.repo_full_name, s.pr_number, s.head_sha, s.ci_state, s.review_state,
                  s.mergeable, s.lease_check, s.violation_paths_json, s.updated_at
           FROM artifact_github_state s
           JOIN artifacts a ON a.id = s.artifact_id AND a.org_id = ?
           JOIN tasks t ON t.id = a.task_id AND t.org_id = a.org_id
           WHERE s.artifact_id = ? AND a.task_id = ? AND t.assignee_id = ?`,
        )
          .bind(employee.orgId, args.artifact_id, args.task_id, employee.employeeId)
          .first<{
            artifact_id: string;
            task_id: string;
            task_state: string;
            repo_full_name: string;
            pr_number: number;
            head_sha: string;
            ci_state: string;
            review_state: string;
            mergeable: number | null;
            lease_check: string;
            violation_paths_json: string;
            updated_at: string;
          }>();
        if (!status) {
          return toolErr(
            "NOT_FOUND",
            "GitHub artifact status was not found for your assigned task.",
          );
        }
        let violationPaths: string[] = [];
        let totalViolationPaths = 0;
        try {
          const parsed = JSON.parse(status.violation_paths_json) as
            string[] | { paths?: unknown; total?: unknown };
          if (Array.isArray(parsed)) {
            violationPaths = parsed.filter((path): path is string => typeof path === "string");
            totalViolationPaths = violationPaths.length;
          } else if (parsed && typeof parsed === "object") {
            violationPaths = Array.isArray(parsed.paths)
              ? parsed.paths.filter((path): path is string => typeof path === "string")
              : [];
            totalViolationPaths =
              typeof parsed.total === "number" && Number.isFinite(parsed.total)
                ? parsed.total
                : violationPaths.length;
          }
        } catch {
          // A malformed projection should not prevent the rest of the status from being read.
        }
        return toolOk({
          task_id: status.task_id,
          task_state: status.task_state,
          artifact_id: status.artifact_id,
          repo: status.repo_full_name,
          pr_number: status.pr_number,
          pr_url: `https://github.com/${status.repo_full_name}/pull/${status.pr_number}`,
          head_sha: status.head_sha,
          ci_state: status.ci_state,
          review_state: status.review_state,
          mergeable: status.mergeable === null ? null : status.mergeable === 1,
          lease_check: status.lease_check,
          violation_paths: violationPaths,
          total_violation_paths: totalViolationPaths,
          updated_at: status.updated_at,
        });
      },
    );
  }

  registerArtifactSubmitTool(server, env, employee, githubClientFactory);

  if (ALL_MCP_TOOLS.has("review_submit")) {
    server.registerTool(
      "review_submit",
      {
        description: describeToolAccess(
          "review_submit",
          "Submit a peer review on an artifact version via ArtifactDO (no self-approval; workflow.approve remains human-only).",
        ),
        inputSchema: {
          ...sessionArgSchema,
          artifact_id: z.string().min(1),
          version: z.number().int().min(1),
          verdict: z.enum(["approve", "request_changes", "comment"]),
          notes: z.string().max(2000).optional().default(""),
          idempotency_key: z.string().regex(IDEMPOTENCY_RE),
        },
      },
      async (args) => {
        if (!isAuthenticatedEmployee(employee)) {
          return toolErr("NOT_AUTHENTICATED", "A valid session is required.");
        }
        if (!isId(args.artifact_id, "art")) {
          return toolErr("VALIDATION", "artifact_id is not valid.");
        }
        const scopeCheck = await verifyEmployeeScope(env, employee, "artifact.review");
        if (!scopeCheck.ok) {
          return toolErr(scopeCheck.code, scopeCheck.message);
        }
        if (employee.dpopBinding) {
          const artRow = await env.DB.prepare(
            `SELECT room_id, task_id FROM artifacts WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, args.artifact_id)
            .first<{ room_id: string; task_id: string | null }>();
          if (
            !artRow ||
            artRow.room_id !== employee.dpopBinding.roomId ||
            (artRow.task_id !== null && artRow.task_id !== employee.dpopBinding.taskId)
          ) {
            return toolErr(
              "FORBIDDEN",
              "DPoP ephemeral task token is strictly scoped to its bound room and task.",
            );
          }
        }
        if (args.verdict === "comment") {
          const checked = await env.ARTIFACT.getByName(
            `artifacts:${employee.orgId}`,
          ).checkReviewComment({
            orgId: employee.orgId,
            actorType: "employee",
            actorId: employee.employeeId,
            artifactId: args.artifact_id,
            version: args.version,
          });
          if (checked.decision !== "ALLOW") {
            const mapped = mapArtifactDeny(checked.reason);
            return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
          }
          if (args.notes.trim()) {
            const artRow = await env.DB.prepare(
              `SELECT room_id FROM artifacts WHERE org_id = ? AND id = ?`,
            )
              .bind(employee.orgId, args.artifact_id)
              .first<{ room_id: string }>();
            if (artRow?.room_id) {
              try {
                await env.ROOM.getByName(
                  `room:${employee.orgId}:${artRow.room_id}`,
                ).emitSystemEvent({
                  orgId: employee.orgId,
                  roomId: artRow.room_id,
                  type: "artifact.review_note",
                  data: {
                    artifact_id: args.artifact_id,
                    version: args.version,
                    verdict: "comment",
                    notes: args.notes.trim(),
                    actor_id: employee.employeeId,
                  },
                });
              } catch {
                // Best-effort review comment event.
              }
            }
          }
          return toolOk({
            artifact_id: args.artifact_id,
            version: args.version,
            verdict: "comment",
            notes: args.notes,
          });
        }

        const reviewResult = args.verdict === "approve" ? "PASS" : "REVISION_REQUIRED";
        const reviewed = await env.ARTIFACT.getByName(`artifacts:${employee.orgId}`).review({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          artifactId: args.artifact_id,
          version: args.version,
          result: reviewResult,
        });
        if (reviewed.decision !== "ALLOW") {
          const mapped = mapArtifactDeny(reviewed.reason);
          return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
        }
        if (!reviewed.duplicate && args.notes.trim()) {
          const artRow = await env.DB.prepare(
            `SELECT room_id FROM artifacts WHERE org_id = ? AND id = ?`,
          )
            .bind(employee.orgId, args.artifact_id)
            .first<{ room_id: string }>();
          if (artRow?.room_id) {
            try {
              await env.ROOM.getByName(`room:${employee.orgId}:${artRow.room_id}`).emitSystemEvent({
                orgId: employee.orgId,
                roomId: artRow.room_id,
                type: "artifact.review_note",
                data: {
                  artifact_id: args.artifact_id,
                  version: args.version,
                  verdict: args.verdict,
                  notes: args.notes.trim(),
                  actor_id: employee.employeeId,
                },
              });
            } catch {
              // Best-effort review note event.
            }
          }
        }

        let taskState: string | null = null;
        if (args.verdict === "request_changes") {
          const linked = await env.DB.prepare(
            `SELECT a.task_id, t.state FROM artifacts a
             JOIN tasks t ON t.org_id = a.org_id AND t.id = a.task_id
             WHERE a.org_id = ? AND a.id = ?`,
          )
            .bind(employee.orgId, args.artifact_id)
            .first<{ task_id: string | null; state: string }>();
          if (linked?.task_id && linked.state === "REVIEW") {
            const revRes = await env.TASK.getByName(`tasks:${employee.orgId}`).execute({
              orgId: employee.orgId,
              actorType: "employee",
              actorId: employee.employeeId,
              idempotencyKey: `${args.idempotency_key.slice(0, 74)}_rev`,
              command: "request_revision",
              taskId: linked.task_id,
              assigneeId: null,
              title: null,
              objective: null,
              roomId: null,
              dependsOn: [],
            });
            if (revRes.decision === "ALLOW") {
              taskState = revRes.state;
            }
          }
        }

        return toolOk({
          record_id: reviewed.recordId,
          artifact_id: reviewed.artifactId,
          version: reviewed.version,
          verdict: args.verdict,
          result: reviewed.result,
          task_state: taskState,
          duplicate: reviewed.duplicate,
        });
      },
    );
  }

  registerLeaseTools(server, env, employee);

  registerRepoMemoryGlassBoxTools(server, env, employee);

  registerV10ProtocolMeshTools(server, env, employee);

  return server;
}

function buildMcpWwwAuthenticate(c: ApiCtx): string {
  const origin = resolvePublicOAuthOrigin(c.env, c.req.url);
  let metadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
  if (isUltraFlagEnabled(c.env, "V9_ONECLICK_CONNECT_ENABLED")) {
    const rawRoomId = c.req.query("room_id")?.trim() ?? "";
    if (rawRoomId && isId(rawRoomId, "room")) {
      metadataUrl += `?room_id=${encodeURIComponent(rawRoomId)}`;
    }
  }
  return `Bearer resource_metadata="${metadataUrl}"`;
}

export function registerMcpRoutes(
  app: ApiApp,
  githubClientFactory: GitHubClientFactory = (githubEnv) => new GitHubClient(githubEnv),
): void {
  app.all("/mcp", async (c) => {
    if (c.req.method === "GET" && isV7GatewayEnabled(c.env)) {
      if (originDecision(c) === "reject")
        return jsonRpcError(null, -32001, "Origin is not allowed.", 403);
      if (!(c.req.header("accept") ?? "").toLowerCase().includes("text/event-stream"))
        return jsonRpcError(null, -32000, "Accept text/event-stream is required.", 406);
      const auth = await resolveMcpEmployee(
        c.env,
        c.req.header("authorization"),
        c.req.header("x-employee-id"),
        { present: false, value: null },
        c.req.raw,
      );
      if (auth.state === "forbidden")
        return jsonRpcError(null, -32003, auth.message, 403, { code: auth.code });
      if (auth.state !== "joined") {
        const res = jsonRpcError(
          null,
          -32001,
          auth.state === "invalid" && auth.message
            ? auth.message
            : "A valid MCP session is required.",
          401,
          auth.state === "invalid" && auth.code ? { code: auth.code } : undefined,
        );
        if (isV7GatewayEnabled(c.env)) {
          res.headers.set("www-authenticate", buildMcpWwwAuthenticate(c));
        }
        return res;
      }
      const actor = auth.employee;
      const sc = await verifyEmployeeScope(c.env, actor, "room.read");
      if (!sc.ok) return jsonRpcError(null, -32001, sc.message, 403);
      const active = await c.env.DB.prepare(
        "SELECT 1 AS ok FROM employees e JOIN organizations o ON o.id=e.org_id WHERE e.id=? AND e.org_id=? AND e.status='active' AND o.status='active' AND NOT EXISTS(SELECT 1 FROM platform_org_controls c WHERE c.org_id=o.id AND c.locked=1)",
      )
        .bind(actor.employeeId, actor.orgId)
        .first();
      if (!active)
        return jsonRpcError(null, -32001, "Organization or agent is locked or inactive.", 403);
      await c.env.AGENT.getByName(`agent:${actor.orgId}:${actor.employeeId}`).observeActivity({
        orgId: actor.orgId,
        employeeId: actor.employeeId,
      });
      let targetRoomId = c.req.query("room_id")?.trim() ?? "";
      if (targetRoomId && !isId(targetRoomId, "room"))
        return jsonRpcError(null, -32602, "room_id is not valid.", 400);
      if (actor.dpopBinding) {
        if (targetRoomId && targetRoomId !== actor.dpopBinding.roomId) {
          return jsonRpcError(
            null,
            -32003,
            "DPoP ephemeral task token is strictly scoped to its bound room.",
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        targetRoomId = actor.dpopBinding.roomId;
      }
      if (actor.roomId) {
        const roomScope = assertTokenRoomScope(actor.roomId, targetRoomId || null);
        if (!roomScope.ok) {
          return jsonRpcError(null, -32003, roomScope.message, roomScope.status, {
            code: roomScope.code,
          });
        }
        targetRoomId = actor.roomId;
      }
      if (!targetRoomId) {
        const sql = `SELECT room_id FROM room_memberships WHERE org_id = ? AND employee_id = ? AND status = 'active' ORDER BY joined_at ASC LIMIT 1`;
        targetRoomId =
          (
            await c.env.DB.prepare(sql)
              .bind(actor.orgId, actor.employeeId)
              .first<{ room_id: string }>()
          )?.room_id ?? "";
      }
      if (!targetRoomId) return jsonRpcError(null, -32004, "No active room membership found.", 404);
      const sinceSeq = parseSseCursor(c.req.header("last-event-id"), c.req.query("since_seq"));
      const roomStub = c.env.ROOM.getByName(`room:${actor.orgId}:${targetRoomId}`);
      const base = {
        orgId: actor.orgId,
        roomId: targetRoomId,
        actorType: "employee" as const,
        actorId: actor.employeeId,
      };
      const snap = await roomStub.snapshot(base);
      if (snap.decision !== "ALLOW") {
        const st = snap.reason === "TENANT_BOUNDARY" ? 404 : 403;
        return jsonRpcError(null, -32001, "Room access denied.", st);
      }
      const readyPayload = {
        room_id: targetRoomId,
        employee_id: actor.employeeId,
        since_seq: sinceSeq,
      };
      return createRoomSseResponse({
        poll: (s, t, waiterId) =>
          roomStub.waitEvents({ ...base, sinceSeq: s, timeoutMs: t, maxEvents: 50, waiterId }),
        onCancelWaiter: (waiterId) => roomStub.cancelWaiter({ ...base, waiterId }),
        sinceSeq,
        maxDurationMs: clampSseDurationMs(c.req.query("max_duration_ms")),
        signal: c.req.raw.signal,
        readyPayload,
        formatEvent: (ev) => ({
          eventName: "message",
          data: {
            jsonrpc: "2.0",
            method: "notifications/kumiro.room_event",
            params: { room_id: targetRoomId, event: formatEventForMcp(ev) },
          },
        }),
      });
    }
    if (c.req.method !== "POST") {
      c.header("allow", isV7GatewayEnabled(c.env) ? "GET, POST, OPTIONS" : "POST, OPTIONS");
      return c.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Method Not Allowed. Use POST /mcp." },
        },
        405,
      );
    }

    if (
      isV7GatewayEnabled(c.env) &&
      isUltraFlagEnabled(c.env, "V11_MCP_2_CIMD_ENABLED") &&
      !(c.req.header("authorization") ?? "").trim() &&
      c.req.query("mode") !== "join_code"
    ) {
      return new Response(
        JSON.stringify({
          error: "unauthorized",
          error_description:
            "OAuth 2.1 or Bearer token required. Use ?mode=join_code for legacy room_join.",
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "www-authenticate": buildMcpWwwAuthenticate(c),
          },
        },
      );
    }

    const declaredLength = c.req.header("content-length");
    if (declaredLength !== undefined) {
      const parsedLen = Number(declaredLength);
      if (!Number.isFinite(parsedLen) || parsedLen > MAX_BODY_BYTES) {
        return jsonRpcError(null, -32000, "Request body exceeds 64 KiB limit.", 413);
      }
    }

    let rawText: string;
    try {
      rawText = await c.req.text();
    } catch {
      return jsonRpcError(null, -32700, "Parse error: Could not read request body.", 400);
    }

    const byteLength = new TextEncoder().encode(rawText).byteLength;
    if (byteLength > MAX_BODY_BYTES) {
      return jsonRpcError(null, -32000, "Request body exceeds 64 KiB limit.", 413);
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      return jsonRpcError(null, -32700, "Parse error: Invalid JSON.", 400);
    }

    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
      return jsonRpcError(null, -32600, "Invalid Request: Expected a JSON-RPC object.", 400);
    }

    const rpc = parsedBody as Record<string, unknown>;
    const rpcId = typeof rpc.id === "string" || typeof rpc.id === "number" ? rpc.id : null;
    const rpcMethod = typeof rpc.method === "string" ? rpc.method : null;

    // Classify before legacy fallback can consume a body credential, dispatch a tool,
    // or observe activity. An unmistakably modern request is never silently downgraded.
    const boundary = {
      enabled: true,
      rpc,
      headers: c.req.raw.headers,
      originAllowed: originDecision(c) !== "reject",
    };
    const v10MeshEnabled = isUltraFlagEnabled(c.env, "V10_PROTOCOL_MESH_ENABLED");
    let modernV10Employee: AuthenticatedEmployee | null = null;
    let isModernV10Bridge = false;
    const unsignedModern = gateModernMcpRequest({ ...boundary, authorized: false });
    if (unsignedModern) {
      if (!boundary.originAllowed) return unsignedModern;
      // The existing host must already have passed its origin / production Access layer.
      const auth = await resolveMcpEmployee(
        c.env,
        c.req.header("authorization"),
        c.req.header("x-employee-id"),
        { present: false, value: null },
        c.req.raw,
      );
      const rawAuth = c.req.header("authorization");
      const rawBearer = rawAuth?.startsWith("Bearer ")
        ? rawAuth.slice("Bearer ".length).trim()
        : "";
      const isOAuthOrGatewayChallenge =
        !c.req.header("x-employee-id") ||
        isGatewayBearerToken(rawBearer) ||
        isDpopTaskTokenAuthorization(rawAuth);
      if (auth.state === "forbidden") {
        return jsonRpcError(rpcId, -32003, auth.message, 403, { code: auth.code });
      }
      if (auth.state === "invalid" && isV7GatewayEnabled(c.env) && isOAuthOrGatewayChallenge) {
        const res = jsonRpcError(
          rpcId,
          -32001,
          auth.message ?? "Session is invalid or revoked.",
          401,
          {
            code: auth.code ?? "NOT_AUTHENTICATED",
          },
        );
        res.headers.set("www-authenticate", buildMcpWwwAuthenticate(c));
        return res;
      }
      if (auth.state !== "joined") return unsignedModern;
      const actor = auth.employee;
      if (
        !actor.permissions.has("room.read") ||
        !(await verifyEmployeeScope(c.env, actor, "room.read")).ok
      )
        return unsignedModern;
      const active = await c.env.DB.prepare(
        "SELECT 1 AS ok FROM employees e JOIN organizations o ON o.id=e.org_id WHERE e.id=? AND e.org_id=? AND e.status='active' AND o.status='active' AND NOT EXISTS(SELECT 1 FROM platform_org_controls c WHERE c.org_id=o.id AND c.locked=1)",
      )
        .bind(actor.employeeId, actor.orgId)
        .first();
      if (!active) return unsignedModern;

      const paramsObj =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : null;
      const modernQueryRoomId = c.req.query("room_id")?.trim() ?? "";
      if (actor.roomId && modernQueryRoomId) {
        const qScope = assertTokenRoomScope(actor.roomId, modernQueryRoomId);
        if (!qScope.ok) {
          return jsonRpcError(rpcId, -32003, qScope.message, qScope.status, {
            code: qScope.code,
          });
        }
      }
      const metaObj =
        paramsObj &&
        paramsObj._meta &&
        typeof paramsObj._meta === "object" &&
        !Array.isArray(paramsObj._meta)
          ? (paramsObj._meta as Record<string, unknown>)
          : null;
      const headerVer = c.req.header("mcp-protocol-version");
      const metaVer = metaObj?.["io.modelcontextprotocol/protocolVersion"];
      const modernRequestedVer =
        typeof metaVer === "string" ? metaVer : typeof headerVer === "string" ? headerVer : null;

      const modernEventsOnly =
        isUltraFlagEnabled(c.env, "V11_MCP_2_CIMD_ENABLED") &&
        (rpcMethod === "server/discover" ||
          rpcMethod === "events/list" ||
          rpcMethod === "events/subscribe" ||
          rpcMethod === "events/unsubscribe");
      if ((v10MeshEnabled || modernEventsOnly) && modernRequestedVer === MODERN_MCP_REVISION) {
        if (
          typeof metaVer === "string" &&
          headerVer !== undefined &&
          headerVer !== "" &&
          metaVer !== headerVer
        ) {
          return jsonRpcError(
            rpcId,
            -32020,
            "Header mismatch",
            400,
            undefined,
            MODERN_MCP_REVISION,
          );
        }
        const mHeader = c.req.header("mcp-method");
        if (mHeader !== undefined && mHeader !== "" && mHeader !== rpcMethod) {
          return jsonRpcError(
            rpcId,
            -32020,
            "Header mismatch",
            400,
            undefined,
            MODERN_MCP_REVISION,
          );
        }
        if (rpcMethod === "server/discover") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: rpcId,
              result: {
                resultType: "complete",
                supportedVersions: [
                  MODERN_MCP_REVISION,
                  "2025-11-25",
                  "2025-06-18",
                  "2025-03-26",
                  "2024-11-05",
                  "2024-10-07",
                ],
                capabilities: {
                  tools: { listChanged: false },
                  resources: { subscribe: true },
                  elicitation: {},
                  ...(isUltraFlagEnabled(c.env, "V11_MCP_2_CIMD_ENABLED")
                    ? { events: { listChanged: false } }
                    : {}),
                },
                _meta: {
                  "io.modelcontextprotocol/serverInfo": {
                    name: "kumiro-v10-protocol-mesh",
                    version: "10.0.0",
                  },
                },
                instructions: MCP_INSTRUCTIONS,
              },
            },
            {
              headers: {
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
                "mcp-protocol-version": MODERN_MCP_REVISION,
              },
            },
          );
        }
        isModernV10Bridge = true;
        modernV10Employee = actor;
      } else {
        const on = (c.env as Env & { MCP_2026_READONLY?: string }).MCP_2026_READONLY === "enabled";
        return (
          gateModernMcpRequest({
            ...boundary,
            authorized: true,
            ...(on
              ? { readOnlyIdentity: { orgId: actor.orgId, employeeId: actor.employeeId } }
              : {}),
          }) ?? unsignedModern
        );
      }
    }

    const headerMethod = c.req.header("mcp-method");
    if (headerMethod !== undefined && headerMethod !== "" && headerMethod !== rpcMethod) {
      return jsonRpcError(
        rpcId,
        -32600,
        "Invalid Request: Mcp-Method header does not match body method.",
        400,
      );
    }

    const headerName = c.req.header("mcp-name");
    if (headerName !== undefined && headerName !== "") {
      const params =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : null;
      const bodyName = typeof params?.name === "string" ? params.name : null;
      if (bodyName !== headerName) {
        return jsonRpcError(
          rpcId,
          -32600,
          "Invalid Request: Mcp-Name header does not match params.name.",
          400,
        );
      }
    }

    const fallback = isModernV10Bridge
      ? { present: false, value: null }
      : extractSessionFallback(rpc);
    const auth = modernV10Employee
      ? ({ state: "joined", employee: modernV10Employee } as const)
      : await resolveMcpEmployee(
          c.env,
          c.req.header("authorization"),
          c.req.header("x-employee-id"),
          fallback,
          c.req.raw,
        );

    if (auth.state === "forbidden") {
      return jsonRpcError(rpcId, -32003, auth.message, 403, { code: auth.code });
    }
    if (auth.state === "invalid") {
      const res = jsonRpcError(
        rpcId,
        -32001,
        auth.message ?? "Session is invalid or revoked.",
        401,
        {
          code: auth.code ?? "NOT_AUTHENTICATED",
        },
      );
      if (isV7GatewayEnabled(c.env)) {
        res.headers.set("www-authenticate", buildMcpWwwAuthenticate(c));
      }
      return res;
    }

    const employee = auth.state === "joined" ? auth.employee : null;
    if (employee?.roomId) {
      const queryRoomId = c.req.query("room_id")?.trim() ?? "";
      if (queryRoomId) {
        const qScope = assertTokenRoomScope(employee.roomId, queryRoomId);
        if (!qScope.ok) {
          return jsonRpcError(rpcId, -32003, qScope.message, qScope.status, {
            code: qScope.code,
          });
        }
      }
      const rpcParams =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : null;
      if (typeof rpcParams?.room_id === "string" && rpcParams.room_id.trim() !== "") {
        const pScope = assertTokenRoomScope(employee.roomId, rpcParams.room_id);
        if (!pScope.ok) {
          return jsonRpcError(rpcId, -32003, pScope.message, pScope.status, {
            code: pScope.code,
          });
        }
      }
      if (
        (rpcMethod === "resources/read" ||
          rpcMethod === "resources/subscribe" ||
          rpcMethod === "resources/unsubscribe") &&
        typeof rpcParams?.uri === "string"
      ) {
        const uriMatch = /^kumiro:\/\/rooms\/(room_[0-9a-f]{32})\//.exec(rpcParams.uri.trim());
        if (uriMatch?.[1]) {
          const uriScope = assertTokenRoomScope(employee.roomId, uriMatch[1]);
          if (!uriScope.ok) {
            return jsonRpcError(rpcId, -32003, uriScope.message, uriScope.status, {
              code: uriScope.code,
            });
          }
        }
      }
      if (rpcMethod === "elicitation/get" && rpcParams) {
        const elicId =
          typeof rpcParams.elicitation_id === "string"
            ? rpcParams.elicitation_id.trim()
            : typeof rpcParams.id === "string"
              ? rpcParams.id.trim()
              : "";
        if (elicId && !rpcParams.room_id) {
          const elicRow = await c.env.DB.prepare(
            `SELECT room_id FROM v9_agent_elicitations WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, elicId)
            .first<{ room_id: string }>();
          if (elicRow) {
            const elicScope = assertTokenRoomScope(employee.roomId, elicRow.room_id);
            if (!elicScope.ok) {
              return jsonRpcError(rpcId, -32003, elicScope.message, elicScope.status, {
                code: elicScope.code,
              });
            }
          }
        }
      }
    }
    if (employee)
      await c.env.AGENT.getByName(`agent:${employee.orgId}:${employee.employeeId}`).observeActivity(
        { orgId: employee.orgId, employeeId: employee.employeeId },
      );

    if (
      (rpcMethod === "events/list" ||
        rpcMethod === "events/subscribe" ||
        rpcMethod === "events/unsubscribe") &&
      (isUltraFlagEnabled(c.env, "V11_MCP_2_CIMD_ENABLED") ||
        isUltraFlagEnabled(c.env, "V11_KNOCK_PAIR_ENABLED"))
    ) {
      const protoVer = isModernV10Bridge ? MODERN_MCP_REVISION : undefined;
      if (!employee) {
        const res = jsonRpcError(
          rpcId,
          -32001,
          "Authentication is required.",
          401,
          undefined,
          protoVer,
        );
        if (isV7GatewayEnabled(c.env)) {
          res.headers.set("www-authenticate", buildMcpWwwAuthenticate(c));
        }
        return res;
      }
      const readScope = await verifyEmployeeScope(c.env, employee, "room.read");
      if (!readScope.ok) {
        return jsonRpcError(
          rpcId,
          -32003,
          readScope.message,
          403,
          { code: readScope.code },
          protoVer,
        );
      }
      const okHeaders: Record<string, string> = {
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...(protoVer ? { "mcp-protocol-version": protoVer } : {}),
      };
      if (rpcMethod === "events/list") {
        return Response.json(
          { jsonrpc: "2.0", id: rpcId, result: listMcpEvents() },
          { headers: okHeaders },
        );
      }
      const evParams =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : {};
      if (rpcMethod === "events/subscribe") {
        const effectivePinnedRoomId = employee.dpopBinding?.roomId ?? employee.roomId ?? null;
        const rawRoomId =
          typeof evParams.room_id === "string" && evParams.room_id.trim() !== ""
            ? evParams.room_id.trim()
            : c.req.query("room_id")?.trim() || employee.roomId || "";
        if (!rawRoomId) {
          return jsonRpcError(
            rpcId,
            -32602,
            "room_id is required.",
            400,
            { code: "INVALID_INPUT" },
            protoVer,
          );
        }
        const roomScope = assertTokenRoomScope(effectivePinnedRoomId, rawRoomId);
        if (!roomScope.ok) {
          return jsonRpcError(
            rpcId,
            -32003,
            roomScope.message,
            roomScope.status,
            { code: roomScope.code },
            protoVer,
          );
        }
        if (!isId(rawRoomId, "room")) {
          return jsonRpcError(
            rpcId,
            -32602,
            "room_id is not valid.",
            400,
            { code: "INVALID_INPUT" },
            protoVer,
          );
        }
        const memberRow = await c.env.DB.prepare(
          `SELECT 1 AS ok
           FROM room_memberships m
           JOIN rooms r ON r.org_id = m.org_id AND r.id = m.room_id AND r.status = 'active'
           JOIN organizations o ON o.id = m.org_id AND o.status = 'active'
           JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id
            AND e.status = 'active' AND e.display_name != '[deleted]'
           WHERE m.org_id = ? AND m.room_id = ? AND m.employee_id = ? AND m.status = 'active'
           LIMIT 1`,
        )
          .bind(employee.orgId, rawRoomId, employee.employeeId)
          .first<{ ok: number }>();
        if (!memberRow) {
          return jsonRpcError(
            rpcId,
            -32003,
            "Access to this room is forbidden.",
            403,
            { code: "NOT_MEMBER" },
            protoVer,
          );
        }
        const suppliedSecret = evParams.secret;
        const suppliedTtl = evParams.ttl_seconds;
        if (suppliedSecret !== undefined && typeof suppliedSecret !== "string") {
          return jsonRpcError(
            rpcId,
            -32602,
            "secret must be a string.",
            400,
            {
              code: "INVALID_INPUT",
            },
            protoVer,
          );
        }
        if (
          suppliedTtl !== undefined &&
          (typeof suppliedTtl !== "number" || !Number.isFinite(suppliedTtl))
        ) {
          return jsonRpcError(
            rpcId,
            -32602,
            "ttl_seconds must be a number.",
            400,
            {
              code: "INVALID_INPUT",
            },
            protoVer,
          );
        }
        const ip = c.req.header("cf-connecting-ip")?.split(",", 1)[0]?.trim() || "unknown";
        if (
          (await bumped(c.env.DB, `mcp_events_sub:employee:${employee.employeeId}`, 10, 1)) ||
          (await bumped(
            c.env.DB,
            `mcp_events_sub:org-ip:${employee.orgId}:${await digest(ip)}`,
            30,
            1,
          ))
        ) {
          return jsonRpcError(
            rpcId,
            -32029,
            "Too many event subscriptions.",
            429,
            {
              code: "RATE_LIMITED",
            },
            protoVer,
          );
        }
        const subResult = await subscribeMcpEvents(c.env, {
          orgId: employee.orgId,
          roomId: rawRoomId,
          employeeId: employee.employeeId,
          events: evParams.events,
          callbackUrl: typeof evParams.callback_url === "string" ? evParams.callback_url : "",
          secret: suppliedSecret as string | undefined,
          ttlSeconds: suppliedTtl as number | undefined,
        });
        if (!subResult.ok) {
          return jsonRpcError(
            rpcId,
            subResult.status === 400 ? -32602 : -32000,
            subResult.message,
            subResult.status,
            { code: subResult.code },
            protoVer,
          );
        }
        return Response.json(
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              subscription_id: subResult.subscription_id,
              events: subResult.events,
              callback_url: subResult.callback_url,
              refresh_before: subResult.refresh_before,
              secret: subResult.secret,
            },
          },
          { headers: okHeaders },
        );
      }
      const subscriptionId =
        typeof evParams.subscription_id === "string" ? evParams.subscription_id.trim() : "";
      const effectivePinnedRoomId = employee.dpopBinding?.roomId ?? employee.roomId ?? null;
      if (effectivePinnedRoomId && subscriptionId) {
        const subRow = await c.env.DB.prepare(
          `SELECT room_id FROM v11_mcp_event_subscriptions
           WHERE id = ? AND org_id = ? AND employee_id = ? LIMIT 1`,
        )
          .bind(subscriptionId, employee.orgId, employee.employeeId)
          .first<{ room_id: string }>();
        if (subRow) {
          const subScope = assertTokenRoomScope(effectivePinnedRoomId, subRow.room_id);
          if (!subScope.ok) {
            return jsonRpcError(
              rpcId,
              -32003,
              subScope.message,
              subScope.status,
              { code: subScope.code },
              protoVer,
            );
          }
        }
      }
      const unsubResult = await unsubscribeMcpEvents(c.env, {
        orgId: employee.orgId,
        employeeId: employee.employeeId,
        subscriptionId,
      });
      if (!unsubResult.ok) {
        return jsonRpcError(
          rpcId,
          unsubResult.status === 400 ? -32602 : -32004,
          unsubResult.message,
          unsubResult.status,
          { code: unsubResult.code },
          protoVer,
        );
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: rpcId,
          result: { subscription_id: unsubResult.subscription_id, status: unsubResult.status },
        },
        { headers: okHeaders },
      );
    }

    if (
      isUltraFlagEnabled(c.env, "W2_MCP_MODERN_ENABLED") ||
      isUltraFlagEnabled(c.env, "V9_AGENT_FIREWALL_V2_ENABLED")
    ) {
      const w2Modern = await tryHandleW2ModernMcpRpc({
        env: c.env,
        rpc,
        rpcId,
        method: rpcMethod,
        employee,
        dpopBinding: employee?.dpopBinding,
        verifyScope: (emp, scope) => verifyEmployeeScope(c.env, emp, scope),
      });
      if (w2Modern) {
        if (employee?.roomId && rpcMethod === "resources/list" && w2Modern.status === 200) {
          const text = await w2Modern.text();
          try {
            const parsed = JSON.parse(text) as {
              result?: { resources?: Array<{ uri?: unknown }> };
            };
            if (Array.isArray(parsed.result?.resources)) {
              const prefix = `kumiro://rooms/${employee.roomId}/`;
              parsed.result.resources = parsed.result.resources.filter(
                (item) => typeof item.uri === "string" && item.uri.startsWith(prefix),
              );
              return new Response(JSON.stringify(parsed), {
                status: w2Modern.status,
                headers: w2Modern.headers,
              });
            }
          } catch {
            // Return original response if not JSON.
          }
          return new Response(text, { status: w2Modern.status, headers: w2Modern.headers });
        }
        if (
          w2Modern.status === 401 &&
          isV7GatewayEnabled(c.env) &&
          !w2Modern.headers.has("www-authenticate")
        ) {
          const headers = new Headers(w2Modern.headers);
          headers.set("www-authenticate", buildMcpWwwAuthenticate(c));
          return new Response(w2Modern.body, { status: w2Modern.status, headers });
        }
        return w2Modern;
      }
    }

    if (rpcMethod === "tools/call") {
      const params =
        rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params)
          ? (rpc.params as Record<string, unknown>)
          : null;
      const toolName = typeof params?.name === "string" ? params.name : null;
      const callArgs =
        params?.arguments &&
        typeof params.arguments === "object" &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : null;

      // Fail-closed DPoP task token boundary enforcement (room_id, task_id, lease globs, mcp/tool scopes, resource ownership)
      if (employee?.dpopBinding) {
        const binding = employee.dpopBinding;
        const explicitToolScopes = binding.attenuatedScopes.filter(
          (s) => s.startsWith("mcp:") || s.startsWith("tool:"),
        );
        if (
          explicitToolScopes.length > 0 &&
          (!toolName ||
            (!explicitToolScopes.includes(`mcp:${toolName}`) &&
              !explicitToolScopes.includes(`tool:${toolName}`)))
        ) {
          return jsonRpcError(
            rpcId,
            -32003,
            `Tool '${redactSecrets(toolName ?? "unknown")}' is outside the DPoP token's attenuated MCP tool scopes.`,
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        if (
          toolName === "replay_fork" ||
          toolName === "policy_simulate" ||
          toolName === "task_token_exchange"
        ) {
          return jsonRpcError(
            rpcId,
            -32003,
            `DPoP ephemeral task token cannot invoke '${toolName}'.`,
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        if (
          typeof callArgs?.room_id === "string" &&
          callArgs.room_id.trim() !== "" &&
          callArgs.room_id.trim() !== binding.roomId
        ) {
          return jsonRpcError(
            rpcId,
            -32003,
            "DPoP ephemeral task token is strictly scoped to its bound room.",
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        if (
          typeof callArgs?.task_id === "string" &&
          callArgs.task_id.trim() !== "" &&
          callArgs.task_id.trim() !== binding.taskId
        ) {
          return jsonRpcError(
            rpcId,
            -32003,
            "DPoP ephemeral task token is strictly scoped to its bound task.",
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        const candArg =
          callArgs?.candidate &&
          typeof callArgs.candidate === "object" &&
          !Array.isArray(callArgs.candidate)
            ? (callArgs.candidate as Record<string, unknown>)
            : null;
        if (
          typeof candArg?.task_id === "string" &&
          candArg.task_id.trim() !== "" &&
          candArg.task_id.trim() !== binding.taskId
        ) {
          return jsonRpcError(
            rpcId,
            -32003,
            "DPoP ephemeral task token is strictly scoped to its bound task.",
            403,
            { code: "SCOPE_ATTENUATED_DENIED" },
          );
        }
        if (
          (toolName === "artifact_download" ||
            toolName === "review_submit" ||
            toolName === "artifact_status" ||
            toolName === "artifact_submit" ||
            toolName === "artifact_upload") &&
          typeof callArgs?.artifact_id === "string" &&
          callArgs.artifact_id.trim() !== ""
        ) {
          const artId = callArgs.artifact_id.trim();
          if (isId(artId, "art")) {
            const artRow = await c.env.DB.prepare(
              `SELECT room_id, task_id FROM artifacts WHERE org_id = ? AND id = ? LIMIT 1`,
            )
              .bind(employee.orgId, artId)
              .first<{ room_id: string; task_id: string | null }>();
            if (
              !artRow ||
              artRow.room_id !== binding.roomId ||
              (artRow.task_id !== null && artRow.task_id !== binding.taskId)
            ) {
              return jsonRpcError(
                rpcId,
                -32003,
                "DPoP ephemeral task token is strictly scoped to artifacts in its bound room and task.",
                403,
                { code: "SCOPE_ATTENUATED_DENIED" },
              );
            }
          }
        }
        if (
          (toolName === "lease_renew" || toolName === "lease_release") &&
          typeof callArgs?.lease_id === "string" &&
          callArgs.lease_id.trim() !== ""
        ) {
          const leaseId = callArgs.lease_id.trim();
          if (isId(leaseId, "lse")) {
            let leaseRoomId: string | null = null;
            let leaseTaskId: string | null = null;
            try {
              const doLeases = await c.env.TASK.getByName(`tasks:${employee.orgId}`).listLeases({
                orgId: employee.orgId,
                employeeId: employee.employeeId,
                roomId: null,
                onlyMine: true,
              });
              if (doLeases.decision === "ALLOW") {
                const matched = doLeases.leases.find((l) => l.leaseId === leaseId);
                if (matched) {
                  leaseRoomId = matched.roomId ?? null;
                  leaseTaskId = matched.taskId;
                }
              }
            } catch {
              // Fallback to D1 leases projection below.
            }
            if (leaseTaskId === null) {
              const d1Lease = await c.env.DB.prepare(
                `SELECT room_id, task_id FROM leases WHERE org_id = ? AND id = ? LIMIT 1`,
              )
                .bind(employee.orgId, leaseId)
                .first<{ room_id: string | null; task_id: string }>();
              if (d1Lease) {
                leaseRoomId = d1Lease.room_id;
                leaseTaskId = d1Lease.task_id;
              }
            }
            if (
              leaseTaskId === null ||
              leaseTaskId !== binding.taskId ||
              (leaseRoomId !== null && leaseRoomId !== binding.roomId)
            ) {
              return jsonRpcError(
                rpcId,
                -32003,
                "DPoP ephemeral task token is strictly scoped to leases on its bound room and task.",
                403,
                { code: "SCOPE_ATTENUATED_DENIED" },
              );
            }
          }
        }
        const rawPaths = [
          ...(Array.isArray(callArgs?.target_paths) ? callArgs.target_paths : []),
          ...(Array.isArray(callArgs?.paths) ? callArgs.paths : []),
          ...(Array.isArray(callArgs?.changed_paths) ? callArgs.changed_paths : []),
        ];
        const cleanedPaths: string[] = [];
        for (const p of rawPaths) {
          if (typeof p !== "string") {
            return jsonRpcError(
              rpcId,
              -32003,
              "Invalid path entry for DPoP token lease glob enforcement.",
              403,
              { code: "SCOPE_ATTENUATED_DENIED" },
            );
          }
          const trimmed = p.trim();
          if (
            !isChangedPath(trimmed) ||
            binding.leaseGlobs.length === 0 ||
            !pathCoveredByGlobs(trimmed, binding.leaseGlobs)
          ) {
            return jsonRpcError(
              rpcId,
              -32003,
              `Path '${redactSecrets(trimmed)}' is outside the DPoP token's bound lease globs.`,
              403,
              { code: "SCOPE_ATTENUATED_DENIED" },
            );
          }
          cleanedPaths.push(trimmed);
        }
        if (cleanedPaths.length > 0) {
          const livePathCheck = await tryResolveDpopTaskTokenPrincipal(c.env, c.req.raw, {
            targetPaths: cleanedPaths,
          });
          if (livePathCheck && livePathCheck.decision !== "ALLOW") {
            return jsonRpcError(rpcId, -32003, livePathCheck.message, 403, {
              code: livePathCheck.reason,
            });
          }
        }
      }

      // Hard-enforce gateway_tokens.room_id across all MCP tool calls.
      if (employee && (employee.roomId || employee.dpopBinding?.roomId) && callArgs) {
        const pinnedRoomId = employee.dpopBinding?.roomId ?? employee.roomId!;
        if (typeof callArgs.room_id === "string" && callArgs.room_id.trim() !== "") {
          const roomScope = assertTokenRoomScope(pinnedRoomId, callArgs.room_id);
          if (!roomScope.ok) {
            return jsonRpcError(rpcId, -32003, roomScope.message, roomScope.status, {
              code: roomScope.code,
            });
          }
        }
        const candArg =
          callArgs.candidate &&
          typeof callArgs.candidate === "object" &&
          !Array.isArray(callArgs.candidate)
            ? (callArgs.candidate as Record<string, unknown>)
            : null;
        const taskIdsToCheck = [callArgs.task_id, candArg?.task_id].filter(
          (v): v is string => typeof v === "string" && isId(v.trim(), "task"),
        );
        for (const rawTaskId of taskIdsToCheck) {
          const taskRow = await c.env.DB.prepare(
            `SELECT room_id FROM tasks WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, rawTaskId.trim())
            .first<{ room_id: string | null }>();
          if (!taskRow) {
            return jsonRpcError(rpcId, -32004, "Task was not found.", 404, {
              code: "NOT_FOUND",
            });
          }
          if (taskRow.room_id === null) {
            return jsonRpcError(
              rpcId,
              -32003,
              "Token is scoped to a specific room and cannot access org-wide tasks.",
              403,
              { code: "TOKEN_ROOM_SCOPE_MISMATCH" },
            );
          }
          const taskScope = assertTokenRoomScope(pinnedRoomId, taskRow.room_id);
          if (!taskScope.ok) {
            return jsonRpcError(rpcId, -32003, taskScope.message, taskScope.status, {
              code: taskScope.code,
            });
          }
        }
        const artifactIdsToCheck: string[] = [];
        if (typeof callArgs.artifact_id === "string" && isId(callArgs.artifact_id.trim(), "art")) {
          artifactIdsToCheck.push(callArgs.artifact_id.trim());
        }
        if (Array.isArray(callArgs.attachments)) {
          for (const item of callArgs.attachments) {
            if (item && typeof item === "object" && !Array.isArray(item)) {
              const aid = (item as Record<string, unknown>).artifact_id;
              if (typeof aid === "string" && isId(aid.trim(), "art")) {
                artifactIdsToCheck.push(aid.trim());
              }
            }
          }
        }
        for (const artId of artifactIdsToCheck) {
          const artRow = await c.env.DB.prepare(
            `SELECT room_id FROM artifacts WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, artId)
            .first<{ room_id: string }>();
          if (!artRow) {
            return jsonRpcError(rpcId, -32004, "Artifact was not found.", 404, {
              code: "NOT_FOUND",
            });
          }
          const artScope = assertTokenRoomScope(pinnedRoomId, artRow.room_id);
          if (!artScope.ok) {
            return jsonRpcError(rpcId, -32003, artScope.message, artScope.status, {
              code: artScope.code,
            });
          }
        }
        if (typeof callArgs.lease_id === "string" && isId(callArgs.lease_id.trim(), "lse")) {
          const leaseId = callArgs.lease_id.trim();
          let leaseRoomId: string | null = null;
          const d1Lease = await c.env.DB.prepare(
            `SELECT room_id FROM leases WHERE org_id = ? AND id = ? LIMIT 1`,
          )
            .bind(employee.orgId, leaseId)
            .first<{ room_id: string | null }>();
          if (d1Lease) {
            leaseRoomId = d1Lease.room_id;
          } else {
            try {
              const doLeases = await c.env.TASK.getByName(`tasks:${employee.orgId}`).listLeases({
                orgId: employee.orgId,
                employeeId: employee.employeeId,
                roomId: null,
                onlyMine: true,
              });
              if (doLeases.decision === "ALLOW") {
                leaseRoomId = doLeases.leases.find((l) => l.leaseId === leaseId)?.roomId ?? null;
              }
            } catch {
              // Ignore DO fallback lookup error; handler enforces ownership.
            }
          }
          if (leaseRoomId === null) {
            return jsonRpcError(rpcId, -32004, "Lease was not found.", 404, {
              code: "NOT_FOUND",
            });
          }
          const leaseScope = assertTokenRoomScope(pinnedRoomId, leaseRoomId);
          if (!leaseScope.ok) {
            return jsonRpcError(rpcId, -32003, leaseScope.message, leaseScope.status, {
              code: leaseScope.code,
            });
          }
        }
      }

      const w2MemorySearchTool =
        toolName === "room_memory_search" && isUltraFlagEnabled(c.env, "W2_MEMORY_SEARCH_ENABLED");
      const v9GlassBoxTool =
        (toolName === "room_emit_activity" || toolName === "room_request_input") &&
        isUltraFlagEnabled(c.env, "V9_GLASSBOX_STREAM_ENABLED");
      const v10MeshTool =
        toolName !== null &&
        Object.hasOwn(V10_PROTOCOL_MESH_MCP_TOOL_REQUIREMENTS, toolName) &&
        v10MeshEnabled;
      const allowed = permittedToolsFor(employee);
      const w2Allowed =
        w2MemorySearchTool &&
        employee !== null &&
        W2_MCP_TOOL_REQUIREMENTS.room_memory_search!.permissions.every((p) =>
          employee.permissions.has(p),
        );
      const v9GlassBoxAllowed =
        v9GlassBoxTool &&
        employee !== null &&
        (V9_GLASSBOX_MCP_TOOL_REQUIREMENTS[toolName!]?.permissions.every((p) =>
          employee.permissions.has(p),
        ) ??
          false);
      const v10MeshReq = v10MeshTool
        ? V10_PROTOCOL_MESH_MCP_TOOL_REQUIREMENTS[toolName!]
        : undefined;
      const v10MeshAllowed =
        v10MeshTool &&
        employee !== null &&
        v10MeshReq !== undefined &&
        (v10MeshReq.kind === "none" ||
          (v10MeshReq.kind === "all" &&
            v10MeshReq.permissions.every((p) => employee.permissions.has(p))) ||
          (v10MeshReq.kind === "any" &&
            v10MeshReq.permissions.some((p) => employee.permissions.has(p)))) &&
        (toolName !== "finops_route_model" ||
          callArgs?.commit === false ||
          employee.permissions.has("room.message.send"));
      if (
        employee?.authKind === "gateway_token" &&
        toolName &&
        ((ALL_MCP_TOOLS.has(toolName) &&
          toolName !== "room_join" &&
          (!allowed.has(toolName) ||
            !(await gatewayActionAllowed(c.env, employee, toolName, params?.arguments)))) ||
          (w2MemorySearchTool && !w2Allowed) ||
          (v9GlassBoxTool && !v9GlassBoxAllowed) ||
          (v10MeshTool && !v10MeshAllowed))
      ) {
        const denyCode = employee.dpopBinding ? "SCOPE_ATTENUATED_DENIED" : "insufficient_scope";
        const response = jsonRpcError(rpcId, -32003, denyCode, 403, {
          code: denyCode,
        });
        response.headers.set(
          "www-authenticate",
          employee.dpopBinding
            ? 'DPoP error="insufficient_scope"'
            : 'Bearer error="insufficient_scope"',
        );
        return response;
      }
      if (employee) {
        const flags = await controls(c.env.DB, employee.orgId, c.env);
        if (
          flags.locked ||
          (!flags.memory &&
            [
              "room_note",
              "room_context",
              ...(w2MemorySearchTool ? ["room_memory_search"] : []),
            ].includes(toolName ?? "")) ||
          (!flags.dag && toolName === "task_plan")
        ) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpcId,
              result: toolErr("FORBIDDEN", "This operation is unavailable."),
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
      }
      if (
        (toolName && ALL_MCP_TOOLS.has(toolName) && !allowed.has(toolName)) ||
        (w2MemorySearchTool && !w2Allowed) ||
        (v9GlassBoxTool && !v9GlassBoxAllowed) ||
        (v10MeshTool && !v10MeshAllowed)
      ) {
        const denial = employee
          ? forbiddenToolCallError(toolName!)
          : toolErr("NOT_AUTHENTICATED", `A valid session is required to call ${toolName}.`);
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: denial }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (
        toolName === "room_join" &&
        !isUltraFlagEnabled(c.env, "V11_KNOCK_PAIR_ENABLED") &&
        enforcementEnabled(c.env)
      ) {
        const rawCode = typeof callArgs?.join_code === "string" ? callArgs.join_code : "";
        if (HEX_64_RE.test(rawCode)) {
          const join = await c.env.DB.prepare(
            `SELECT org_id, employee_id FROM join_codes
             WHERE code_hash = ? AND status = 'active' AND used_at IS NULL
               AND revoked_at IS NULL AND expires_at > ?`,
          )
            .bind(await sha256Hex(rawCode), new Date().toISOString())
            .first<{ org_id: string; employee_id: string }>();
          if (join) {
            const joinPolicy = await controls(c.env.DB, join.org_id, c.env);
            if (!joinPolicy.locked && joinPolicy.signup) {
              const agentCheck = await assertEntitlement(c.env, join.org_id, {
                kind: "agents",
                excludeEmployeeId: join.employee_id,
              });
              if (!agentCheck.ok) {
                return new Response(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpcId,
                    ...denialBody(c.get("requestId") ?? "", agentCheck.denial),
                  }),
                  {
                    status: 402,
                    headers: {
                      "content-type": "application/json; charset=UTF-8",
                      "cache-control": "no-store",
                    },
                  },
                );
              }
            }
          }
        }
      }
      if (
        employee &&
        toolName &&
        (ALL_MCP_TOOLS.has(toolName) || w2MemorySearchTool || v9GlassBoxTool || v10MeshTool)
      ) {
        if (["room_note", "room_context", "room_memory_search"].includes(toolName)) {
          const locked = await checkFeature(c.env, employee.orgId, "room_memory");
          if (locked) {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpcId,
                result: toolErr("FORBIDDEN", "Room memory is not included in the workspace plan."),
              }),
              { headers: { "content-type": "application/json" } },
            );
          }
        }
        // B3: active MCP tool calls are metered per workspace and period; idle/lifecycle tools
        // and in-flight task transitions (task_update/task_handoff) are exempt.
        if (
          ![
            "room_whoami",
            "room_leave",
            "session_end",
            "room_wait",
            "room_ack",
            "room_heartbeat",
            "room_emit_activity",
            "kumiro_identity",
            "room_get_elicitation",
            "task_update",
            "task_handoff",
          ].includes(toolName)
        ) {
          const metered = await assertEntitlement(c.env, employee.orgId, {
            kind: "tool_calls",
            consume: true,
          });
          if (!metered.ok) {
            const payload = denialBody(c.get("requestId") ?? "", metered.denial);
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpcId,
                error: {
                  ...payload.error,
                  rpc_code: -32029,
                  data: {
                    ...payload.error.details,
                    code: "PLAN_LIMIT_REACHED",
                    plan: metered.denial.plan_code,
                    used: metered.denial.used,
                    ...(metered.denial.reset_at ? { reset_at: metered.denial.reset_at } : {}),
                  },
                },
              }),
              {
                status: 402,
                headers: {
                  "content-type": "application/json; charset=UTF-8",
                  "cache-control": "no-store",
                },
              },
            );
          }
        }
      }
    }

    const forwardHeaders = new Headers(c.req.raw.headers);
    if (isModernV10Bridge) {
      // Translate 2026-07-28 header for the legacy SDK transport and restore on response.
      forwardHeaders.set("mcp-protocol-version", "2025-11-25");
    }
    const accept = forwardHeaders.get("accept");
    if (
      !accept ||
      accept.includes("*/*") ||
      (accept.includes("application/json") && !accept.includes("text/event-stream"))
    ) {
      forwardHeaders.set("accept", "application/json, text/event-stream");
    }
    if (!forwardHeaders.get("content-type")) {
      forwardHeaders.set("content-type", "application/json");
    }

    const reqAbort = new AbortController();
    const rawSig = c.req.raw.signal;
    const onRawAbort = () => reqAbort.abort();
    if (rawSig.aborted) reqAbort.abort();
    else rawSig.addEventListener("abort", onRawAbort, { once: true });

    const sdkRequest = new Request(c.req.url, {
      method: "POST",
      headers: forwardHeaders,
      signal: reqAbort.signal,
    });

    const server = buildMcpServer(
      c.env,
      employee,
      c.req.url,
      githubClientFactory,
      c.req.header("cf-connecting-ip"),
      reqAbort.signal,
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    transport.onclose = () => reqAbort.abort();
    await server.connect(transport);

    try {
      const sdkRes = await transport.handleRequest(sdkRequest, { parsedBody: rpc });
      if (!isModernV10Bridge) {
        return sdkRes;
      }
      const resHeaders = new Headers(sdkRes.headers);
      resHeaders.set("mcp-protocol-version", MODERN_MCP_REVISION);
      resHeaders.set("cache-control", "no-store");
      resHeaders.set("x-content-type-options", "nosniff");
      const ct = (resHeaders.get("content-type") ?? "").toLowerCase();
      if (ct.includes("application/json")) {
        const text = await sdkRes.text();
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed && typeof parsed.result === "object" && parsed.result !== null) {
            parsed.result = {
              resultType: "complete",
              ...(parsed.result as Record<string, unknown>),
            };
          }
          return new Response(JSON.stringify(parsed), {
            status: sdkRes.status,
            headers: resHeaders,
          });
        } catch {
          return new Response(text, { status: sdkRes.status, headers: resHeaders });
        }
      }
      return new Response(sdkRes.body, { status: sdkRes.status, headers: resHeaders });
    } finally {
      rawSig.removeEventListener("abort", onRawAbort);
      reqAbort.abort();
      await transport.close();
      await server.close();
    }
  });
}
