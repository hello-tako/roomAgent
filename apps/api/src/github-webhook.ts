import { bumped, digest, limitedBody, recordHealth } from "./platform-control";
import { dispatchGitHubMeshEvent, type GitHubMeshFlags } from "./github-mesh-dispatch";
import type { Context, Hono } from "hono";
import type { RoomDO } from "@ai-company/room";
import type { GitHubAppEnvironment } from "./github-client";
import { GitHubClient, GitHubClientError, isGitHubConfigured } from "./github-client";
import { fetchGitHubPullRequestDiff, GitHubPullRequestError } from "./github-pull-request";
import { getPullRequestCiState } from "./github-ci";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<EnvVars>;
type Ctx = Context<EnvVars>;
type GitHubClientFactory = (env: GitHubAppEnvironment) => GitHubClient;
type CiState = "pending" | "success" | "failure" | "unknown";
type RoomData = Record<string, string | number | boolean | null>;

const MAX_WEBHOOK_BODY_BYTES = 1_000_000;
const DELIVERY_ID = /^[A-Za-z0-9-]{1,100}$/;
const INSTALLATION_ID = /^\d{1,20}$/;
const SHA = /^[0-9a-f]{40}$/i;
const LOCAL_DEV_ENVS = new Set(["local", "test", "development", "vitest"]);

function isDeployedEnv(envValue: string | undefined): boolean {
  const normalized = typeof envValue === "string" ? envValue.trim().toLowerCase() : "";
  return normalized.length > 0 && !LOCAL_DEV_ENVS.has(normalized);
}

interface TrackedArtifact {
  artifact_id: string;
  org_id: string;
  room_id: string;
  task_id: string | null;
  repo_full_name: string;
  pr_number: number;
  head_sha: string;
  ci_state: CiState;
  review_state: string;
  mergeable: number | null;
  lease_check: "ok" | "violation" | "unchecked";
  installation_id: string;
  creator_type?: string;
  creator_id?: string;
}

export function registerGitHubWebhookRoutes(
  app: App,
  githubClientFactory: GitHubClientFactory = (env) => new GitHubClient(env),
): void {
  app.post("/github/webhook", (c) => handleGitHubWebhook(c, githubClientFactory));
}

export async function verifyGitHubWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!secret || !signatureHeader || !/^sha256=[0-9a-f]{64}$/i.test(signatureHeader)) {
    return false;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)),
  );
  const supplied = decodeHex(signatureHeader.slice("sha256=".length));
  return constantTimeEqual(mac, supplied);
}

async function handleGitHubWebhook(
  c: Ctx,
  githubClientFactory: GitHubClientFactory,
): Promise<Response> {
  const webhookKey = c.env.GITHUB_WEBHOOK_SECRET?.trim();
  if (!isGitHubConfigured(c.env) || !webhookKey) {
    return c.json({ error: { code: "GITHUB_NOT_CONFIGURED" } }, 503);
  }
  const contentLength = Number(c.req.header("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_WEBHOOK_BODY_BYTES) {
    return c.json({ error: { code: "WEBHOOK_BODY_TOO_LARGE" } }, 413);
  }
  const rawBody = await limitedBody(c.req.raw, MAX_WEBHOOK_BODY_BYTES);
  if (rawBody === null) return c.json({ error: { code: "WEBHOOK_BODY_TOO_LARGE" } }, 413);
  if (new TextEncoder().encode(rawBody).byteLength > MAX_WEBHOOK_BODY_BYTES) {
    return c.json({ error: { code: "WEBHOOK_BODY_TOO_LARGE" } }, 413);
  }
  if (
    !(await verifyGitHubWebhookSignature(
      webhookKey,
      rawBody,
      c.req.header("x-hub-signature-256") ?? null,
    ))
  ) {
    await recordHealth(c.env.DB, "signature_errors");
    return c.json({ error: { code: "WEBHOOK_SIGNATURE_INVALID" } }, 401);
  }
  const env = c.env as Env & { ENV?: string; WAITLIST_RATE_SALT?: string };
  if (isDeployedEnv(env.ENV)) {
    if (!env.WAITLIST_RATE_SALT) return c.json({ error: { code: "WEBHOOK_NOT_CONFIGURED" } }, 503);
    const key = await digest(
      env.WAITLIST_RATE_SALT + ":" + (c.req.header("cf-connecting-ip") ?? "unknown"),
    );
    if ((await bumped(env.DB, "webhook:all", 600)) || (await bumped(env.DB, "webhook:" + key, 100)))
      return c.json({ error: { code: "RATE_LIMITED" } }, 429);
  }

  const deliveryId = c.req.header("x-github-delivery") ?? "";
  const eventName = c.req.header("x-github-event") ?? "";
  if (!DELIVERY_ID.test(deliveryId) || !/^[a-z_]{1,50}$/.test(eventName)) {
    return c.json({ error: { code: "WEBHOOK_HEADERS_INVALID" } }, 400);
  }

  let payload: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(rawBody);
    if (!isRecord(value)) throw new Error("invalid payload");
    payload = value;
  } catch {
    return c.json({ error: { code: "WEBHOOK_BODY_INVALID" } }, 400);
  }

  const now = new Date();
  const receivedAt = now.toISOString();
  await c.env.DB.prepare("DELETE FROM github_deliveries WHERE received_at < ?")
    .bind(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString())
    .run();
  const inserted = await c.env.DB.prepare(
    "INSERT INTO github_deliveries (delivery_id, event, received_at) VALUES (?, ?, ?) ON CONFLICT(delivery_id) DO NOTHING",
  )
    .bind(deliveryId, eventName, receivedAt)
    .run();
  if ((inserted.meta.changes ?? 0) === 0) {
    return c.json({ ok: true, duplicate: true }, 200);
  }

  try {
    const handled = await processGitHubWebhook(c, eventName, payload, githubClientFactory);
    await dispatchGitHubMeshEvent(c.env as unknown as GitHubMeshFlags, eventName, payload);
    return c.json({ ok: true, handled }, 202);
  } catch {
    // Allow GitHub's retry to reprocess work that did not complete.
    await c.env.DB.prepare("DELETE FROM github_deliveries WHERE delivery_id = ?")
      .bind(deliveryId)
      .run();
    return c.json({ error: { code: "WEBHOOK_PROCESSING_FAILED" } }, 502);
  }
}

async function processGitHubWebhook(
  c: Ctx,
  eventName: string,
  payload: Record<string, unknown>,
  githubClientFactory: GitHubClientFactory,
): Promise<boolean> {
  if (eventName === "installation") {
    if (string(payload.action) === "deleted") {
      await revokeInstallation(c, payload);
      return true;
    }
    return false;
  }

  if (eventName === "pull_request") {
    await processPullRequest(c, payload, githubClientFactory);
    return true;
  }
  if (eventName === "pull_request_review") {
    await processPullRequestReview(c, payload);
    return true;
  }
  if (eventName === "check_suite" || eventName === "check_run") {
    await processChecks(c, eventName, payload, githubClientFactory);
    return true;
  }
  return false;
}

async function processPullRequest(
  c: Ctx,
  payload: Record<string, unknown>,
  githubClientFactory: GitHubClientFactory,
): Promise<void> {
  const action = string(payload.action);
  const repository = readRepoName(payload.repository);
  const installationId = readInstallationId(payload.installation);
  const pullRequest = record(payload.pull_request);
  const number = positiveInt(pullRequest?.number);
  const head = record(pullRequest?.head);
  const headSha = string(head?.sha);
  if (!repository || !installationId || !number || !pullRequest || !headSha || !SHA.test(headSha)) {
    return;
  }

  const tracked = await findTrackedByPullRequest(c, repository, installationId, number);
  if (!tracked.length) return;
  const now = new Date().toISOString();

  if (action && ["opened", "reopened", "synchronize"].includes(action)) {
    const [owner, repo] = repository.split("/");
    if (!owner || !repo) return;
    const currentResponse = await githubClientFactory(c.env).request(
      installationId,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`,
    );
    if (!currentResponse.ok) throw new Error("GitHub pull request request failed");
    const currentPullRequest = record(await currentResponse.json());
    const currentHead = record(currentPullRequest?.head);
    const currentSha = string(currentHead?.sha);
    if (!currentPullRequest || !currentSha || !SHA.test(currentSha)) return;
    const currentMergeable =
      typeof currentPullRequest.mergeable === "boolean"
        ? Number(currentPullRequest.mergeable)
        : null;
    let diff: Awaited<ReturnType<typeof fetchGitHubPullRequestDiff>> | null = null;
    try {
      diff = await fetchGitHubPullRequestDiff(
        githubClientFactory(c.env),
        installationId,
        repository,
        number,
      );
    } catch (error) {
      if (!(error instanceof GitHubPullRequestError) && !(error instanceof GitHubClientError)) {
        throw error;
      }
    }
    const latestSha = diff?.headSha ?? currentSha;
    const latestMergeable =
      diff?.mergeable ?? (currentMergeable === null ? null : currentMergeable === 1);
    for (const item of tracked) {
      const changedHead = item.head_sha.toLowerCase() !== latestSha.toLowerCase();
      if (action === "synchronize" && !changedHead) continue;
      let leaseCheck = item.lease_check;
      let violationPaths: string[] = [];
      if (changedHead) {
        leaseCheck = "unchecked";
        if (diff && item.task_id && item.creator_type === "employee" && item.creator_id) {
          const coverage = await c.env.TASK.getByName(
            `tasks:${item.org_id}`,
          ).checkPathsCoveredByLease({
            orgId: item.org_id,
            employeeId: item.creator_id,
            taskId: item.task_id,
            repo: item.repo_full_name,
            changedPaths: diff.changedPaths,
          });
          if (coverage.decision === "ALLOW") {
            leaseCheck = "ok";
          } else if (coverage.reason === "LEASE_CONFLICT") {
            leaseCheck = "violation";
            violationPaths = coverage.uncoveredPaths;
          }
        }
      }
      const recheckLease = changedHead;
      const violationPathSummary = {
        paths: violationPaths.slice(0, 50),
        total: violationPaths.length,
      };
      let ciState: "pending" | "success" | "failure" = "pending";
      if (action === "synchronize" && isGitHubConfigured(c.env)) {
        const evaluated = await getPullRequestCiState(
          githubClientFactory(c.env),
          installationId,
          repository,
          number,
          latestSha,
        );
        if (evaluated === "success" || evaluated === "failure") {
          ciState = evaluated;
        }
      }
      await c.env.DB.prepare(
        `UPDATE artifact_github_state
         SET head_sha = ?, ci_state = ?, mergeable = ?,
             lease_check = CASE WHEN ? = 1 THEN ? ELSE lease_check END,
             violation_paths_json = CASE WHEN ? = 1 THEN ? ELSE violation_paths_json END,
             updated_at = ?
         WHERE artifact_id = ? AND org_id = ?`,
      )
        .bind(
          latestSha,
          ciState,
          latestMergeable === null ? null : Number(latestMergeable),
          Number(recheckLease),
          leaseCheck,
          Number(recheckLease),
          JSON.stringify(violationPathSummary),
          now,
          item.artifact_id,
          item.org_id,
        )
        .run();
      await emitRoomEvent(c, item, "artifact.ci_updated", {
        artifact_id: item.artifact_id,
        task_id: item.task_id,
        pr_number: number,
        head_sha: latestSha,
        ci_state: ciState,
        lease_check: changedHead ? leaseCheck : item.lease_check,
        ...(changedHead
          ? {
              violation_paths_json: JSON.stringify(violationPathSummary.paths),
              total_violation_paths: violationPathSummary.total,
            }
          : {}),
        reason: action,
      });
    }
    return;
  }

  if (action === "closed" && pullRequest.merged === true) {
    for (const item of tracked) {
      await c.env.DB.prepare(
        `UPDATE artifact_github_state
         SET review_state = 'merged', mergeable = 1, updated_at = ?
         WHERE artifact_id = ? AND org_id = ? AND head_sha = ?`,
      )
        .bind(now, item.artifact_id, item.org_id, headSha)
        .run();
      await emitRoomEvent(c, item, "artifact.merged", {
        artifact_id: item.artifact_id,
        task_id: item.task_id,
        pr_number: number,
        head_sha: headSha,
        source: "github_webhook",
      });
    }
  }
}

async function processPullRequestReview(c: Ctx, payload: Record<string, unknown>): Promise<void> {
  if (string(payload.action) !== "submitted") return;
  const repository = readRepoName(payload.repository);
  const installationId = readInstallationId(payload.installation);
  const pullRequest = record(payload.pull_request);
  const number = positiveInt(pullRequest?.number);
  const review = record(payload.review);
  const rawState = string(review?.state)?.toLowerCase();
  const reviewState = ["approved", "changes_requested", "commented", "dismissed"].includes(
    rawState ?? "",
  )
    ? (rawState as string)
    : "unknown";
  if (!repository || !installationId || !number || !review) return;

  const tracked = await findTrackedByPullRequest(c, repository, installationId, number);
  const now = new Date().toISOString();
  for (const item of tracked) {
    await c.env.DB.prepare(
      "UPDATE artifact_github_state SET review_state = ?, updated_at = ? WHERE artifact_id = ? AND org_id = ? AND review_state != 'merged'",
    )
      .bind(reviewState, now, item.artifact_id, item.org_id)
      .run();
    await emitRoomEvent(c, item, "artifact.review_updated", {
      artifact_id: item.artifact_id,
      task_id: item.task_id,
      pr_number: number,
      review_state: reviewState,
    });
  }
}

async function processChecks(
  c: Ctx,
  eventName: "check_suite" | "check_run",
  payload: Record<string, unknown>,
  githubClientFactory: GitHubClientFactory,
): Promise<void> {
  const repository = readRepoName(payload.repository);
  const installationId = readInstallationId(payload.installation);
  const checkObject = record(payload[eventName]);
  const headSha = string(checkObject?.head_sha);
  if (!repository || !installationId || !checkObject || !headSha || !SHA.test(headSha)) return;

  const tracked = await findTrackedByHead(c, repository, installationId, headSha);
  if (!tracked.length) return;

  const completed = string(payload.action) === "completed";
  const now = new Date().toISOString();
  for (const item of tracked) {
    const ciState = completed
      ? await getPullRequestCiState(
          githubClientFactory(c.env),
          installationId,
          repository,
          item.pr_number,
          headSha,
        )
      : "pending";
    if (item.ci_state === ciState) continue;
    await c.env.DB.prepare(
      "UPDATE artifact_github_state SET ci_state = ?, updated_at = ? WHERE artifact_id = ? AND org_id = ? AND head_sha = ?",
    )
      .bind(ciState, now, item.artifact_id, item.org_id, headSha)
      .run();
    if (ciState === "failure" || ciState === "success") {
      const author = await c.env.DB.prepare(
        "SELECT creator_id FROM artifacts WHERE org_id=? AND id=? AND creator_type='employee'",
      )
        .bind(item.org_id, item.artifact_id)
        .first<{ creator_id: string }>();
      if (author)
        await c.env.AGENT.getByName(`agent:${item.org_id}:${author.creator_id}`).recordOutcome({
          orgId: item.org_id,
          employeeId: author.creator_id,
          eventKey: `ci:${item.artifact_id}:${headSha}:${ciState}`,
          outcome: ciState,
        });
    }
    await emitRoomEvent(c, item, "artifact.ci_updated", {
      artifact_id: item.artifact_id,
      task_id: item.task_id,
      pr_number: item.pr_number,
      head_sha: headSha,
      ci_state: ciState,
    });
  }
}

async function revokeInstallation(c: Ctx, payload: Record<string, unknown>): Promise<void> {
  const installationId = readInstallationId(payload.installation);
  if (!installationId) return;
  const contexts = await c.env.DB.prepare(
    `SELECT s.artifact_id, a.org_id, a.room_id, a.task_id, s.repo_full_name,
            s.pr_number, s.head_sha, s.ci_state, s.review_state, s.mergeable,
            s.lease_check, i.installation_id
     FROM artifact_github_state s
     JOIN artifacts a ON a.id = s.artifact_id
     JOIN org_repos r ON r.org_id = a.org_id AND r.repo_full_name = s.repo_full_name
     JOIN github_installations i ON i.org_id = r.org_id AND i.installation_id = r.installation_id
     WHERE i.installation_id = ? AND i.revoked_at IS NULL`,
  )
    .bind(installationId)
    .all<TrackedArtifact>();
  const installation = await c.env.DB.prepare(
    "SELECT org_id, revoked_at FROM github_installations WHERE installation_id = ?",
  )
    .bind(installationId)
    .first<{ org_id: string; revoked_at: string | null }>();
  if (!installation || installation.revoked_at) return;
  const now = new Date().toISOString();
  await c.env.DB.prepare(
    "UPDATE github_installations SET revoked_at = ? WHERE org_id = ? AND installation_id = ? AND revoked_at IS NULL",
  )
    .bind(now, installation.org_id, installationId)
    .run();
  await c.env.DB.prepare(
    `UPDATE artifact_github_state
     SET ci_state = 'unknown', updated_at = ?
     WHERE org_id = ? AND artifact_id IN (
       SELECT s.artifact_id
       FROM artifact_github_state s
       JOIN artifacts a ON a.id = s.artifact_id
       JOIN org_repos r ON r.org_id = a.org_id AND r.repo_full_name = s.repo_full_name
       WHERE r.org_id = ? AND r.installation_id = ?
     )`,
  )
    .bind(now, installation.org_id, installation.org_id, installationId)
    .run();
  for (const item of contexts.results ?? []) {
    if (item.ci_state === "unknown") continue;
    await emitRoomEvent(c, item, "artifact.ci_updated", {
      artifact_id: item.artifact_id,
      task_id: item.task_id,
      pr_number: item.pr_number,
      head_sha: item.head_sha,
      ci_state: "unknown",
      reason: "installation_revoked",
    });
  }
}

async function findTrackedByPullRequest(
  c: Ctx,
  repository: string,
  installationId: string,
  prNumber: number,
): Promise<TrackedArtifact[]> {
  const result = await c.env.DB.prepare(
    `SELECT s.artifact_id, a.org_id, a.room_id, a.task_id, a.creator_type, a.creator_id,
            s.repo_full_name,
            s.pr_number, s.head_sha, s.ci_state, s.review_state, s.mergeable,
            s.lease_check, r.installation_id
     FROM artifact_github_state s
     JOIN artifacts a ON a.id = s.artifact_id
     JOIN org_repos r ON r.org_id = a.org_id AND r.repo_full_name = s.repo_full_name
     JOIN github_installations i ON i.org_id = r.org_id AND i.installation_id = r.installation_id
     WHERE s.repo_full_name = ? AND s.pr_number = ? AND r.installation_id = ?
       AND i.revoked_at IS NULL`,
  )
    .bind(repository, prNumber, installationId)
    .all<TrackedArtifact>();
  return result.results ?? [];
}

async function findTrackedByHead(
  c: Ctx,
  repository: string,
  installationId: string,
  headSha: string,
): Promise<TrackedArtifact[]> {
  const result = await c.env.DB.prepare(
    `SELECT s.artifact_id, a.org_id, a.room_id, a.task_id, s.repo_full_name,
            s.pr_number, s.head_sha, s.ci_state, s.review_state, s.mergeable,
            s.lease_check, r.installation_id
     FROM artifact_github_state s
     JOIN artifacts a ON a.id = s.artifact_id
     JOIN org_repos r ON r.org_id = a.org_id AND r.repo_full_name = s.repo_full_name
     JOIN github_installations i ON i.org_id = r.org_id AND i.installation_id = r.installation_id
     WHERE s.repo_full_name = ? AND s.head_sha = ? AND r.installation_id = ?
       AND i.revoked_at IS NULL`,
  )
    .bind(repository, headSha, installationId)
    .all<TrackedArtifact>();
  return result.results ?? [];
}

async function emitRoomEvent(
  c: Ctx,
  item: Pick<TrackedArtifact, "org_id" | "room_id"> &
    Partial<Pick<TrackedArtifact, "task_id" | "creator_type" | "creator_id">>,
  type: string,
  data: RoomData,
): Promise<void> {
  const room = c.env.ROOM.getByName(
    `room:${item.org_id}:${item.room_id}`,
  ) as DurableObjectStub<RoomDO>;
  const result = await room.emitSystemEvent({
    orgId: item.org_id,
    roomId: item.room_id,
    type,
    data,
  });
  if (result.decision !== "ALLOW") throw new Error("Room rejected webhook event");
  await pushArtifactStatusToAgent(c, item, type, data);
}

async function pushArtifactStatusToAgent(
  c: Ctx,
  item: Pick<TrackedArtifact, "org_id" | "room_id"> &
    Partial<Pick<TrackedArtifact, "task_id" | "creator_type" | "creator_id">>,
  eventKind: string,
  data: RoomData,
): Promise<void> {
  try {
    let employeeId: string | null =
      item.creator_type === "employee" && item.creator_id ? item.creator_id : null;
    if (!employeeId && item.task_id) {
      const taskRow = await c.env.DB.prepare(
        `SELECT assignee_id FROM tasks WHERE org_id = ? AND id = ?`,
      )
        .bind(item.org_id, item.task_id)
        .first<{ assignee_id: string | null }>();
      employeeId = taskRow?.assignee_id ?? null;
    }
    if (!employeeId) return;
    await c.env.AGENT.getByName(`agent:${item.org_id}:${employeeId}`).pushStreamEvent({
      orgId: item.org_id,
      employeeId,
      type: "artifact.status",
      data: {
        ...data,
        room_id: item.room_id,
        event: eventKind,
      },
    });
  } catch {
    // Best-effort agent stream push; room event is already persisted.
  }
}

function readRepoName(value: unknown): string | null {
  const fullName = string(record(value)?.full_name);
  if (!fullName || fullName.length > 200 || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) {
    return null;
  }
  return fullName.toLowerCase();
}

function readInstallationId(value: unknown): string | null {
  const id = record(value)?.id;
  const text = typeof id === "number" && Number.isSafeInteger(id) ? String(id) : string(id);
  return text && INSTALLATION_ID.test(text) ? text : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2_147_483_647
    ? value
    : null;
}

function string(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function decodeHex(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}
