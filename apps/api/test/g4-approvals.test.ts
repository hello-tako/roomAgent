import { createId } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { executeChatBridgeJob, type ChatBridgeQueueJob } from "../src/chat-bridges";
import { GitHubClient } from "../src/github-client";
import worker from "../src/index";
import { executePushDeliveryJob, type PushDeliveryQueueJob } from "../src/push-queue";
import { authorizeRoomAction } from "../src/room-approvals";
import { createStudio, hire, openBrowserSession, organizationStub, taskStub } from "./helpers";

const db = env.DB;
const off = Object.create(env, { V7_GATEWAY_ENABLED: { value: "0" } }) as Env;
const policy = "approval-policy";
const decision = (id: string) => `approvals/${id}/decision`;
const approve = { decision: "approve" };
const enable = { enabled: true };
const sql = (query: string, ...args: string[]) =>
  db
    .prepare(query)
    .bind(...args)
    .run();
async function setup() {
  const { org, store } = await createStudio("placeholder-approvals");
  const orgId = org.id;
  const owner = { orgId, actorId: org.createdByUserId, actorType: "human" as const };
  const stub = organizationStub(orgId);
  const token = async (actorId: string) =>
    (await stub.issueHumanSession({ ...owner, actorId, ttlSeconds: 600 })).token!;
  const auth = await token(owner.actorId);
  const roomId = (await store.createRoom(orgId, { name: "placeholder-room", departmentId: null }))
    .id;
  const actorId = (await hire(store, orgId, "placeholder-worker")).id;
  await stub.adoptEmployee({ ...owner, employeeId: actorId });
  await stub.assignRole({
    ...owner,
    employeeId: actorId,
    roleId: (await store.getRoleByCode(orgId, "employee"))!.id,
  });
  await store.addRoomMember(orgId, roomId, actorId);
  const invoke = vi.fn<(job: unknown) => Promise<void>>().mockResolvedValue(undefined);
  const e = Object.create(env, { AGENT_DELIVERY: { value: { send: invoke } } }) as Env;
  const api = (
    route: string,
    body?: unknown,
    bearer = auth,
    room = roomId,
    bindings = e,
    employee?: string,
  ) =>
    worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${orgId}/rooms/${room}/ops/${route}`, {
        method: body === undefined ? "GET" : route.startsWith("approvals/") ? "POST" : "PUT",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
          ...(employee ? { "x-employee-id": employee } : {}),
        },
        body: JSON.stringify(body),
      }),
      bindings,
    );
  const list = async () =>
    (
      await (
        await api("approvals")
      ).json<{ approvals: { id: string; status: string; target: string; decided_by: string }[] }>()
    ).approvals;
  const user = await store.createHumanUser({ displayName: "placeholder-delegate" });
  await stub.upsertHumanMember({ ...owner, targetUserId: user.id, role: "member" });
  const delegate = await token(user.id);
  const role = (role: string) => api(`roles/${user.id}`, { role });
  return {
    store,
    org,
    orgId,
    roomId,
    actorId,
    owner,
    api,
    list,
    auth,
    e,
    invoke,
    delegate,
    role,
    user,
  };
}

it("requires an exact approved head for managed merges and leaves V6 merge behavior intact", async () => {
  const a = await setup();
  await a.api(policy, enable);
  const { orgId, roomId, owner, actorId } = a;
  const task = await taskStub(orgId).execute({
    ...owner,
    command: "create",
    taskId: null,
    assigneeId: null,
    title: "placeholder-task",
    objective: "placeholder-goal",
    roomId,
    dependsOn: [],
    completionPolicy: "NONE",
    idempotencyKey: "placeholder-create",
  });
  const artifact = createId("art");
  const repo = "placeholder-owner/placeholder-repo";
  const install = crypto.randomUUID();
  let sha = "a".repeat(40);
  await sql(
    `INSERT INTO artifacts(id,org_id,room_id,task_id,creator_type,creator_id,canonical_version,created_at,updated_at) VALUES (?,?,?,?,'employee',?,1,datetime('now'),datetime('now'))`,
    artifact,
    orgId,
    roomId,
    task.taskId!,
    actorId,
  );
  await sql(
    `INSERT INTO github_installations VALUES (?,?,'placeholder-account',datetime('now'),NULL)`,
    orgId,
    install,
  );
  await sql(
    `INSERT INTO org_repos VALUES (?,?,?,'main',?,datetime('now'))`,
    orgId,
    repo,
    install,
    owner.actorId,
  );
  await sql(
    `INSERT INTO artifact_github_state (artifact_id,org_id,repo_full_name,pr_number,head_sha,updated_at) VALUES (?,?,?,1,?,datetime('now'))`,
    artifact,
    orgId,
    repo,
    sha,
  );
  const merge = vi.fn(() => Response.json({ merged: false }));
  const gh = vi.spyOn(GitHubClient.prototype, "request").mockImplementation(async (_, path) => {
    if (path.endsWith("/merge")) return merge();
    if (path.includes("/files?")) return Response.json([{ filename: "placeholder.ts" }]);
    if (path.includes("/protection/")) return new Response(null, { status: 404 });
    if (path.includes("/check-runs?"))
      return Response.json({
        total_count: 1,
        check_runs: [{ name: "placeholder-unit", status: "completed", conclusion: "success" }],
      });
    if (path.includes("/statuses")) return Response.json([]);
    return Response.json({
      base: { ref: "main", repo: { full_name: repo } },
      head: { sha, repo: { full_name: repo, fork: false } },
      changed_files: 1,
      mergeable: true,
      merged: false,
      state: "open",
    });
  });
  const request = async (bindings: Env = env) => {
    const e = Object.create(bindings, {
      GITHUB_APP_ID: { value: "placeholder-app" },
      GITHUB_APP_PRIVATE_KEY: { value: "placeholder-key" },
      GITHUB_WEBHOOK_SECRET: { value: "placeholder-hook" },
      TASK: {
        value: {
          getByName: () => ({ checkPathsCoveredByLease: async () => ({ decision: "ALLOW" }) }),
        },
      },
    });
    const res = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgId}/artifacts/${artifact}/approve-merge`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${a.auth}`,
            "x-idempotency-key": "placeholder-merge",
            "content-type": "application/json",
          },
          body: JSON.stringify({ head_sha: sha }),
        },
      ),
      e,
    );
    return res.json();
  };
  try {
    const blocked = { error: { code: "MERGE_BLOCKED", reasons: ["APPROVAL_REQUIRED"] } };
    expect(await request()).toEqual(blocked);
    await a.api(decision((await a.list())[0]!.id), approve);
    const change = async (char: string) => {
      sha = char.repeat(40);
      await sql("UPDATE artifact_github_state SET head_sha=? WHERE artifact_id=?", sha, artifact);
    };
    await change("b");
    expect(await request()).toEqual(blocked);
    expect(merge).not.toHaveBeenCalled();
    await change("a");
    await request();
    expect(merge).toHaveBeenCalledTimes(1);
    expect(await request()).toEqual(blocked);
    await request(off);
    expect(merge).toHaveBeenCalledTimes(2);
  } finally {
    gh.mockRestore();
  }
});

it("isolates all approval routes by flag, organization and active room membership", async () => {
  const a = await setup(),
    b = await setup();
  const input = { ...a.owner, roomId: a.roomId, action: "delete" as const, target: a.roomId };
  expect(await authorizeRoomAction(off, input)).toBe(false);
  expect(await a.list()).toEqual([]);
  expect(await authorizeRoomAction(a.e, input)).toBe(false);
  const id = (await a.list())[0]!.id;
  for (const [route, body] of [
    [policy, enable],
    ["approvals", undefined],
    [decision(id), approve],
  ] as const) {
    expect((await a.api(route, body, a.auth, a.roomId, off)).status).toBe(404);
    expect((await b.api(route, body, b.auth, a.roomId)).status).toBe(404);
    expect((await a.api(route, body, a.delegate)).status).toBe(403);
  }
  expect((await b.api(decision(id), approve)).status).toBe(404);
  expect((await a.role("approver")).status).toBe(200);
  expect((await a.api(policy, enable, a.delegate)).status).toBe(403);
  expect((await a.api(decision(id), approve, a.delegate)).status).toBe(403);
  expect((await a.api(decision(id), approve)).status).toBe(200);
  expect(await authorizeRoomAction(a.e, input)).toBe(true);
  expect(await authorizeRoomAction(a.e, input)).toBe(false);
  expect(a.invoke).not.toHaveBeenCalled();
  const audit = await (
    await a.api("audit")
  ).json<{ events: { subject: string; action: string }[] }>();
  expect(audit.events.filter((e) => e.subject === id).map((e) => e.action)).toEqual([
    "approval.delete.consumed",
    "approval.delete.approved",
    "approval.delete.pending",
  ]);
});

it("binds the runner to the actor, target and exact payload and consumes only once", async () => {
  const a = await setup();
  const { orgId, roomId, actorId, e, api } = a;
  const job = {
    kind: "v7_hosted_runner",
    org_id: orgId,
    room_id: roomId,
    employee_id: actorId,
    body: "placeholder-private",
    actor_type: "human",
    actor_id: a.owner.actorId,
    trigger_seq: -20261214,
    trigger_event_id: "daily_20261214",
    attempt: 1,
  };
  const input = {
    orgId,
    roomId,
    actorId,
    action: "runner" as const,
    target: "placeholder-cost",
    job,
  };
  const run = (extra: Partial<typeof input> = {}) => authorizeRoomAction(e, { ...input, ...extra });
  expect(await Promise.all([run(), run()])).toEqual([false, false]);
  const rows = await a.list();
  expect(rows).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain(job.body);
  const path = decision(rows[0]!.id);
  const emp = await openBrowserSession(a.org, actorId);
  expect((await api("approvals", undefined, emp.token, roomId, e, actorId)).status).toBe(200);
  expect((await api(path, approve, emp.token, roomId, e, actorId)).status).toBe(403);
  await a.role("member");
  expect((await api(path, approve, a.delegate)).status).toBe(403);
  await a.role("approver");
  expect((await api(path, { decision: "invalid" }, a.delegate)).status).toBe(400);
  expect(a.invoke).not.toHaveBeenCalled();
  a.invoke.mockRejectedValueOnce(new Error("placeholder-offline"));
  expect((await api(path, approve, a.delegate)).status).toBe(503);
  expect((await a.list())[0]).toMatchObject({ status: "approved", decided_by: a.user.id });
  const decisions = await Promise.all([
    api(path, approve, a.delegate),
    api(path, approve, a.delegate),
  ]);
  expect(decisions.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(a.invoke).toHaveBeenCalledTimes(2);
  expect(a.invoke).toHaveBeenLastCalledWith(job);
  expect((await api(path, approve, a.delegate)).status).toBe(409);
  expect(await run({ job: { ...job, body: "placeholder-other" } })).toBe(false);
  expect(await run({ actorId: a.owner.actorId })).toBe(false);
  expect(await run({ target: "placeholder-higher" })).toBe(false);
  const results = await Promise.all([run({ job: { ...job, attempt: 2 } }), run()]);
  expect(results.sort()).toEqual([false, true]);
  expect(await run()).toBe(false);
  await expect(run({ job: { ...job, body: "x".repeat(65536) } })).rejects.toThrow("JOB_TOO_LARGE");
});

it("stops rejected agent bridge jobs, then requeues only approved content and channel", async () => {
  const a = await setup();
  const { e, orgId, actorId, roomId, api } = a;
  // Even without custom roles, employee messages must wait for human review.
  const bridgeId = crypto.randomUUID();
  const emp = (await hire(a.store, orgId, "placeholder-bot")).id;
  await sql(
    `INSERT INTO chat_app_bridges(id,org_id,room_id,employee_id,platform,external_channel_id,bot_token_enc,webhook_secret_enc,bot_token_hint,created_by_user_id,created_at,updated_at)
 VALUES (?,?,?,?,'telegram','placeholder-channel','placeholder-bot','placeholder-hook','placeholder-hint',?,datetime('now'),datetime('now'))`,
    bridgeId,
    orgId,
    roomId,
    emp,
    a.owner.actorId,
  );
  const job: ChatBridgeQueueJob = {
    kind: "v7_chat_bridge_outbound",
    org_id: orgId,
    room_id: roomId,
    employee_id: emp,
    actor_id: actorId,
    actor_type: "employee",
    event_id: "placeholder-event",
    bridge_id: bridgeId,
    body: "placeholder-body",
    seq: 1,
    attempt: 1,
  };
  const send = vi.fn(async () => new Response("ok"));
  const deliver = (j = job) => executeChatBridgeJob(e, j, send);
  expect((await executeChatBridgeJob(off, job, send)).outcome).toBe("skipped");
  expect(await a.list()).toEqual([]);
  expect((await deliver()).outcome).toBe("approval_required");
  const path = decision((await a.list())[0]!.id);
  expect((await api(path, { decision: "reject" })).status).toBe(200);
  expect((await api(path, approve)).status).toBe(409);
  await deliver();
  expect(a.invoke).not.toHaveBeenCalled();
  job.seq++;
  await deliver();
  await api(decision((await a.list())[0]!.id), approve);
  expect(a.invoke).toHaveBeenCalledWith(job);
  await sql(
    "UPDATE chat_app_bridges SET external_channel_id='placeholder-other' WHERE id=?",
    bridgeId,
  );
  expect((await deliver()).outcome).toBe("approval_required");
  await sql(
    "UPDATE chat_app_bridges SET external_channel_id='placeholder-channel' WHERE id=?",
    bridgeId,
  );
  expect((await deliver({ ...job, body: "placeholder-other" })).outcome).toBe("approval_required");
  expect(send).not.toHaveBeenCalled();
  await api(`roles/${actorId}`, { role: "agent_readonly" });
  expect((await deliver()).outcome).toBe("approval_required");
  expect(send).not.toHaveBeenCalled();
  await api(`roles/${actorId}`, { role: "member" });
  expect((await deliver()).outcome).toBe("delivered");
  await deliver();
  expect(send).toHaveBeenCalledTimes(1);
});

it("gates room webhooks before DNS, preserves one backoff retry and binds the destination", async () => {
  const a = await setup();
  await a.role("approver");
  const id = crypto.randomUUID();
  await sql(
    `INSERT INTO webhook_endpoints (id,org_id,url,signing_secret,created_by,created_at,updated_at) VALUES (?,?,'https://placeholder-hook.test','placeholder-key',?,datetime('now'),datetime('now'))`,
    id,
    a.orgId,
    a.owner.actorId,
  );
  const job: PushDeliveryQueueJob = {
    kind: "v7_push_delivery",
    job_kind: "org_webhook",
    org_id: a.orgId,
    room_id: a.roomId,
    target_id: id,
    event_id: "placeholder-event",
    delivery_id: "placeholder-delivery",
    event_type: "room.message.created",
    payload: { actor_type: "employee", actor_id: a.actorId, body: "placeholder-text" },
    attempt: 1,
  };
  const dns = vi.fn(async () => Response.json({ Answer: [] }));
  const send = vi
    .fn(async () => new Response("ok"))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  const deliver = (j = job) => executePushDeliveryJob(a.e, j, send, 5000, dns);
  expect((await deliver()).outcome).toBe("approval_required");
  expect((await executePushDeliveryJob(off, job, send, 5000, dns)).outcome).toBe("skipped");
  expect(dns).not.toHaveBeenCalled();
  await a.api(decision((await a.list())[0]!.id), approve);
  expect(a.invoke).toHaveBeenCalledWith(job);
  await sql("UPDATE webhook_endpoints SET url='https://placeholder-other.test' WHERE id=?", id);
  expect((await deliver()).outcome).toBe("approval_required");
  expect(send).not.toHaveBeenCalled();
  await sql("UPDATE webhook_endpoints SET url='https://placeholder-hook.test' WHERE id=?", id);
  expect((await deliver()).outcome).toBe("retried");
  expect((await deliver({ ...job, attempt: 2 })).outcome).toBe("delivered");
  await deliver({ ...job, attempt: 2 });
  expect(send).toHaveBeenCalledTimes(2);
  expect(
    (await deliver({ ...job, payload: { actor_type: "human", actor_id: a.owner.actorId } }))
      .outcome,
  ).toBe("delivered");
});
