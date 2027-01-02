import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  createStudio,
  hire,
  openBrowserSession,
  organizationStub,
  artifactStub,
  taskStub,
  testStore,
} from "./helpers";
import { registerGitHubMergeRoutes } from "../src/github-merge-route";
import { GitHubClient } from "../src/github-client";

const REPO = "hello-tako/roomagent";
const HEAD_SHA = "a".repeat(40);
const MERGE_SHA = "b".repeat(40);
type TestApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;

interface Fixture {
  app: TestApp;
  bindings: Env;
  orgId: string;
  workerId: string;
  org: Awaited<ReturnType<typeof createStudio>>["org"];
  ownerToken: string;
  artifactId: string;
  taskId: string;
  prNumber: number;
  installationId: string;
  mergeCalls: Array<{ url: string; body: string }>;
  gitHubCalls: string[];
  setCi: (status: string, conclusion: string | null) => void;
  setHead: (sha: string) => void;
  setFilePath: (path: string) => void;
  setMerged: (merged: boolean) => void;
  failMergeResponse: (fail: boolean) => void;
  agePendingAttempt: () => Promise<void>;
}

function toPem(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = btoa(binary);
  const lines = base64.match(/.{1,64}/g)?.join("\n") ?? base64;
  return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`;
}

async function generatedPrivateKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: Uint8Array.from([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  return toPem(
    new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer),
  );
}

async function fixture(
  name: string,
  opts?: {
    completionPolicy?: "NONE" | "ARTIFACT_APPROVED" | "QA_SECURITY" | "HUMAN_FINAL";
    mergePolicy?: boolean;
  },
): Promise<Fixture> {
  const studio = await createStudio(name);
  const worker = await hire(studio.store, studio.org.id, `${name} worker`);
  const employeeRole = await studio.store.getRoleByCode(studio.org.id, "employee");
  const submitterRole = await studio.store.createRole(studio.org.id, {
    code: `gh_submitter_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
    name: "GitHub PR submitter",
  });
  if (!employeeRole) throw new Error("Employee role is missing");
  for (const permission of ["artifact.create", "artifact.modify", "artifact.read"]) {
    await studio.store.assignPermission(studio.org.id, submitterRole.id, permission);
  }
  const owner = {
    orgId: studio.org.id,
    actorType: "human" as const,
    actorId: studio.org.createdByUserId,
  };
  await organizationStub(studio.org.id).assignRole({
    ...owner,
    employeeId: worker.id,
    roleId: employeeRole.id,
  });
  await organizationStub(studio.org.id).assignRole({
    ...owner,
    employeeId: worker.id,
    roleId: submitterRole.id,
  });
  const room = await studio.store.createRoom(studio.org.id, {
    name: `${name} room`,
    departmentId: null,
  });
  await studio.store.addRoomMember(studio.org.id, room.id, worker.id);

  const task = await taskStub(studio.org.id).execute({
    ...owner,
    idempotencyKey: `gh_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_create`,
    command: "create",
    taskId: null,
    assigneeId: null,
    title: `${name} task`,
    objective: "Merge a GitHub PR only when server-side gates pass.",
    roomId: room.id,
    dependsOn: [],
    completionPolicy: opts?.completionPolicy ?? "NONE",
  });
  if (task.decision !== "ALLOW" || !task.taskId) throw new Error("Task creation failed");
  if (opts?.mergePolicy) {
    await runInDurableObject(taskStub(studio.org.id), (instance) => {
      const h = instance as unknown as { env: Record<string, unknown> };
      h.env = { ...h.env, KUMIRO_V14_MERGE_POLICY: "1" };
    });
  }
  const claim = await taskStub(studio.org.id).claim({
    orgId: studio.org.id,
    employeeId: worker.id,
    taskId: task.taskId,
    idempotencyKey: `gh_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_claim`,
  });
  if (claim.decision !== "ALLOW") throw new Error(`Task claim failed: ${claim.reason}`);
  for (const command of ["ack", "start"] as const) {
    const result = await taskStub(studio.org.id).execute({
      orgId: studio.org.id,
      actorType: "employee",
      actorId: worker.id,
      idempotencyKey: `gh_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_${command}`,
      command,
      taskId: task.taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    if (result.decision !== "ALLOW") throw new Error(`Task ${command} failed: ${result.reason}`);
  }
  const lease = await taskStub(studio.org.id).acquireLease({
    orgId: studio.org.id,
    employeeId: worker.id,
    taskId: task.taskId,
    repo: REPO,
    paths: ["src/**"],
    idempotencyKey: `gh_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_lease`,
  });
  if (lease.decision !== "ALLOW") throw new Error(`Lease failed: ${lease.reason}`);
  const submitted = await taskStub(studio.org.id).execute({
    orgId: studio.org.id,
    actorType: "employee",
    actorId: worker.id,
    idempotencyKey: `gh_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_submit`,
    command: "submit",
    taskId: task.taskId,
    assigneeId: null,
    title: null,
    objective: null,
    roomId: null,
    dependsOn: [],
  });
  if (submitted.decision !== "ALLOW") throw new Error(`Task submit failed: ${submitted.reason}`);

  const artifact = await artifactStub(studio.org.id).put({
    orgId: studio.org.id,
    actorType: "employee",
    actorId: worker.id,
    idempotencyKey: `gh_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}_artifact`,
    roomId: room.id,
    taskId: task.taskId,
    artifactId: null,
    mediaType: "application/json",
    filename: "github-pr.json",
    checksum: null,
    bodyBase64: btoa(JSON.stringify({ kind: "github_pr", repo: REPO })),
  });
  if (artifact.decision !== "ALLOW" || !artifact.artifactId)
    throw new Error("Artifact creation failed");

  const prNumber = ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 1_000_000_000) + 1;
  const installationId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  await env.DB.prepare(
    `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
     VALUES (?, ?, 'hello-tako', ?, NULL)`,
  )
    .bind(studio.org.id, installationId, new Date().toISOString())
    .run();
  await env.DB.prepare(
    `INSERT INTO org_repos (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
     VALUES (?, ?, ?, 'main', ?, ?)`,
  )
    .bind(studio.org.id, REPO, installationId, studio.org.createdByUserId, new Date().toISOString())
    .run();
  await env.DB.prepare(
    `INSERT INTO artifact_github_state
       (artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state, review_state, mergeable,
        lease_check, violation_paths_json, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', 'unknown', 1, 'ok', '{"paths":[],"total":0}', ?)`,
  )
    .bind(artifact.artifactId, studio.org.id, REPO, prNumber, HEAD_SHA, new Date().toISOString())
    .run();

  const issued = await organizationStub(studio.org.id).issueHumanSession({
    ...owner,
    ttlSeconds: 600,
  });
  if (!issued.token) throw new Error("Owner session was not issued");
  let checkStatus = "completed";
  let checkConclusion: string | null = "success";
  let currentHead = HEAD_SHA;
  let currentFilePath = "src/file.ts";
  let currentMerged = false;
  let mergeResponseFails = false;
  const mergeCalls: Array<{ url: string; body: string }> = [];
  const gitHubCalls: string[] = [];
  const appId = String(10000000 + Math.floor(Math.random() * 89999999));
  const privateKey = await generatedPrivateKey();
  const token = `ghs_test_${crypto.randomUUID()}`;
  const fetcher: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? "GET";
    gitHubCalls.push(`${method} ${url}`);
    if (url.endsWith(`/app/installations/${installationId}/access_tokens`)) {
      return Response.json({ token, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (url.endsWith(`/pulls/${prNumber}/merge`) && method === "PUT") {
      const requestBody = typeof init?.body === "string" ? init.body : "";
      mergeCalls.push({ url, body: requestBody });
      if (mergeResponseFails) return new Response("temporary failure", { status: 500 });
      return Response.json({ merged: true, sha: MERGE_SHA });
    }
    if (url.includes(`/pulls/${prNumber}/files?`)) {
      return Response.json([{ filename: currentFilePath }]);
    }
    if (url.includes(`/pulls/${prNumber}`)) {
      return Response.json({
        base: { ref: "main", repo: { full_name: REPO } },
        head: { sha: currentHead, repo: { full_name: REPO, fork: false } },
        changed_files: 1,
        mergeable: true,
        merged: currentMerged,
        state: "open",
      });
    }
    if (url.includes(`/branches/main/protection/required_status_checks`)) {
      return new Response("Not Found", { status: 404 });
    }
    if (url.includes(`/check-runs?`)) {
      return Response.json({
        total_count: 1,
        check_runs: [
          {
            id: 1,
            name: "unit-tests",
            status: checkStatus,
            conclusion: checkConclusion,
            started_at: new Date().toISOString(),
          },
        ],
      });
    }
    throw new Error(`Unexpected GitHub request: ${method} ${url}`);
  };
  const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
  app.use("*", async (c, next) => {
    c.set("requestId", "github_merge_test_01");
    await next();
  });
  registerGitHubMergeRoutes(app, (githubEnv) => new GitHubClient(githubEnv, fetcher));
  const bindings = Object.assign(Object.create(env) as Env, {
    GITHUB_APP_ID: appId,
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_WEBHOOK_SECRET: crypto.randomUUID() + crypto.randomUUID(),
  });
  return {
    app,
    bindings,
    orgId: studio.org.id,
    workerId: worker.id,
    org: studio.org,
    ownerToken: issued.token,
    artifactId: artifact.artifactId,
    taskId: task.taskId,
    prNumber,
    installationId,
    mergeCalls,
    gitHubCalls,
    setCi(status, conclusion) {
      checkStatus = status;
      checkConclusion = conclusion;
    },
    setHead(sha) {
      currentHead = sha;
    },
    setFilePath(path) {
      currentFilePath = path;
    },
    setMerged(merged) {
      currentMerged = merged;
    },
    failMergeResponse(fail) {
      mergeResponseFails = fail;
    },
    async agePendingAttempt() {
      await env.DB.prepare("UPDATE github_merge_attempts SET updated_at = ? WHERE artifact_id = ?")
        .bind(new Date(Date.now() - 120_000).toISOString(), artifact.artifactId)
        .run();
    },
  };
}

async function postMerge(f: Fixture, token = f.ownerToken, headSha = HEAD_SHA): Promise<Response> {
  return f.app.fetch(
    new Request(`https://company.local/orgs/${f.orgId}/artifacts/${f.artifactId}/approve-merge`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-idempotency-key": `ghmerge_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
      },
      body: JSON.stringify({ head_sha: headSha }),
    }),
    f.bindings,
  );
}

function errorCode(body: { error?: { code?: string; reasons?: string[] } }): string | undefined {
  return body.error?.code;
}

describe("GitHub Approve & Merge route", () => {
  it.each([
    ["pending", "in_progress", null, "CI_PENDING"],
    ["failure", "completed", "failure", "CI_FAILURE"],
  ])("blocks %s CI without calling GitHub merge", async (_label, status, conclusion, reason) => {
    const f = await fixture(`GitHub merge gate ${_label}`);
    f.setCi(status, conclusion);
    const response = await postMerge(f);
    const body = await response.json<{ error: { code: string; reasons: string[] } }>();
    expect(response.status).toBe(409);
    expect(body.error.code).toBe("MERGE_BLOCKED");
    expect(body.error.reasons).toContain(reason);
    expect(f.mergeCalls).toHaveLength(0);
  });

  it("blocks a head SHA that changed after the Console was loaded", async () => {
    const f = await fixture("GitHub merge head drift");
    f.setHead("c".repeat(40));
    const response = await postMerge(f);
    const body = await response.json<{ error: { code: string; reasons: string[] } }>();
    expect(response.status).toBe(409);
    expect(errorCode(body)).toBe("MERGE_BLOCKED");
    expect(body.error.reasons).toContain("HEAD_SHA_MISMATCH");
    expect(f.mergeCalls).toHaveLength(0);
  });

  it("rechecks lease coverage on the server instead of trusting the stored projection", async () => {
    const f = await fixture("GitHub merge lease violation");
    f.setFilePath("outside/lease.ts");
    const response = await postMerge(f);
    const body = await response.json<{ error: { code: string; reasons: string[] } }>();
    expect(response.status).toBe(409);
    expect(body.error.code).toBe("MERGE_BLOCKED");
    expect(body.error.reasons).toContain("LEASE_SCOPE_VIOLATION");
    expect(f.mergeCalls).toHaveLength(0);
  });

  it.each(["QA_SECURITY", "HUMAN_FINAL"] as const)(
    "blocks a %s task without policy evidence when the merge policy flag is on",
    async (completionPolicy) => {
      const f = await fixture(`GitHub merge policy ${completionPolicy}`, {
        completionPolicy,
        mergePolicy: true,
      });
      const response = await postMerge(f);
      expect(response.status).toBe(409);
      const body = await response.json<{ error: { reasons: string[] } }>();
      expect(body.error.reasons).toContain("COMPLETION_POLICY_EVIDENCE_REQUIRED");
      expect(f.mergeCalls).toHaveLength(0);
      const task = await env.DB.prepare("SELECT state FROM tasks WHERE org_id = ? AND id = ?")
        .bind(f.orgId, f.taskId)
        .first<{ state: string }>();
      expect(task?.state).toBe("REVIEW");
    },
  );

  it("records the owner's merge as the final approval of an ARTIFACT_APPROVED task", async () => {
    const f = await fixture("GitHub merge policy artifact approved", {
      completionPolicy: "ARTIFACT_APPROVED",
      mergePolicy: true,
    });
    const response = await postMerge(f);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ merged: true, task_completed: true });
    const finals = await env.DB.prepare(
      "SELECT decision, actor_id FROM approvals WHERE org_id = ? AND artifact_id = ? AND kind = 'final'",
    )
      .bind(f.orgId, f.artifactId)
      .all<{ decision: string; actor_id: string }>();
    expect(finals.results).toEqual([{ decision: "PASS", actor_id: f.org.createdByUserId }]);
  });

  it("only logs a shadow deny for a QA_SECURITY task while the merge policy flag is off", async () => {
    const f = await fixture("GitHub merge policy shadow", { completionPolicy: "QA_SECURITY" });
    const warn = vi.spyOn(console, "warn");
    try {
      const response = await postMerge(f);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ merged: true, task_completed: true });
      const shadowDenies = warn.mock.calls.filter((args) =>
        JSON.stringify(args).includes("task.merge_policy_shadow_deny"),
      );
      expect(shadowDenies).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("merges a QA_SECURITY task with review and security evidence when the flag is on", async () => {
    const f = await fixture("GitHub merge policy evidence", {
      completionPolicy: "QA_SECURITY",
      mergePolicy: true,
    });
    const artifact = await env.DB.prepare(
      "SELECT canonical_version FROM artifacts WHERE org_id = ? AND id = ?",
    )
      .bind(f.orgId, f.artifactId)
      .first<{ canonical_version: number }>();
    if (!artifact) throw new Error("Artifact row is missing");
    const uuid = () => crypto.randomUUID().replaceAll("-", "");
    await env.DB.prepare(
      `INSERT INTO reviews
         (id, org_id, artifact_id, artifact_version, reviewer_type, reviewer_id, result,
          policy_version, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, 'human', ?, 'PASS', 1, ?, ?)`,
    )
      .bind(
        `rev_${uuid()}`,
        f.orgId,
        f.artifactId,
        artifact.canonical_version,
        f.org.createdByUserId,
        `gh_review_${uuid()}`,
        new Date().toISOString(),
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO approvals
         (id, org_id, artifact_id, artifact_version, kind, decision, reason, actor_type, actor_id,
          policy_version, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, 'security', 'PASS', 'ALLOWED', 'human', ?, 1, ?, ?)`,
    )
      .bind(
        `apr_${uuid()}`,
        f.orgId,
        f.artifactId,
        artifact.canonical_version,
        f.org.createdByUserId,
        `gh_security_${uuid()}`,
        new Date().toISOString(),
      )
      .run();

    const response = await postMerge(f);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ merged: true, task_completed: true });
    expect(f.mergeCalls).toHaveLength(1);
  });

  it("squash-merges with the verified SHA, completes the task, releases leases and is idempotent", async () => {
    const f = await fixture("GitHub merge succeeds");
    const first = await postMerge(f);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      merged: true,
      task_completed: true,
      task_state: "COMPLETED",
      duplicate: false,
    });
    expect(f.mergeCalls).toHaveLength(1);
    expect(JSON.parse(f.mergeCalls[0]?.body ?? "{}")).toEqual({
      sha: HEAD_SHA,
      merge_method: "squash",
    });

    const task = await env.DB.prepare("SELECT state FROM tasks WHERE org_id = ? AND id = ?")
      .bind(f.orgId, f.taskId)
      .first<{ state: string }>();
    expect(task?.state).toBe("COMPLETED");
    const lease = await env.DB.prepare(
      "SELECT status FROM leases WHERE org_id = ? AND task_id = ? AND repo = ?",
    )
      .bind(f.orgId, f.taskId, REPO)
      .first<{ status: string }>();
    expect(lease?.status).toBe("released");
    const events = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM github_merge_events WHERE org_id = ? AND artifact_id = ?",
    )
      .bind(f.orgId, f.artifactId)
      .first<{ n: number }>();
    expect(events?.n).toBe(1);

    const callsAfterMerge = f.gitHubCalls.length;
    const second = await postMerge(f);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      merged: true,
      task_completed: true,
      duplicate: true,
    });
    expect(f.mergeCalls).toHaveLength(1);
    expect(f.gitHubCalls).toHaveLength(callsAfterMerge);
  });

  it("recovers an ambiguous GitHub response without attempting a second merge", async () => {
    const f = await fixture("GitHub merge recovery");
    f.failMergeResponse(true);
    const first = await postMerge(f);
    expect(first.status).toBe(409);
    expect((await first.json<{ error: { reasons: string[] } }>()).error.reasons).toContain(
      "MERGE_STATUS_UNCERTAIN",
    );
    expect(f.mergeCalls.length).toBeGreaterThan(0);

    f.failMergeResponse(false);
    f.setMerged(true);
    const recovered = await postMerge(f);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({
      merged: true,
      task_completed: true,
      task_state: "COMPLETED",
      duplicate: true,
    });
    expect(f.mergeCalls.length).toBeGreaterThan(0);
    expect(
      f.gitHubCalls.filter((call) => call.includes(`/pulls/${f.prNumber}/merge`)),
    ).toHaveLength(f.mergeCalls.length);
  });

  it("keeps an ambiguous open PR locked briefly, then retries after the reservation becomes stale", async () => {
    const f = await fixture("GitHub merge stale retry");
    f.failMergeResponse(true);
    const first = await postMerge(f);
    expect(first.status).toBe(409);

    const concurrent = await postMerge(f);
    expect(concurrent.status).toBe(409);
    expect((await concurrent.json<{ error: { reasons: string[] } }>()).error.reasons).toContain(
      "MERGE_IN_PROGRESS",
    );

    await f.agePendingAttempt();
    f.failMergeResponse(false);
    const retry = await postMerge(f);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ merged: true, task_completed: true });
    expect(f.mergeCalls).toHaveLength(2);
  });

  it("rejects an authenticated employee without approval or manager permission before GitHub access", async () => {
    const f = await fixture("GitHub merge unauthorized");
    const employeeSession = await openBrowserSession(f.org, f.workerId, ["room.read"]);
    const response = await f.app.fetch(
      new Request(`https://company.local/orgs/${f.orgId}/artifacts/${f.artifactId}/approve-merge`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${employeeSession.token}`,
          "x-employee-id": f.workerId,
          "content-type": "application/json",
          "x-idempotency-key": "ghmerge_unauthorized_test",
        },
        body: JSON.stringify({ head_sha: HEAD_SHA }),
      }),
      f.bindings,
    );
    expect(response.status).toBe(403);
    expect((await response.json<{ error: { code: string } }>()).error.code).toBe("NO_SCOPE");
    expect(f.gitHubCalls).toHaveLength(0);
  });

  it("rejects self-approval when creator employee holds artifact.approve scope before GitHub access", async () => {
    const f = await fixture("GitHub merge self-approval");
    const store = testStore();
    const approverRole = await store.createRole(f.orgId, {
      code: `gh_approver_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
      name: "GitHub approver",
    });
    await store.assignPermission(f.orgId, approverRole.id, "artifact.approve");
    const adopted = await organizationStub(f.orgId).adoptRole({
      orgId: f.orgId,
      actorType: "human",
      actorId: f.org.createdByUserId,
      roleId: approverRole.id,
    });
    expect(adopted.decision).toBe("ALLOW");
    const assign = await organizationStub(f.orgId).assignRole({
      orgId: f.orgId,
      actorType: "human",
      actorId: f.org.createdByUserId,
      employeeId: f.workerId,
      roleId: approverRole.id,
    });
    expect(assign.decision).toBe("ALLOW");
    const creatorSession = await openBrowserSession(f.org, f.workerId, ["artifact.approve"]);
    const response = await f.app.fetch(
      new Request(`https://company.local/orgs/${f.orgId}/artifacts/${f.artifactId}/approve-merge`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${creatorSession.token}`,
          "x-employee-id": f.workerId,
          "content-type": "application/json",
          "x-idempotency-key": "ghmerge_self_approval_test",
        },
        body: JSON.stringify({ head_sha: HEAD_SHA }),
      }),
      f.bindings,
    );
    expect(response.status).toBe(403);
    expect((await response.json<{ error: { code: string } }>()).error.code).toBe(
      "NO_SELF_APPROVAL",
    );
    expect(f.gitHubCalls).toHaveLength(0);
  });
});
