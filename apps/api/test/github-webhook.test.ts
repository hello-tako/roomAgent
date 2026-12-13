import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { FoundationStore } from "@ai-company/db";
import type { GitHubClient } from "../src/github-client";
import { registerGitHubWebhookRoutes, verifyGitHubWebhookSignature } from "../src/github-webhook";
import { organizationStub, taskStub } from "./helpers";

type TestApp = Hono<{ Bindings: Env; Variables: { requestId: string } }>;
interface Fixture {
  organization: { id: string; name: string };
  human: { user_id: string; token: string };
  rooms: Array<{ id: string; name: string; member_ids: string[] }>;
}
interface EmittedRoomEvent {
  orgId: string;
  roomId: string;
  type: string;
  data: Record<string, string | number | boolean | null>;
}

const APP_ID = "31415926";
const REPO = "hello-tako/webhook-test";
const OLD_SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);

function testApp(
  options: {
    ciConclusion?: string;
    ciConclusions?: string[];
    pullFiles?: Array<Record<string, string>>;
    pullHeadSha?: string;
  } = {},
): {
  app: TestApp;
  bindings: Env;
  events: EmittedRoomEvent[];
  secret: string;
} {
  const app = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
  app.use("*", async (c, next) => {
    c.set("requestId", "github_webhook_test_01");
    await next();
  });
  const events: EmittedRoomEvent[] = [];
  const fakeRoomNamespace = {
    getByName: () => ({
      emitSystemEvent: async (input: EmittedRoomEvent) => {
        events.push(input);
        return {
          decision: "ALLOW",
          reason: "ALLOWED",
          seq: events.length,
          event: null,
          duplicate: false,
        };
      },
    }),
  } as unknown as Env["ROOM"];
  const secret = crypto.randomUUID() + crypto.randomUUID();
  let conclusionIndex = 0;
  const fakeClient = {
    request: async (_installationId: string, path: string) => {
      if (path.includes("/pulls/") && path.includes("/files")) {
        return Response.json(options.pullFiles ?? []);
      }
      if (path.includes("/pulls/")) {
        return Response.json({
          number: 1,
          base: { repo: { full_name: REPO }, ref: "main" },
          head: { sha: options.pullHeadSha ?? NEW_SHA, repo: { full_name: REPO, fork: false } },
          changed_files: options.pullFiles?.length ?? 0,
          mergeable: true,
        });
      }
      if (path.includes("/protection/required_status_checks")) {
        return new Response(null, { status: 404 });
      }
      if (path.includes("/status")) {
        return Response.json({ statuses: [] });
      }
      if (!options.ciConclusion && !options.ciConclusions) {
        return Response.json({ total_count: 0, check_runs: [] });
      }
      const conclusions = options.ciConclusions ?? [options.ciConclusion ?? "success"];
      const conclusion = conclusions[Math.min(conclusionIndex++, conclusions.length - 1)];
      return Response.json({
        total_count: 1,
        check_runs: [{ status: "completed", conclusion }],
      });
    },
  } as unknown as GitHubClient;
  registerGitHubWebhookRoutes(app, () => fakeClient);
  const overrides = {
    GITHUB_APP_ID: APP_ID,
    GITHUB_APP_PRIVATE_KEY: crypto.randomUUID(),
    GITHUB_WEBHOOK_SECRET: secret,
    ROOM: fakeRoomNamespace,
  };
  const bindings = new Proxy(env, {
    get(target, property) {
      return Reflect.has(overrides, property)
        ? Reflect.get(overrides, property)
        : Reflect.get(target, property, target);
    },
  });
  return { app, bindings, events, secret };
}

async function sign(secret: string, rawBody: string): Promise<string> {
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
  return `sha256=${Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function deliver(
  app: TestApp,
  bindings: Env,
  rawBody: string,
  eventName: string,
  deliveryId: string,
  signature?: string,
): Promise<Response> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-github-event": eventName,
    "x-github-delivery": deliveryId,
  });
  if (signature) headers.set("x-hub-signature-256", signature);
  return app.fetch(
    new Request("https://company.local/github/webhook", { method: "POST", headers, body: rawBody }),
    bindings,
  );
}

async function provision(key: string): Promise<Fixture> {
  const store = new FoundationStore(env.DB);
  const owner = await store.createHumanUser({ displayName: `${key} owner` });
  const organization = await store.createOrganization({
    name: `${key} organization`,
    createdByUserId: owner.id,
  });
  const department = await store.createDepartment(organization.id, {
    name: `${key} department`,
    parentDepartmentId: null,
  });
  const room = await store.createRoom(organization.id, {
    name: `${key} room`,
    departmentId: department.id,
  });
  return {
    organization: { id: organization.id, name: organization.name },
    human: { user_id: owner.id, token: "" },
    rooms: [{ id: room.id, name: room.name, member_ids: [] }],
  };
}

async function seedTrackedPr(
  fixture: Fixture,
  suffix: string,
  submitter?: { employeeId: string; taskId: string },
): Promise<{
  artifactId: string;
  taskId: string;
  installationId: string;
  roomId: string;
  prNumber: number;
}> {
  const orgId = fixture.organization.id;
  const roomId = fixture.rooms[0]?.id;
  const actorId = fixture.human.user_id;
  if (!roomId) throw new Error("Fixture room missing");
  const taskId = submitter?.taskId ?? `task_${crypto.randomUUID().replaceAll("-", "")}`;
  const artifactId = `artifact_${crypto.randomUUID().replaceAll("-", "")}`;
  const artifactCreatorId = submitter?.employeeId ?? actorId;
  const artifactCreatorType = submitter ? "employee" : "human";
  const installationId = `${Date.now()}${suffix}`;
  const prNumber = Number(suffix);
  const now = new Date().toISOString();

  if (!submitter) {
    await env.DB.prepare(
      `INSERT INTO tasks (
         id, org_id, title, objective, state, creator_type, creator_id, assignee_id, room_id,
         handoff_count, human_review_required, pause_reason, version, created_at, updated_at
       ) VALUES (?, ?, 'Webhook task', 'Test webhook state projection', 'SUBMITTED', 'human', ?, NULL, ?, 0, 1, NULL, 1, ?, ?)`,
    )
      .bind(taskId, orgId, actorId, roomId, now, now)
      .run();
  }
  await env.DB.prepare(
    `INSERT INTO artifacts (
       id, org_id, room_id, task_id, creator_type, creator_id, canonical_version, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  )
    .bind(artifactId, orgId, roomId, taskId, artifactCreatorType, artifactCreatorId, now, now)
    .run();
  await env.DB.prepare(
    `INSERT INTO github_installations (org_id, installation_id, account_login, created_at, revoked_at)
     VALUES (?, ?, 'hello-tako', ?, NULL)`,
  )
    .bind(orgId, installationId, now)
    .run();
  await env.DB.prepare(
    `INSERT INTO org_repos (org_id, repo_full_name, installation_id, default_branch, linked_by, created_at)
     VALUES (?, ?, ?, 'main', ?, ?)`,
  )
    .bind(orgId, REPO, installationId, actorId, now)
    .run();
  await env.DB.prepare(
    `INSERT INTO artifact_github_state (
       artifact_id, org_id, repo_full_name, pr_number, head_sha, ci_state, review_state,
       mergeable, lease_check, violation_paths_json, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'failure', 'unknown', 1, 'ok', '["src/old.ts"]', ?)`,
  )
    .bind(artifactId, orgId, REPO, prNumber, OLD_SHA, now)
    .run();
  return { artifactId, taskId, installationId, roomId, prNumber };
}

async function createEmployeeTaskWithLease(fixture: Fixture): Promise<{
  employeeId: string;
  taskId: string;
}> {
  const orgId = fixture.organization.id;
  const roomId = fixture.rooms[0]?.id;
  if (!roomId) throw new Error("Fixture room missing");
  const store = new FoundationStore(env.DB);
  const employee = await store.createEmployee(orgId, { displayName: "Webhook PR author" });
  const role = await store.getRoleByCode(orgId, "employee");
  if (!role) throw new Error("Employee role missing");
  const assigned = await organizationStub(orgId).assignRole({
    orgId,
    actorType: "human",
    actorId: fixture.human.user_id,
    employeeId: employee.id,
    roleId: role.id,
  });
  if (assigned.decision !== "ALLOW") throw new Error(assigned.reason);
  await env.DB.prepare(
    `INSERT INTO room_memberships (id, org_id, room_id, employee_id, status, joined_at, left_at)
     VALUES (?, ?, ?, ?, 'active', ?, NULL)`,
  )
    .bind(
      `rmem_${crypto.randomUUID().replaceAll("-", "")}`,
      orgId,
      roomId,
      employee.id,
      new Date().toISOString(),
    )
    .run();

  const tag = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const created = await taskStub(orgId).execute({
    orgId,
    actorType: "human",
    actorId: fixture.human.user_id,
    idempotencyKey: `wh_task_${tag}`,
    command: "create",
    taskId: null,
    assigneeId: null,
    title: "Webhook lease task",
    objective: "Verify synchronized pull request files",
    roomId,
    dependsOn: [],
  });
  if (created.decision !== "ALLOW" || !created.taskId) throw new Error(created.reason);
  const claimed = await taskStub(orgId).claim({
    orgId,
    employeeId: employee.id,
    taskId: created.taskId,
    idempotencyKey: `wh_claim_${tag}`,
  });
  if (claimed.decision !== "ALLOW") throw new Error(claimed.reason);
  for (const [command, suffix] of [
    ["ack", "ack"],
    ["start", "start"],
  ] as const) {
    const result = await taskStub(orgId).execute({
      orgId,
      actorType: "employee",
      actorId: employee.id,
      idempotencyKey: `wh_${suffix}_${tag}`,
      command,
      taskId: created.taskId,
      assigneeId: null,
      title: null,
      objective: null,
      roomId: null,
      dependsOn: [],
    });
    if (result.decision !== "ALLOW") throw new Error(result.reason);
  }
  const lease = await taskStub(orgId).acquireLease({
    orgId,
    employeeId: employee.id,
    taskId: created.taskId,
    repo: REPO,
    paths: ["src/owned/**"],
    idempotencyKey: `wh_lease_${tag}`,
  });
  if (lease.decision !== "ALLOW") throw new Error(lease.reason);
  return { employeeId: employee.id, taskId: created.taskId };
}

function payloadForPr(
  installationId: string,
  action: string,
  prNumber = 7,
  headSha = NEW_SHA,
  merged = false,
) {
  return JSON.stringify({
    action,
    installation: { id: Number(installationId) },
    repository: { full_name: REPO },
    pull_request: {
      number: prNumber,
      merged,
      mergeable: true,
      head: { sha: headSha },
    },
  });
}

describe("GitHub webhook authentication and projection", () => {
  it("verifies valid signatures and rejects missing, malformed, or incorrect signatures", async () => {
    const secret = crypto.randomUUID();
    const body = JSON.stringify({ action: "opened" });
    const signature = await sign(secret, body);
    expect(await verifyGitHubWebhookSignature(secret, body, signature)).toBe(true);
    const changedLastNibble = signature.endsWith("0") ? "1" : "0";
    expect(
      await verifyGitHubWebhookSignature(
        secret,
        body,
        `${signature.slice(0, -1)}${changedLastNibble}`,
      ),
    ).toBe(false);
    expect(await verifyGitHubWebhookSignature(secret, body, null)).toBe(false);
    expect(await verifyGitHubWebhookSignature(secret, body, "sha1=bad")).toBe(false);
  });

  it("rejects bad or missing signatures before accepting a delivery and deduplicates replayed IDs", async () => {
    const { app, bindings, secret } = testApp();
    const rawBody = "{}";
    const invalid = await deliver(
      app,
      bindings,
      rawBody,
      "ping",
      crypto.randomUUID(),
      "sha256=" + "0".repeat(64),
    );
    expect(invalid.status).toBe(401);
    const missing = await deliver(app, bindings, rawBody, "ping", crypto.randomUUID());
    expect(missing.status).toBe(401);

    const deliveryId = crypto.randomUUID();
    const signature = await sign(secret, rawBody);
    const first = await deliver(app, bindings, rawBody, "ping", deliveryId, signature);
    expect(first.status).toBe(202);
    expect(await first.json()).toMatchObject({ ok: true, handled: false });
    const second = await deliver(app, bindings, rawBody, "ping", deliveryId, signature);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ok: true, duplicate: true });
  });

  it("resets CI and lease projection on a new PR head and emits a room timeline event", async () => {
    const fixture = await provision(`github-webhook-sync-${crypto.randomUUID().slice(0, 12)}`);
    const seeded = await seedTrackedPr(fixture, "201");
    const { app, bindings, secret, events } = testApp();
    const rawBody = payloadForPr(seeded.installationId, "synchronize", seeded.prNumber, OLD_SHA);
    const response = await deliver(
      app,
      bindings,
      rawBody,
      "pull_request",
      crypto.randomUUID(),
      await sign(secret, rawBody),
    );
    expect(response.status).toBe(202);
    const state = await env.DB.prepare(
      "SELECT head_sha, ci_state, lease_check, violation_paths_json FROM artifact_github_state WHERE artifact_id = ?",
    )
      .bind(seeded.artifactId)
      .first<{
        head_sha: string;
        ci_state: string;
        lease_check: string;
        violation_paths_json: string;
      }>();
    expect(state).toEqual({
      head_sha: NEW_SHA,
      ci_state: "pending",
      lease_check: "unchecked",
      violation_paths_json: JSON.stringify({ paths: [], total: 0 }),
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      orgId: fixture.organization.id,
      roomId: seeded.roomId,
      type: "artifact.ci_updated",
      data: {
        artifact_id: seeded.artifactId,
        task_id: seeded.taskId,
        head_sha: NEW_SHA,
        ci_state: "pending",
        lease_check: "unchecked",
      },
    });
  });

  it("projects an externally merged pull request and emits a merge timeline event", async () => {
    const fixture = await provision(`github-webhook-merged-${crypto.randomUUID().slice(0, 12)}`);
    const seeded = await seedTrackedPr(fixture, "205");
    const { app, bindings, secret, events } = testApp();
    const rawBody = payloadForPr(seeded.installationId, "closed", seeded.prNumber, OLD_SHA, true);
    const response = await deliver(
      app,
      bindings,
      rawBody,
      "pull_request",
      crypto.randomUUID(),
      await sign(secret, rawBody),
    );
    expect(response.status).toBe(202);
    const state = await env.DB.prepare(
      "SELECT review_state, head_sha FROM artifact_github_state WHERE artifact_id = ?",
    )
      .bind(seeded.artifactId)
      .first<{ review_state: string; head_sha: string }>();
    expect(state).toEqual({ review_state: "merged", head_sha: OLD_SHA });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "artifact.merged",
        data: expect.objectContaining({
          artifact_id: seeded.artifactId,
          task_id: seeded.taskId,
          head_sha: OLD_SHA,
          source: "github_webhook",
        }),
      }),
    );
  });

  it("rechecks a real task lease on synchronize and records renamed paths outside its scope", async () => {
    const fixture = await provision(`github-webhook-lease-${crypto.randomUUID().slice(0, 12)}`);
    const owner = await createEmployeeTaskWithLease(fixture);
    const seeded = await seedTrackedPr(fixture, "204", owner);
    const renamedPath = "src/outside.ts";
    const { app, bindings, secret, events } = testApp({
      pullFiles: [
        {
          filename: renamedPath,
          previous_filename: "src/owned/original.ts",
          status: "renamed",
        },
      ],
    });
    const rawBody = payloadForPr(seeded.installationId, "synchronize", seeded.prNumber, OLD_SHA);
    const response = await deliver(
      app,
      bindings,
      rawBody,
      "pull_request",
      crypto.randomUUID(),
      await sign(secret, rawBody),
    );
    expect(response.status).toBe(202);

    const state = await env.DB.prepare(
      "SELECT head_sha, ci_state, lease_check, violation_paths_json FROM artifact_github_state WHERE artifact_id = ?",
    )
      .bind(seeded.artifactId)
      .first<{
        head_sha: string;
        ci_state: string;
        lease_check: string;
        violation_paths_json: string;
      }>();
    expect(state).toEqual({
      head_sha: NEW_SHA,
      ci_state: "pending",
      lease_check: "violation",
      violation_paths_json: JSON.stringify({ paths: [renamedPath], total: 1 }),
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "artifact.ci_updated",
        data: expect.objectContaining({
          artifact_id: seeded.artifactId,
          task_id: seeded.taskId,
          head_sha: NEW_SHA,
          ci_state: "pending",
          lease_check: "violation",
          violation_paths_json: JSON.stringify([renamedPath]),
          total_violation_paths: 1,
        }),
      }),
    );
  });

  it("projects pending, failing and successful checks and publishes review updates", async () => {
    const fixture = await provision(`github-webhook-checks-${crypto.randomUUID().slice(0, 12)}`);
    const seeded = await seedTrackedPr(fixture, "202");
    const { app, bindings, secret, events } = testApp({
      ciConclusions: ["failure", "success"],
      pullHeadSha: OLD_SHA,
    });
    const checkBody = JSON.stringify({
      action: "in_progress",
      installation: { id: Number(seeded.installationId) },
      repository: { full_name: REPO },
      check_suite: { head_sha: OLD_SHA },
    });
    const checkResponse = await deliver(
      app,
      bindings,
      checkBody,
      "check_suite",
      crypto.randomUUID(),
      await sign(secret, checkBody),
    );
    expect(checkResponse.status).toBe(202);
    let state = await env.DB.prepare(
      "SELECT ci_state FROM artifact_github_state WHERE artifact_id = ?",
    )
      .bind(seeded.artifactId)
      .first<{ ci_state: string }>();
    expect(state?.ci_state).toBe("pending");

    const failedCheckBody = JSON.stringify({
      action: "completed",
      installation: { id: Number(seeded.installationId) },
      repository: { full_name: REPO },
      check_run: { head_sha: OLD_SHA },
    });
    const failedCheckResponse = await deliver(
      app,
      bindings,
      failedCheckBody,
      "check_run",
      crypto.randomUUID(),
      await sign(secret, failedCheckBody),
    );
    expect(failedCheckResponse.status).toBe(202);
    state = await env.DB.prepare("SELECT ci_state FROM artifact_github_state WHERE artifact_id = ?")
      .bind(seeded.artifactId)
      .first<{ ci_state: string }>();
    expect(state?.ci_state).toBe("failure");

    const successfulCheckBody = failedCheckBody;
    const successfulCheckResponse = await deliver(
      app,
      bindings,
      successfulCheckBody,
      "check_run",
      crypto.randomUUID(),
      await sign(secret, successfulCheckBody),
    );
    expect(successfulCheckResponse.status).toBe(202);
    state = await env.DB.prepare("SELECT ci_state FROM artifact_github_state WHERE artifact_id = ?")
      .bind(seeded.artifactId)
      .first<{ ci_state: string }>();
    expect(state?.ci_state).toBe("success");

    const reviewBody = JSON.stringify({
      action: "submitted",
      installation: { id: Number(seeded.installationId) },
      repository: { full_name: REPO },
      pull_request: { number: seeded.prNumber },
      review: { state: "changes_requested" },
    });
    const reviewResponse = await deliver(
      app,
      bindings,
      reviewBody,
      "pull_request_review",
      crypto.randomUUID(),
      await sign(secret, reviewBody),
    );
    expect(reviewResponse.status).toBe(202);
    state = await env.DB.prepare(
      "SELECT review_state AS ci_state FROM artifact_github_state WHERE artifact_id = ?",
    )
      .bind(seeded.artifactId)
      .first<{ ci_state: string }>();
    expect(state?.ci_state).toBe("changes_requested");
    expect(events.map((event) => event.type)).toEqual([
      "artifact.ci_updated",
      "artifact.ci_updated",
      "artifact.ci_updated",
      "artifact.review_updated",
    ]);
  });

  it("marks linked installations revoked and CI state unknown when GitHub deletes an installation", async () => {
    const fixture = await provision(`github-webhook-delete-${crypto.randomUUID().slice(0, 12)}`);
    const seeded = await seedTrackedPr(fixture, "203");
    const { app, bindings, secret, events } = testApp();
    const rawBody = JSON.stringify({
      action: "deleted",
      installation: { id: Number(seeded.installationId) },
    });
    const response = await deliver(
      app,
      bindings,
      rawBody,
      "installation",
      crypto.randomUUID(),
      await sign(secret, rawBody),
    );
    expect(response.status).toBe(202);
    const installation = await env.DB.prepare(
      "SELECT revoked_at FROM github_installations WHERE installation_id = ?",
    )
      .bind(seeded.installationId)
      .first<{ revoked_at: string | null }>();
    const state = await env.DB.prepare(
      "SELECT ci_state FROM artifact_github_state WHERE artifact_id = ?",
    )
      .bind(seeded.artifactId)
      .first<{ ci_state: string }>();
    expect(installation?.revoked_at).toBeTruthy();
    expect(state?.ci_state).toBe("unknown");
    expect(events).toHaveLength(1);
    expect(events[0]?.data.reason).toBe("installation_revoked");
  });
});
