import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isId } from "@ai-company/domain";
import { z } from "zod";
import { registerArtifactSubmitTool, type GitHubClientFactory } from "./tools-artifact-submit";
import { mapArtifactDeny } from "./errors";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { IDEMPOTENCY_RE, sessionArgSchema } from "./schemas";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";

export function registerArtifactReadReviewTools(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
  requestUrl: string,
  githubClientFactory: GitHubClientFactory,
): void {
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
}
