import { createId, isId, normalizeRepoSlug } from "@ai-company/domain";
import type { RoomDO } from "@ai-company/room";
import type { Context, Hono } from "hono";
import { getPullRequestCiState } from "./github-ci";
import {
  GitHubClient,
  GitHubClientError,
  isGitHubConfigured,
  type GitHubAppEnvironment,
} from "./github-client";
import { fetchGitHubPullRequestDiff, GitHubPullRequestError } from "./github-pull-request";
import { checkFeature, denialBody } from "./entitlements";
import { extractCookieSessionToken, resolveHttpPrincipal } from "./http-principal";
import { limitedBody } from "./platform-control";
import { managedRoomActionDetailed, ownerNeedsApprover } from "./room-approvals";
import { isV7GatewayEnabled } from "./v7-flag";
import {
  hasRedeemedWebAuthnMergeReceipt,
  isWebAuthnMergePolicyEnabled,
  precheckWebAuthnStepUpIfRequired,
  verifyAndRedeemWebAuthnStepUpIfRequired,
} from "./v9-webauthn-stepup";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type GitHubClientFactory = (env: GitHubAppEnvironment) => GitHubClient;
type Actor = { actorType: "human" | "employee"; actorId: string };
type CiState = "pending" | "success" | "failure" | "unknown";

interface GitHubArtifactRow {
  artifact_id: string;
  org_id: string;
  task_id: string | null;
  room_id: string;
  creator_type: string;
  creator_id: string;
  canonical_version: number;
  repo_full_name: string;
  pr_number: number;
  head_sha: string;
  ci_state: CiState;
  review_state: string;
  mergeable: number | null;
  lease_check: "ok" | "violation" | "unchecked";
  violation_paths_json: string;
  installation_id: string;
}

const KEY = /^[A-Za-z0-9_-]{8,80}$/;
const SHA = /^[0-9a-f]{40}$/i;
const MAX_BODY = 2048;
const MERGE_ATTEMPT_STALE_MS = 60_000;

export function registerGitHubMergeRoutes(
  app: App,
  githubClientFactory: GitHubClientFactory = (env) => new GitHubClient(env),
): void {
  app.post("/orgs/:orgId/artifacts/:artifactId/approve-merge", (c) =>
    approveAndMerge(c, githubClientFactory),
  );
}

async function approveAndMerge(
  c: Ctx,
  githubClientFactory: GitHubClientFactory,
): Promise<Response> {
  const orgId = c.req.param("orgId");
  const artifactId = c.req.param("artifactId");
  if (!isId(orgId, "org") || !isId(artifactId, "art")) {
    return error(c, 404, "NOT_FOUND", "Artifact was not found.");
  }
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "artifact.approve",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
    c.req.raw,
  );
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    return error(
      c,
      principal.reason === "SESSION_INVALID" ? 401 : 403,
      principal.reason,
      "A valid approval session is required.",
    );
  }
  const featureDenial = await checkFeature(c.env, orgId, "approve_merge");
  if (featureDenial) {
    return c.json(denialBody(c.get("requestId"), featureDenial), 402);
  }

  const idempotencyKey = c.req.header("x-idempotency-key") ?? "";
  if (!KEY.test(idempotencyKey)) {
    return error(c, 400, "INVALID_INPUT", "Idempotency key is not valid.");
  }
  const body = await readBody(c);
  if (!body || !SHA.test(body.head_sha)) {
    return error(c, 400, "INVALID_INPUT", "head_sha must be a 40-character Git commit SHA.");
  }

  const artifact = await c.env.DB.prepare(
    `SELECT a.id AS artifact_id, a.org_id, a.task_id, a.room_id, a.creator_type, a.creator_id,
            a.canonical_version, s.repo_full_name, s.pr_number, s.head_sha, s.ci_state,
            s.review_state, s.mergeable, s.lease_check, s.violation_paths_json, r.installation_id
     FROM artifacts a
     JOIN artifact_github_state s ON s.artifact_id = a.id AND s.org_id = a.org_id
     JOIN org_repos r ON r.org_id = a.org_id AND r.repo_full_name = s.repo_full_name
     JOIN github_installations i
       ON i.org_id = r.org_id AND i.installation_id = r.installation_id
     WHERE a.org_id = ? AND a.id = ? AND i.revoked_at IS NULL`,
  )
    .bind(orgId, artifactId)
    .first<GitHubArtifactRow>();
  if (!artifact)
    return error(c, 404, "NOT_FOUND", "GitHub artifact was not found or is not linked.");

  const actorResult = await authorizeMergeActor(c, orgId, artifact, {
    actorType: principal.actorType,
    actorId: principal.actorId,
  });
  if (!("actor" in actorResult)) return actorResult.response;
  const actor = actorResult.actor;

  if (artifact.task_id) {
    const policy = await c.env.TASK.getByName(`tasks:${orgId}`).checkMergeCompletionPolicy({
      orgId,
      taskId: artifact.task_id,
      artifactId,
      actorType: actor.actorType,
      actorId: actor.actorId,
    });
    if (policy.decision !== "ALLOW") return blocked(c, [policy.reason]);
  }

  const bodyReceipt =
    typeof body.step_up_receipt === "string" && body.step_up_receipt.trim().length > 0
      ? body.step_up_receipt.trim()
      : null;
  const receiptToken = bodyReceipt ?? c.req.header("x-kumiro-stepup-receipt") ?? null;
  const hasReceiptToken = typeof receiptToken === "string" && receiptToken.trim().length > 0;

  if (
    actor.actorType === "employee" &&
    !isV7GatewayEnabled(c.env) &&
    (await isWebAuthnMergePolicyEnabled(c.env, orgId))
  ) {
    return error(
      c,
      403,
      "STEP_UP_WEBAUTHN_REQUIRED",
      "Hardware-backed WebAuthn passkey step-up verification by a human approver is required for merge.",
    );
  }

  if (actor.actorType === "human" && hasReceiptToken) {
    const precheck = await precheckWebAuthnStepUpIfRequired(c.env, {
      orgId,
      userId: actor.actorId,
      actionScope: "approve_merge",
      targetId: artifactId,
      payloadDigest: body.head_sha.toLowerCase(),
      receiptToken,
    });
    if (!precheck.ok) {
      return stepUpDenied(
        c,
        artifactId,
        body.head_sha.toLowerCase(),
        precheck.code,
        precheck.message,
        precheck.tx_digest_sha256,
      );
    }
  }

  if (!isGitHubConfigured(c.env)) {
    return error(c, 503, "GITHUB_NOT_CONFIGURED", "GitHub App integration is not configured.");
  }

  const previousAttempt = await c.env.DB.prepare(
    `SELECT state, head_sha, actor_type, actor_id, updated_at
     FROM github_merge_attempts WHERE org_id = ? AND artifact_id = ?`,
  )
    .bind(orgId, artifactId)
    .first<{
      state: "pending" | "merged";
      head_sha: string;
      actor_type: Actor["actorType"];
      actor_id: string;
      updated_at: string;
    }>();
  if (previousAttempt?.state === "merged") {
    const result = await finalizeLocalMerge(c, artifact, previousAttempt.head_sha, {
      actorType: previousAttempt.actor_type,
      actorId: previousAttempt.actor_id,
    });
    return mergeResponse(c, result, true);
  }

  let diff: Awaited<ReturnType<typeof fetchGitHubPullRequestDiff>>;
  let ciState: CiState;
  try {
    const client = githubClientFactory(c.env);
    [diff, ciState] = await Promise.all([
      fetchGitHubPullRequestDiff(
        client,
        artifact.installation_id,
        artifact.repo_full_name,
        artifact.pr_number,
      ),
      getPullRequestCiState(
        client,
        artifact.installation_id,
        artifact.repo_full_name,
        artifact.pr_number,
        artifact.head_sha,
      ),
    ]);
  } catch (cause) {
    if (cause instanceof GitHubClientError || cause instanceof GitHubPullRequestError) {
      return error(c, 502, cause.code, cause.message);
    }
    return error(c, 502, "GITHUB_API_ERROR", "GitHub pull request could not be verified.");
  }

  const repo = normalizeRepoSlug(artifact.repo_full_name);
  const coverage =
    artifact.task_id && artifact.creator_type === "employee"
      ? await c.env.TASK.getByName(`tasks:${orgId}`).checkPathsCoveredByLease({
          orgId,
          employeeId: artifact.creator_id,
          taskId: artifact.task_id,
          repo,
          changedPaths: diff.changedPaths,
        })
      : {
          decision: "DENY" as const,
          reason: "TASK_OR_SUBMITTER_REQUIRED",
          uncoveredPaths: diff.changedPaths,
          holders: [],
        };
  const leaseCheck =
    coverage.decision === "ALLOW"
      ? "ok"
      : coverage.reason === "LEASE_CONFLICT"
        ? "violation"
        : "unchecked";
  const violationPaths = coverage.decision === "ALLOW" ? [] : coverage.uncoveredPaths;
  const violationSummary = { paths: violationPaths.slice(0, 50), total: violationPaths.length };
  await c.env.DB.prepare(
    `UPDATE artifact_github_state
     SET head_sha = ?, ci_state = ?, mergeable = ?, lease_check = ?, violation_paths_json = ?, updated_at = ?
     WHERE org_id = ? AND artifact_id = ?`,
  )
    .bind(
      diff.headSha,
      ciState,
      diff.mergeable === null ? null : Number(diff.mergeable),
      leaseCheck,
      JSON.stringify(violationSummary),
      new Date().toISOString(),
      orgId,
      artifactId,
    )
    .run();

  const reasons: string[] = [];
  if (
    body.head_sha.toLowerCase() !== artifact.head_sha.toLowerCase() ||
    diff.headSha.toLowerCase() !== artifact.head_sha.toLowerCase()
  ) {
    reasons.push("HEAD_SHA_MISMATCH");
  }
  if (diff.merged === null) reasons.push("MERGE_STATE_UNKNOWN");
  if (diff.merged === true) {
    if (previousAttempt?.state === "pending") {
      const recoveryReasons: string[] = [];
      if (
        body.head_sha.toLowerCase() !== previousAttempt.head_sha.toLowerCase() ||
        artifact.head_sha.toLowerCase() !== previousAttempt.head_sha.toLowerCase() ||
        diff.headSha.toLowerCase() !== previousAttempt.head_sha.toLowerCase()
      ) {
        recoveryReasons.push("HEAD_SHA_MISMATCH");
      }
      if (recoveryReasons.length > 0) return blocked(c, [...new Set(recoveryReasons)]);
      const recovered = await markMerged(c, artifact, diff.headSha, actor);
      return mergeResponse(c, recovered, true);
    }
    return blocked(c, ["PULL_REQUEST_ALREADY_MERGED"]);
  }
  if (diff.changedPaths.length === 0) reasons.push("PR_EMPTY");
  if (coverage.decision !== "ALLOW")
    reasons.push(coverage.reason === "LEASE_CONFLICT" ? "LEASE_SCOPE_VIOLATION" : coverage.reason);
  if (ciState !== "success") reasons.push(`CI_${ciState.toUpperCase()}`);
  if (diff.mergeable !== true)
    reasons.push(diff.mergeable === false ? "NOT_MERGEABLE" : "MERGEABILITY_UNKNOWN");
  if (previousAttempt?.state === "pending") {
    const lastAttemptAt = Date.parse(previousAttempt.updated_at);
    const attemptIsStale =
      Number.isFinite(lastAttemptAt) && Date.now() - lastAttemptAt >= MERGE_ATTEMPT_STALE_MS;
    if (!attemptIsStale) reasons.push("MERGE_IN_PROGRESS");
    if (diff.headSha.toLowerCase() !== previousAttempt.head_sha.toLowerCase()) {
      reasons.push("HEAD_SHA_MISMATCH");
    }
  }
  if (reasons.length > 0) return blocked(c, [...new Set(reasons)]);

  const grantResult = await managedRoomActionDetailed(
    c.env,
    {
      orgId,
      roomId: artifact.room_id,
      actorId: actor.actorId,
      action: "merge",
      target: JSON.stringify([
        artifactId,
        artifact.canonical_version,
        artifact.installation_id,
        repo,
        artifact.pr_number,
        diff.headSha,
        "squash",
      ]),
    },
    actor.actorType === "human" &&
      (Boolean(c.req.header("authorization")?.startsWith("Bearer hum_")) ||
        (!c.req.header("authorization") &&
          Boolean(extractCookieSessionToken(c.req.header("cookie"))))),
  );
  if (grantResult.allowed === null) return error(c, 403, "FORBIDDEN", "Room membership required.");
  if (!grantResult.allowed) {
    if (
      actor.actorType === "human" &&
      (await ownerNeedsApprover(c.env, orgId, artifact.room_id, actor.actorId))
    )
      return c.json(
        {
          error: {
            code: "MERGE_BLOCKED",
            reasons: ["APPROVAL_REQUIRED", "NO_INDEPENDENT_APPROVER"],
            message:
              "Assign another active human member the room approver role, then ask them to approve this merge.",
          },
        },
        409,
      );
    return blocked(c, ["APPROVAL_REQUIRED"]);
  }

  const normalizedHeadSha = diff.headSha.toLowerCase();
  if (grantResult.consumedDecidedBy !== null) {
    if (actor.actorType === "human" && hasReceiptToken) {
      const stepUp = await verifyAndRedeemWebAuthnStepUpIfRequired(c.env, {
        orgId,
        userId: actor.actorId,
        actionScope: "approve_merge",
        targetId: artifactId,
        payloadDigest: normalizedHeadSha,
        receiptToken,
      });
      if (!stepUp.ok) {
        return stepUpDenied(
          c,
          artifactId,
          normalizedHeadSha,
          stepUp.code,
          stepUp.message,
          stepUp.tx_digest_sha256,
        );
      }
    } else if (await isWebAuthnMergePolicyEnabled(c.env, orgId)) {
      const approverSteppedUp = await hasRedeemedWebAuthnMergeReceipt(c.env, {
        orgId,
        userId: grantResult.consumedDecidedBy,
        targetId: artifactId,
        payloadDigest: normalizedHeadSha,
      });
      if (!approverSteppedUp) {
        return error(
          c,
          403,
          "STEP_UP_WEBAUTHN_REQUIRED",
          "Hardware-backed WebAuthn passkey step-up verification by a human approver is required for merge.",
        );
      }
    }
  } else if (actor.actorType === "employee") {
    if (await isWebAuthnMergePolicyEnabled(c.env, orgId)) {
      return error(
        c,
        403,
        "STEP_UP_WEBAUTHN_REQUIRED",
        "Hardware-backed WebAuthn passkey step-up verification by a human approver is required for merge.",
      );
    }
  } else {
    const stepUp = await verifyAndRedeemWebAuthnStepUpIfRequired(c.env, {
      orgId,
      userId: actor.actorId,
      actionScope: "approve_merge",
      targetId: artifactId,
      payloadDigest: normalizedHeadSha,
      receiptToken,
    });
    if (!stepUp.ok) {
      return stepUpDenied(
        c,
        artifactId,
        normalizedHeadSha,
        stepUp.code,
        stepUp.message,
        stepUp.tx_digest_sha256,
      );
    }
  }

  const now = new Date().toISOString();
  let reservationChanges: number;
  if (previousAttempt?.state === "pending") {
    const reservation = await c.env.DB.prepare(
      `UPDATE github_merge_attempts
       SET actor_type = ?, actor_id = ?, updated_at = ?
       WHERE org_id = ? AND artifact_id = ? AND state = 'pending' AND head_sha = ? AND updated_at = ?`,
    )
      .bind(
        actor.actorType,
        actor.actorId,
        now,
        orgId,
        artifactId,
        previousAttempt.head_sha,
        previousAttempt.updated_at,
      )
      .run();
    reservationChanges = reservation.meta.changes ?? 0;
  } else {
    const reservation = await c.env.DB.prepare(
      `INSERT INTO github_merge_attempts
         (artifact_id, org_id, task_id, repo_full_name, pr_number, head_sha, state,
          actor_type, actor_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
       ON CONFLICT(artifact_id) DO NOTHING`,
    )
      .bind(
        artifactId,
        orgId,
        artifact.task_id,
        repo,
        artifact.pr_number,
        diff.headSha,
        actor.actorType,
        actor.actorId,
        now,
        now,
      )
      .run();
    reservationChanges = reservation.meta.changes ?? 0;
  }
  if (reservationChanges !== 1) {
    const current = await c.env.DB.prepare(
      "SELECT state, head_sha, actor_type, actor_id FROM github_merge_attempts WHERE org_id = ? AND artifact_id = ?",
    )
      .bind(orgId, artifactId)
      .first<{
        state: "pending" | "merged";
        head_sha: string;
        actor_type: Actor["actorType"];
        actor_id: string;
      }>();
    if (current?.state === "merged") {
      return mergeResponse(
        c,
        await finalizeLocalMerge(c, artifact, current.head_sha, {
          actorType: current.actor_type,
          actorId: current.actor_id,
        }),
        true,
      );
    }
    return blocked(c, ["MERGE_IN_PROGRESS"]);
  }

  let mergeResponseFromGitHub: Response;
  const [owner, name] = repo.split("/");
  const client = githubClientFactory(c.env);
  const prPath = `/repos/${encodeURIComponent(owner ?? "")}/${encodeURIComponent(name ?? "")}/pulls/${artifact.pr_number}`;
  try {
    mergeResponseFromGitHub = await client.request(artifact.installation_id, `${prPath}/merge`, {
      method: "PUT",
      retry: false,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sha: diff.headSha, merge_method: "squash" }),
    });
  } catch {
    // Keep the reservation: after a network error we cannot know whether GitHub merged.
    return blocked(c, ["MERGE_STATUS_UNCERTAIN"]);
  }
  if (!mergeResponseFromGitHub.ok) {
    try {
      const verifyPr = await client.request(artifact.installation_id, prPath);
      if (!verifyPr.ok) {
        return blocked(c, ["MERGE_STATUS_UNCERTAIN"]);
      }
      const prBody = (await verifyPr.json()) as { merged?: unknown; merge_commit_sha?: unknown };
      if (prBody.merged === true) {
        const result = await markMerged(c, artifact, diff.headSha, actor);
        return mergeResponse(
          c,
          result,
          false,
          typeof prBody.merge_commit_sha === "string" ? prBody.merge_commit_sha : null,
        );
      }
    } catch {
      return blocked(c, ["MERGE_STATUS_UNCERTAIN"]);
    }
    await c.env.DB.prepare(
      "DELETE FROM github_merge_attempts WHERE org_id = ? AND artifact_id = ? AND state = 'pending'",
    )
      .bind(orgId, artifactId)
      .run();
    return blocked(c, ["GITHUB_REJECTED_MERGE"]);
  }
  let mergeResult: { merged?: unknown; sha?: unknown };
  try {
    mergeResult = await mergeResponseFromGitHub.json<{ merged?: unknown; sha?: unknown }>();
  } catch {
    return blocked(c, ["MERGE_STATUS_UNCERTAIN"]);
  }
  if (mergeResult.merged !== true) {
    await c.env.DB.prepare(
      "DELETE FROM github_merge_attempts WHERE org_id = ? AND artifact_id = ? AND state = 'pending'",
    )
      .bind(orgId, artifactId)
      .run();
    return blocked(c, ["GITHUB_REJECTED_MERGE"]);
  }

  const result = await markMerged(c, artifact, diff.headSha, actor);
  return mergeResponse(
    c,
    result,
    false,
    typeof mergeResult.sha === "string" ? mergeResult.sha : null,
  );
}

async function authorizeMergeActor(
  c: Ctx,
  orgId: string,
  artifact: GitHubArtifactRow,
  actor: Actor,
): Promise<{ actor: Actor } | { response: Response }> {
  const authority = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    action: "artifact.approve",
    resourceType: "artifact",
    resourceId: artifact.artifact_id,
    writeRoomId: artifact.room_id,
    creatorId: artifact.creator_id,
  });
  if (authority.decision !== "ALLOW") {
    return {
      response: error(
        c,
        authority.reason === "TENANT_BOUNDARY" ? 404 : 403,
        authority.reason,
        "Merge approval was rejected.",
      ),
    };
  }
  const activeBlock = await c.env.DB.prepare(
    `SELECT 1 AS blocked FROM security_blocks b
     WHERE b.org_id = ? AND b.state = 'active'
       AND (
         (b.resource_type = 'organization' AND b.resource_id = ?)
         OR (b.resource_type = 'room' AND b.resource_id = ?)
         OR (b.resource_type = 'task' AND b.resource_id = ?)
         OR (b.resource_type = 'artifact' AND b.resource_id = ?)
       )
       AND NOT EXISTS (
         SELECT 1 FROM security_overrides o WHERE o.org_id = b.org_id AND o.block_id = b.id
       )
     LIMIT 1`,
  )
    .bind(orgId, orgId, artifact.room_id, artifact.task_id ?? "", artifact.artifact_id)
    .first<{ blocked: number }>();
  if (activeBlock) {
    return {
      response: error(c, 403, "SECURITY_BLOCK", "An active security block prevents merging."),
    };
  }
  return { actor };
}

async function markMerged(c: Ctx, artifact: GitHubArtifactRow, headSha: string, actor: Actor) {
  const now = new Date().toISOString();
  const results = await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE artifact_github_state
       SET head_sha = ?, ci_state = 'success', review_state = 'merged', mergeable = 1,
           lease_check = 'ok', violation_paths_json = '{"paths":[],"total":0}', updated_at = ?
       WHERE org_id = ? AND artifact_id = ?`,
    ).bind(headSha, now, artifact.org_id, artifact.artifact_id),
    c.env.DB.prepare(
      `INSERT INTO github_merge_attempts
         (artifact_id, org_id, task_id, repo_full_name, pr_number, head_sha, state,
          actor_type, actor_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'merged', ?, ?, ?, ?)
       ON CONFLICT(artifact_id) DO UPDATE SET state = 'merged', head_sha = excluded.head_sha, updated_at = excluded.updated_at`,
    ).bind(
      artifact.artifact_id,
      artifact.org_id,
      artifact.task_id,
      artifact.repo_full_name,
      artifact.pr_number,
      headSha,
      actor.actorType,
      actor.actorId,
      now,
      now,
    ),
    c.env.DB.prepare(
      `INSERT INTO github_merge_events
         (event_id, org_id, artifact_id, task_id, repo_full_name, pr_number, head_sha, actor_type, actor_id, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(artifact_id) DO NOTHING`,
    ).bind(
      createId("evt"),
      artifact.org_id,
      artifact.artifact_id,
      artifact.task_id,
      artifact.repo_full_name,
      artifact.pr_number,
      headSha,
      actor.actorType,
      actor.actorId,
      now,
    ),
  ]);
  if ((results[2]?.meta.changes ?? 0) === 1) {
    const room = c.env.ROOM.getByName(
      `room:${artifact.org_id}:${artifact.room_id}`,
    ) as DurableObjectStub<RoomDO>;
    const emitted = await room.emitSystemEvent({
      orgId: artifact.org_id,
      roomId: artifact.room_id,
      type: "artifact.merged",
      data: {
        artifact_id: artifact.artifact_id,
        task_id: artifact.task_id,
        pr_number: artifact.pr_number,
        head_sha: headSha,
        source: "console",
      },
    });
    if (emitted.decision !== "ALLOW") throw new Error("Room rejected GitHub merge event");
    if (artifact.creator_type === "employee" && artifact.creator_id) {
      try {
        await c.env.AGENT.getByName(
          `agent:${artifact.org_id}:${artifact.creator_id}`,
        ).pushStreamEvent({
          orgId: artifact.org_id,
          employeeId: artifact.creator_id,
          type: "artifact.status",
          data: {
            artifact_id: artifact.artifact_id,
            task_id: artifact.task_id,
            room_id: artifact.room_id,
            pr_number: artifact.pr_number,
            head_sha: headSha,
            ci_state: "success",
            review_state: "merged",
            event: "artifact.merged",
          },
        });
      } catch {
        // Best-effort stream push.
      }
    }
  }

  const taskResult = await c.env.TASK.getByName(
    `tasks:${artifact.org_id}`,
  ).completeAfterGitHubMerge({
    orgId: artifact.org_id,
    taskId: artifact.task_id ?? "",
    artifactId: artifact.artifact_id,
    repo: artifact.repo_full_name,
    headSha,
    actorType: actor.actorType,
    actorId: actor.actorId,
  });
  if (taskResult.decision !== "ALLOW") {
    return {
      merged: true,
      task_completed: false,
      task_state: taskResult.state,
      head_sha: headSha,
      artifact_id: artifact.artifact_id,
      task_id: artifact.task_id,
    };
  }
  return {
    merged: true,
    task_completed: true,
    task_state: taskResult.state,
    head_sha: headSha,
    artifact_id: artifact.artifact_id,
    task_id: artifact.task_id,
  };
}

async function finalizeLocalMerge(
  c: Ctx,
  artifact: GitHubArtifactRow,
  headSha: string,
  actor: Actor,
) {
  return markMerged(c, artifact, headSha, actor);
}

function mergeResponse(
  c: Ctx,
  result: Awaited<ReturnType<typeof markMerged>>,
  duplicate: boolean,
  mergeCommitSha: string | null = null,
): Response {
  const status = result.task_completed ? 200 : 202;
  return c.json({ ...result, duplicate, merge_commit_sha: mergeCommitSha }, status);
}

function blocked(c: Ctx, reasons: string[]): Response {
  return c.json({ error: { code: "MERGE_BLOCKED", reasons } }, 409);
}

function stepUpDenied(
  c: Ctx,
  artifactId: string,
  payloadDigest: string,
  code: string,
  message: string,
  txDigestSha256: string,
): Response {
  return c.json(
    {
      error: {
        code,
        message,
        request_id: c.get("requestId"),
      },
      step_up: {
        action_scope: "approve_merge",
        target_id: artifactId,
        payload_digest: payloadDigest,
        tx_digest_sha256: txDigestSha256,
      },
    },
    403,
  );
}

async function readBody(
  c: Ctx,
): Promise<{ head_sha: string; step_up_receipt?: string | null } | null> {
  const text = await limitedBody(c.req.raw, MAX_BODY);
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value) || typeof value.head_sha !== "string") return null;
    const keys = Object.keys(value);
    if (
      keys.length < 1 ||
      keys.length > 2 ||
      !keys.every((k) => k === "head_sha" || k === "step_up_receipt")
    ) {
      return null;
    }
    if (
      value.step_up_receipt !== undefined &&
      value.step_up_receipt !== null &&
      typeof value.step_up_receipt !== "string"
    ) {
      return null;
    }
    return {
      head_sha: value.head_sha,
      step_up_receipt: typeof value.step_up_receipt === "string" ? value.step_up_receipt : null,
    };
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function error(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 502 | 503,
  code: string,
  message: string,
): Response {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}
