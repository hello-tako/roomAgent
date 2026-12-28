import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { githubPrRepo, isGithubPrUrl, isId, sha256Hex, type WorkKind } from "@ai-company/domain";
import { GitHubClientError, isGitHubConfigured, type GitHubClient } from "../github-client";
import { fetchGitHubPullRequestDiff, GitHubPullRequestError } from "../github-pull-request";
import { mapArtifactDeny, mapTaskDeny } from "./errors";
import { ALL_MCP_TOOLS, describeToolAccess } from "./permissions";
import { toolErr, toolOk } from "./results";
import { IDEMPOTENCY_RE, sessionArgSchema } from "./schemas";
import { isAuthenticatedEmployee, verifyEmployeeScope, type AuthenticatedEmployee } from "./scope";

export type GitHubClientFactory = (env: Env) => GitHubClient;

export function registerArtifactSubmitTool(
  server: McpServer,
  env: Env,
  employee: AuthenticatedEmployee | null,
  githubClientFactory: GitHubClientFactory,
): void {
  if (ALL_MCP_TOOLS.has("artifact_submit")) {
    server.registerTool(
      "artifact_submit",
      {
        description: describeToolAccess(
          "artifact_submit",
          "Submit a file artifact or GitHub PR using task_id, kind='github_pr', pr_url, summary, and idempotency_key. The server reads the real GitHub diff and checks the task lease; changed_paths is informational only. GitHub errors include GITHUB_NOT_CONFIGURED, GITHUB_INVALID_INPUT, GITHUB_APP_KEY_INVALID, GITHUB_APP_AUTH_FAILED, GITHUB_API_ERROR, GITHUB_RATE_LIMITED, GITHUB_TIMEOUT, GITHUB_NETWORK_ERROR, REPO_NOT_LINKED, PR_TOO_LARGE, PR_EMPTY, FORK_PR_UNSUPPORTED, LEASE_SCOPE_VIOLATION, and PR_ALREADY_TRACKED.",
        ),
        inputSchema: {
          ...sessionArgSchema,
          task_id: z.string().min(1),
          kind: z.enum(["file", "github_pr"]),
          artifact_id: z.string().min(1).optional(),
          version: z.number().int().min(1).optional(),
          pr_url: z.string().min(1).optional(),
          changed_paths: z
            .array(z.string().min(1).max(200))
            .max(200)
            .optional()
            .describe(
              "Agent-reported paths for reference only; the server verifies the GitHub diff.",
            ),
          summary: z.string().trim().min(1).max(1000),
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
        const createScopeCheck = await verifyEmployeeScope(env, employee, "artifact.create");
        if (!createScopeCheck.ok) {
          return toolErr(createScopeCheck.code, createScopeCheck.message);
        }

        if (args.kind === "github_pr") {
          if (!args.pr_url || !isGithubPrUrl(args.pr_url)) {
            return toolErr(
              "VALIDATION",
              "pr_url must match https://github.com/{owner}/{repo}/pull/{number}.",
            );
          }
          const repo = githubPrRepo(args.pr_url);
          if (!repo) {
            return toolErr("VALIDATION", "Could not parse owner/repo from pr_url.");
          }
          if (args.artifact_id !== undefined && !isId(args.artifact_id, "art")) {
            return toolErr("VALIDATION", "artifact_id is not valid.");
          }
          const node = await env.DB.prepare(
            "SELECT work_kind FROM task_plan_nodes WHERE org_id=? AND task_id=?",
          )
            .bind(employee.orgId, args.task_id)
            .first<{ work_kind: WorkKind | null }>();
          if (node?.work_kind && node.work_kind !== "coding")
            return toolErr("TASK_STATE", "This task expects a file artifact, not a pull request.");
          if (!isGitHubConfigured(env)) {
            return toolErr("GITHUB_NOT_CONFIGURED", "GitHub App features are not configured.");
          }
          const pullRequestNumber = Number(/\/pull\/(\d+)$/.exec(args.pr_url)?.[1]);
          if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1) {
            return toolErr("VALIDATION", "Pull request number is not valid.");
          }
          const taskRow = await env.DB.prepare(
            `SELECT room_id FROM tasks WHERE org_id = ? AND id = ?`,
          )
            .bind(employee.orgId, args.task_id)
            .first<{ room_id: string | null }>();
          if (!taskRow || !taskRow.room_id) {
            return toolErr("NOT_FOUND", "Task was not found or has no room.");
          }
          const linkedRepo = await env.DB.prepare(
            `SELECT r.installation_id
             FROM org_repos r
             JOIN github_installations i
               ON i.org_id = r.org_id AND i.installation_id = r.installation_id
             WHERE r.org_id = ? AND r.repo_full_name = ? AND i.revoked_at IS NULL`,
          )
            .bind(employee.orgId, repo)
            .first<{ installation_id: string }>();
          if (!linkedRepo) {
            return toolErr("REPO_NOT_LINKED", "Repository is not linked to this organization.");
          }

          let diff;
          try {
            diff = await fetchGitHubPullRequestDiff(
              githubClientFactory(env),
              linkedRepo.installation_id,
              repo,
              pullRequestNumber,
            );
          } catch (error) {
            if (error instanceof GitHubClientError || error instanceof GitHubPullRequestError) {
              return toolErr(error.code, error.message);
            }
            return toolErr("GITHUB_API_ERROR", "GitHub pull request could not be verified.");
          }
          if (diff.fileCount === 0 || diff.changedPaths.length === 0) {
            return toolErr("PR_EMPTY", "Pull request has no changed files.");
          }

          const coverage = await env.TASK.getByName(
            `tasks:${employee.orgId}`,
          ).checkPathsCoveredByLease({
            orgId: employee.orgId,
            employeeId: employee.employeeId,
            taskId: args.task_id,
            repo,
            changedPaths: diff.changedPaths,
          });
          if (coverage.decision !== "ALLOW" && coverage.reason !== "LEASE_CONFLICT") {
            const mapped = mapTaskDeny(coverage.reason);
            return toolErr(mapped.code, mapped.message);
          }
          const leaseCheck = coverage.decision === "ALLOW" ? "ok" : "violation";
          const violationPaths = coverage.decision === "ALLOW" ? [] : coverage.uncoveredPaths;
          const violationPathSummary = {
            paths: violationPaths.slice(0, 50),
            total: violationPaths.length,
          };
          const existingTracked = await env.DB.prepare(
            `SELECT s.artifact_id, COALESCE(s.org_id, a.org_id) AS tracked_org_id, a.task_id, a.creator_type, a.creator_id
             FROM artifact_github_state s
             LEFT JOIN artifacts a ON a.id = s.artifact_id
             WHERE s.repo_full_name = ? AND s.pr_number = ?
             LIMIT 1`,
          )
            .bind(repo, pullRequestNumber)
            .first<{
              artifact_id: string;
              tracked_org_id: string | null;
              task_id: string | null;
              creator_type: string | null;
              creator_id: string | null;
            }>();
          if (
            existingTracked &&
            (existingTracked.tracked_org_id !== employee.orgId ||
              existingTracked.task_id !== args.task_id ||
              existingTracked.creator_type !== "employee" ||
              existingTracked.creator_id !== employee.employeeId ||
              (args.artifact_id !== undefined && args.artifact_id !== existingTracked.artifact_id))
          ) {
            return toolErr(
              "PR_ALREADY_TRACKED",
              "Pull request is already tracked by another artifact.",
            );
          }
          const targetArtifactId = existingTracked?.artifact_id ?? args.artifact_id ?? null;
          if (targetArtifactId && !existingTracked) {
            const targetArtifact = await env.DB.prepare(
              `SELECT task_id, creator_type, creator_id FROM artifacts WHERE org_id = ? AND id = ?`,
            )
              .bind(employee.orgId, targetArtifactId)
              .first<{ task_id: string | null; creator_type: string; creator_id: string }>();
            if (
              !targetArtifact ||
              targetArtifact.task_id !== args.task_id ||
              targetArtifact.creator_type !== "employee" ||
              targetArtifact.creator_id !== employee.employeeId
            ) {
              return toolErr(
                "PR_ALREADY_TRACKED",
                "Artifact does not belong to this task submission.",
              );
            }
          }
          const prPayload = JSON.stringify({
            kind: "github_pr",
            pr_url: args.pr_url,
            repo,
            pr_number: pullRequestNumber,
            head_sha: diff.headSha,
            changed_paths: diff.changedPaths,
            claimed_changed_paths: args.changed_paths ?? [],
            file_count: diff.fileCount,
            summary: args.summary,
          });
          const prBytes = new TextEncoder().encode(prPayload);
          let binary = "";
          for (const byte of prBytes) {
            binary += String.fromCharCode(byte);
          }
          const bodyBase64 = btoa(binary);
          const checksum = await sha256Hex(prPayload);
          const stored = await env.ARTIFACT.getByName(`artifacts:${employee.orgId}`).put({
            orgId: employee.orgId,
            actorType: "employee",
            actorId: employee.employeeId,
            idempotencyKey: `${args.idempotency_key.slice(0, 74)}_pr`,
            roomId: targetArtifactId ? null : taskRow.room_id,
            artifactId: targetArtifactId,
            taskId: args.task_id,
            mediaType: "application/json",
            filename: "github-pr.json",
            checksum,
            bodyBase64,
          });
          if (stored.decision !== "ALLOW" || !stored.artifactId || stored.version === null) {
            const mapped = mapArtifactDeny(stored.reason);
            return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
          }
          try {
            await env.DB.prepare(
              `INSERT INTO artifact_github_state
                 (artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state, review_state,
                  mergeable, lease_check, violation_paths_json, updated_at)
               VALUES (?, ?, ?, ?, ?, 'pending', 'unknown', ?, ?, ?, ?)
               ON CONFLICT(org_id, repo_full_name, pr_number) DO UPDATE SET
                 head_sha = excluded.head_sha,
                 ci_state = 'pending',
                 mergeable = excluded.mergeable,
                 lease_check = excluded.lease_check,
                 violation_paths_json = excluded.violation_paths_json,
                 updated_at = excluded.updated_at
               WHERE artifact_github_state.artifact_id = excluded.artifact_id`,
            )
              .bind(
                stored.artifactId,
                employee.orgId,
                repo,
                pullRequestNumber,
                diff.headSha,
                diff.mergeable === null ? null : Number(diff.mergeable),
                leaseCheck,
                JSON.stringify(violationPathSummary),
                new Date().toISOString(),
              )
              .run();
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            if (/UNIQUE constraint failed/i.test(detail)) {
              return toolErr(
                "PR_ALREADY_TRACKED",
                "Pull request is already tracked by another artifact.",
              );
            }
            throw error;
          }
          const trackedAfter = await env.DB.prepare(
            `SELECT artifact_id FROM artifact_github_state WHERE org_id = ? AND repo_full_name = ? AND pr_number = ?`,
          )
            .bind(employee.orgId, repo, pullRequestNumber)
            .first<{ artifact_id: string }>();
          if (!trackedAfter || trackedAfter.artifact_id !== stored.artifactId) {
            return toolErr(
              "PR_ALREADY_TRACKED",
              "Pull request is already tracked by another artifact.",
            );
          }
          if (leaseCheck === "violation") {
            await env.AGENT.getByName(
              `agent:${employee.orgId}:${employee.employeeId}`,
            ).recordOutcome({
              orgId: employee.orgId,
              employeeId: employee.employeeId,
              outcome: "failure",
              eventKey: `lease:${stored.artifactId}:${diff.headSha}`,
            });
            return toolErr(
              "LEASE_SCOPE_VIOLATION",
              "Pull request changes files outside the submitter's lease for this task.",
              undefined,
              {
                artifact_id: stored.artifactId,
                head_sha: diff.headSha,
                violation_paths: violationPathSummary.paths,
                total_violation_paths: violationPathSummary.total,
              },
            );
          }
          const submitted = await env.TASK.getByName(`tasks:${employee.orgId}`).execute({
            orgId: employee.orgId,
            actorType: "employee",
            actorId: employee.employeeId,
            idempotencyKey: args.idempotency_key,
            submittedHandoff: {
              kind: "github_pr",
              artifact_id: stored.artifactId,
              version: stored.version,
              sha256: checksum,
              prHead: diff.headSha,
            },
            command: "submit",
            taskId: args.task_id,
            assigneeId: null,
            title: null,
            objective: null,
            roomId: null,
            dependsOn: [],
          });
          if (submitted.decision !== "ALLOW") {
            const mapped = mapTaskDeny(submitted.reason);
            return toolErr(mapped.code, mapped.message);
          }
          return toolOk({
            task_id: submitted.taskId,
            state: submitted.state,
            kind: "github_pr",
            artifact_id: stored.artifactId,
            version: stored.version,
            pr_url: args.pr_url,
            repo,
            pr_number: pullRequestNumber,
            head_sha: diff.headSha,
            changed_paths: diff.changedPaths,
            claimed_changed_paths: args.changed_paths ?? [],
            file_count: diff.fileCount,
            summary: args.summary,
            duplicate: submitted.duplicate,
          });
        }

        if (!args.artifact_id || !isId(args.artifact_id, "art") || args.version === undefined) {
          return toolErr("VALIDATION", "artifact_id and version are required when kind is 'file'.");
        }
        const checked = await env.ARTIFACT.getByName(`artifacts:${employee.orgId}`).read({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          artifactId: args.artifact_id,
          version: args.version,
          metadataOnly: true,
        });
        if (checked.decision !== "ALLOW") {
          const mapped = mapArtifactDeny(checked.reason);
          return toolErr(mapped.code, mapped.message, undefined, { reason: mapped.reason });
        }
        const submitted = await env.TASK.getByName(`tasks:${employee.orgId}`).execute({
          orgId: employee.orgId,
          actorType: "employee",
          actorId: employee.employeeId,
          idempotencyKey: args.idempotency_key,
          submittedHandoff: {
            kind: "file",
            artifact_id: args.artifact_id,
            version: args.version,
            sha256: checked.sha256 ?? "",
          },
          command: "submit",
          taskId: args.task_id,
          assigneeId: null,
          title: null,
          objective: null,
          roomId: null,
          dependsOn: [],
        });
        if (submitted.decision !== "ALLOW") {
          const mapped = mapTaskDeny(submitted.reason);
          return toolErr(mapped.code, mapped.message);
        }
        return toolOk({
          task_id: submitted.taskId,
          state: submitted.state,
          kind: "file",
          artifact_id: args.artifact_id,
          version: args.version,
          summary: args.summary,
          duplicate: submitted.duplicate,
        });
      },
    );
  }
}
