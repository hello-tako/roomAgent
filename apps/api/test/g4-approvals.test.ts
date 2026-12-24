import { buildTaskEvent, createId } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { dispatchA2APushNotifications } from "../src/a2a-route";
import { handleQueue } from "../src/events/consumer";
import { dispatchOrgWebhooks } from "../src/webhooks-route";
import { executeChatBridgeJob, type ChatBridgeQueueJob } from "../src/chat-bridges";
import { GitHubClient } from "../src/github-client";
import worker from "../src/index";
import {
  enqueueDomainPushJobs,
  executePushDeliveryJob,
  type PushDeliveryQueueJob,
} from "../src/push-queue";
import {
  authorizeRoomAction,
  externalApproval,
  managedRoomAction,
  requiresOutboundApproval,
} from "../src/room-approvals";
import { createStudio, hire, openBrowserSession, organizationStub, taskStub } from "./helpers";

const db = env.DB;
const off = Object.create(env, { V7_GATEWAY_ENABLED: { value: "0" } }) as Env;
const policy = "approval-policy";
const decision = (id: string) => `approvals/${id}/decision`;
const approve = { decision: "approve" };
const enable = { enabled: true };
const outbound = { require_outbound_approval: true };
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
  const e = Object.create(env, {
    AGENT_DELIVERY: { value: { send: invoke } },
    ENV: { value: "test", enumerable: true },
  }) as Env;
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
  const role = (role: string | null) => api(`roles/${user.id}`, { role });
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
  const request = async (bindings: Env = env, bearer = a.auth) => {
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
            authorization: `Bearer ${bearer}`,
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
    // A non-owner with V6 artifact.approve keeps that right in a role-less room.
    await a.api(policy, outbound);
    await a.api(policy, enable);
    await request(env, a.delegate);
    expect(merge).toHaveBeenCalledOnce();
    expect(await a.list()).toEqual([]);
    merge.mockClear();
    const noApprover = {
      error: {
        code: "MERGE_BLOCKED",
        reasons: ["APPROVAL_REQUIRED", "NO_INDEPENDENT_APPROVER"],
        message: expect.stringMatching(/assign another active human member.*approver/i),
      },
    };
    await a.role("member");
    expect(await request()).toEqual(noApprover);
    expect(merge).not.toHaveBeenCalled();
    await a.role("approver");
    expect(await request()).toEqual(blocked);
    const path = decision((await a.list())[0]!.id);
    expect((await a.api(path, approve)).status).toBe(403);
    expect((await a.api(path, approve, a.delegate)).status).toBe(200);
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
    expect((await a.role(null)).status).toBe(200);
    expect(await request()).toEqual(noApprover);
    await request(off);
    expect(merge).toHaveBeenCalledTimes(2);
  } finally {
    gh.mockRestore();
  }
});

it("keeps human merges on V6 until an approver or enabled role history exists", async () => {
  const a = await setup();
  const { orgId, roomId, e, api } = a;
  const input = {
    orgId,
    roomId,
    actorId: a.owner.actorId,
    action: "merge" as const,
    target: "placeholder-head",
  };
  const human = () => managedRoomAction(e, input, true);
  const read = async () => (await api(policy)).json();
  const disabled = {
    enabled: false,
    merge_approval_required: false,
    require_outbound_approval: false,
  };
  expect(await read()).toEqual(disabled);
  expect(await human()).toBe(true);
  await api(policy, enable);
  expect(await read()).toEqual({ ...disabled, enabled: true });
  expect(await human()).toBe(true);
  await api(policy, { enabled: false });
  expect((await api(policy, { enabled: "false" })).status).toBe(400);
  expect((await a.role("member")).status).toBe(200);
  expect(await read()).toEqual(disabled);
  expect(await human()).toBe(true);
  expect(await a.list()).toEqual([]);
  await api(policy, enable);
  expect(await human()).toBe(false);
  await api(policy, { enabled: false });
  expect(await human()).toBe(true);
  await a.role("approver");
  expect(await read()).toEqual({ ...disabled, merge_approval_required: true });
  expect(await human()).toBe(false);
  await a.role(null);
  expect(await read()).toEqual(disabled);
  expect(await human()).toBe(true);
  await sql("DELETE FROM room_activity WHERE org_id=? AND room_id=?", orgId, roomId);
  await api(policy, enable);
  expect(await read()).toEqual({ ...disabled, enabled: true, merge_approval_required: true });
  expect(await human()).toBe(false);
  await api(policy, { enabled: false });
  expect(await human()).toBe(true);
});

it("ignores nonexistent removals and audit history when deciding owner-only merges", async () => {
  const a = await setup();
  const { orgId, roomId, api } = a;
  const removals = async () =>
    (await (await api("audit")).json<{ events: { action: string }[] }>()).events.filter(
      (e) => e.action === "role.removed",
    );
  await api(policy, enable);
  expect((await a.role(null)).status).toBe(200);
  expect(await removals()).toHaveLength(0);
  await sql(
    `INSERT INTO room_activity(org_id,room_id,actor_id,action,subject) VALUES (?,?,?,'role.removed',?)`,
    orgId,
    roomId,
    a.owner.actorId,
    a.user.id,
  );
  const input = { ...a.owner, roomId, action: "merge" as const, target: "placeholder-head" };
  expect(await managedRoomAction(a.e, input, true)).toBe(true);
  expect(await a.list()).toEqual([]);
  await a.role("member");
  await a.role(null);
  await a.role(null);
  expect(await removals()).toHaveLength(2); // One seeded legacy event and one actual deletion.
  expect(await managedRoomAction(a.e, input, true)).toBe(false);
});

it("requires an agent merge approval even without explicit roles or an enabled policy", async () => {
  const a = await setup();
  const { orgId, roomId, actorId, e } = a;
  const agent = () =>
    managedRoomAction(e, { orgId, roomId, actorId, action: "merge", target: "placeholder-head" });
  expect(await agent()).toBe(false);
  expect((await a.api(decision((await a.list())[0]!.id), approve)).status).toBe(200);
  expect(await agent()).toBe(true);
  expect(await agent()).toBe(false);
  await a.api(`roles/${actorId}`, { role: "agent_readonly" });
  expect(await agent()).toBeNull();
});

it("persists outbound approval independently of the merge switch and audit retention", async () => {
  const a = await setup();
  const required = () => requiresOutboundApproval(a.e, a.orgId, a.roomId);
  await a.api(policy, { ...enable, ...outbound });
  await a.api(policy, { enabled: false });
  await sql("DELETE FROM room_activity WHERE org_id=? AND room_id=?", a.orgId, a.roomId);
  expect(await (await a.api(policy)).json()).toEqual({
    enabled: false,
    merge_approval_required: false,
    ...outbound,
  });
  expect(await required()).toBe(true);
  await a.api(policy, { require_outbound_approval: false });
  await sql(
    `INSERT INTO room_activity(org_id,room_id,actor_id,action,subject) VALUES (?,?,?,'approval.policy.outbound','true')`,
    a.orgId,
    a.roomId,
    a.owner.actorId,
  );
  expect(await required()).toBe(false);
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
    [policy, undefined],
    [policy, enable],
    [policy, outbound],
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

async function bridgeFixture() {
  const a = await setup();
  const { orgId, actorId, roomId } = a;
  const bridgeId = crypto.randomUUID();
  const emp = (await hire(a.store, orgId, "placeholder-bot")).id;
  await sql(
    `INSERT INTO room_memberships(id,org_id,room_id,employee_id,status,joined_at)
 VALUES (?,?,?,?,'active',datetime('now'))`,
    `rm_${crypto.randomUUID().replaceAll("-", "")}`,
    orgId,
    roomId,
    emp,
  );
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
  return { a, job, bridgeId };
}

it("dead-letters a delayed chat retry once without storing the message or resending", async () => {
  const { a, job } = await bridgeFixture();
  const send = vi.fn(async () => new Response(null, { status: 503 }));
  const deliver = (attempt: number) => executeChatBridgeJob(a.e, { ...job, attempt }, send);
  await a.api(policy, outbound);
  expect((await deliver(1)).outcome).toBe("approval_required");
  const { id } = (await a.list())[0]!;
  await a.api(decision(id), approve);
  expect((await deliver(1)).outcome).toBe("retried");
  await sql(
    "UPDATE room_approvals SET consumed_at=? WHERE id=?",
    new Date(Date.now() - 901_000).toISOString(),
    id,
  );
  expect((await deliver(2)).outcome).toBe("dead_letter");
  await deliver(2);
  expect(send).toHaveBeenCalledOnce();
  const rows = await db
    .prepare(
      "SELECT job_kind,last_error,payload_json FROM push_delivery_dead_letters WHERE org_id=?",
    )
    .bind(a.orgId)
    .all();
  expect(rows.results).toEqual([
    {
      job_kind: "chat_bridge",
      last_error: "APPROVAL_RECOVERY_EXPIRED",
      payload_json: expect.not.stringContaining(job.body),
    },
  ]);
});

it("stops rejected agent bridge jobs, then requeues only approved content and channel", async () => {
  const { a, job, bridgeId } = await bridgeFixture();
  const { e, actorId, api } = a;
  const send = vi.fn(async () => new Response("ok"));
  const deliver = (j = job) => executeChatBridgeJob(e, j, send);
  expect((await executeChatBridgeJob(off, job, send)).outcome).toBe("skipped");
  expect(await a.list()).toEqual([]);
  expect((await deliver()).outcome).toBe("delivered");
  send.mockClear();
  expect((await api(policy, outbound)).status).toBe(200);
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
  expect(await (await a.api(policy)).json()).toEqual({
    enabled: false,
    merge_approval_required: true,
    require_outbound_approval: false,
  });
  await a.api(policy, enable);
  expect((await a.api(policy, outbound, a.delegate)).status).toBe(403);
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
  const dns = vi.fn(async () => Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] }));
  const send = vi
    .fn(async () => new Response("ok"))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  const deliver = (j = job) =>
    executePushDeliveryJob(a.e, j, send, 5000, dns, { kind: "test", fetcher: send });
  expect((await deliver()).outcome).toBe("retried");
  send.mockClear().mockResolvedValueOnce(new Response(null, { status: 503 }));
  dns.mockClear();
  expect(await a.list()).toEqual([]);
  await a.api(policy, outbound);
  expect((await deliver()).outcome).toBe("approval_required");
  expect(
    (await executePushDeliveryJob(off, job, send, 5000, dns, { kind: "test", fetcher: send }))
      .outcome,
  ).toBe("skipped");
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
  ).toBe("approval_required");
  const direct = await dispatchOrgWebhooks(
    a.e,
    a.orgId,
    job.event_type,
    "placeholder-direct",
    { ...job.payload, room_id: a.roomId },
    send,
  );
  expect(direct).toMatchObject({ attempted: 0, blocked: 1 });
  expect(send).toHaveBeenCalledTimes(2);
  const delayed = { ...job, delivery_id: "placeholder-delayed", event_id: "delayed-event" };
  expect((await deliver(delayed)).outcome).toBe("approval_required");
  const pending = (await a.list()).find((r) => r.target.includes(":delayed-event:"))!;
  await a.api(decision(pending.id), approve);
  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect((await deliver(delayed)).outcome).toBe("retried");
  await sql(
    "UPDATE room_approvals SET consumed_at=? WHERE org_id=? AND status='consumed'",
    new Date(Date.now() - 901_000).toISOString(),
    a.orgId,
  );
  dns.mockClear();
  await deliver({ ...job, attempt: 2 }); // already delivered
  await deliver({ ...delayed, attempt: 3 }); // out of order
  const retry = { ...delayed, attempt: 2 };
  expect((await deliver(retry)).outcome).toBe("dead_letter");
  await deliver(retry);
  expect(dns).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(3);
  const letters = await db
    .prepare("SELECT event_id,last_error,attempts FROM push_delivery_dead_letters WHERE org_id=?")
    .bind(a.orgId)
    .all();
  expect(letters.results).toHaveLength(2);
  expect(letters.results).toEqual(
    expect.arrayContaining([
      {
        event_id: "placeholder-direct",
        last_error: "WORKERS_SOCKET_PINNING_UNAVAILABLE",
        attempts: 1,
      },
      { event_id: delayed.event_id, last_error: "APPROVAL_RECOVERY_EXPIRED", attempts: 2 },
    ]),
  );
  await a.api(policy, { require_outbound_approval: false });
  expect(await (await a.api(policy)).json()).toEqual({
    enabled: true,
    merge_approval_required: true,
    require_outbound_approval: false,
  });
  expect((await deliver({ ...job, delivery_id: "placeholder-new" })).outcome).toBe("delivered");
});

it("fails closed for direct Worker webhooks until socket-level pinning is available", async () => {
  const a = await setup();
  const endpointId = crypto.randomUUID();
  const eventId = "placeholder-worker-egress-blocked-event";
  await sql(
    `INSERT INTO webhook_endpoints
       (id, org_id, url, description, signing_secret, events_json, status, created_by, created_at, updated_at)
     VALUES (?, ?, 'https://placeholder-worker-egress.test', 'Test', 'placeholder-signing-secret', '["*"]', 'active', ?, datetime('now'), datetime('now'))`,
    endpointId,
    a.orgId,
    a.owner.actorId,
  );

  const untrustedFetcher = vi.fn<typeof fetch>();
  const result = await dispatchOrgWebhooks(
    a.e,
    a.orgId,
    "room.message.created",
    eventId,
    {},
    untrustedFetcher,
  );
  expect(result).toEqual({ attempted: 1, delivered: 0, failed: 0, blocked: 1 });
  expect(untrustedFetcher).not.toHaveBeenCalled();
  const delivery = await a.e.DB.prepare(
    "SELECT status, last_error FROM webhook_deliveries WHERE org_id=? AND endpoint_id=? AND event_id=?",
  )
    .bind(a.orgId, endpointId, eventId)
    .first<{ status: string; last_error: string }>();
  expect(delivery).toEqual({
    status: "blocked_ssrf",
    last_error: "WORKERS_SOCKET_PINNING_UNAVAILABLE",
  });
});

it("expires pending and approved requests at 24h and permits a fresh decision", async () => {
  const a = await setup();
  const run = () =>
    authorizeRoomAction(a.e, { ...a.owner, roomId: a.roomId, action: "delete", target: a.roomId });
  const age = async () => {
    const { id } = (await a.list())[0]!;
    await sql(
      "UPDATE room_approvals SET created_at=? WHERE id=?",
      new Date(Date.now() - 86_400_000).toISOString(),
      id,
    );
    expect((await a.list())[0]?.status).toBe("expired");
    return decision(id);
  };
  expect(await run()).toBe(false);
  expect((await a.api(await age(), approve)).status).toBe(409);
  expect(await run()).toBe(false);
  expect((await a.api(decision((await a.list())[0]!.id), approve)).status).toBe(200);
  await age();
  expect(await run()).toBe(false);
  expect((await a.list())[0]?.status).toBe("pending");
});

it("gates actual linked A2A pushes before DNS, recovers a crash after consume and deduplicates sends", async () => {
  const a = await setup();
  const rpc = async (method: string, params: unknown) => {
    const res = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${a.orgId}/a2a`, {
        method: "POST",
        headers: { authorization: `Bearer ${a.auth}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      a.e,
    );
    expect(res.status).toBe(200);
    return (await res.json<{ result: { id: string; task_id: string } }>()).result;
  };
  const { id, task_id } = await rpc("message/send", {
    room_id: a.roomId,
    employee_id: a.actorId,
    message: { parts: [{ text: "placeholder-task" }] },
  });
  expect(task_id).toBeTruthy();
  const origFetch = globalThis.fetch.bind(globalThis);
  const dohSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
      const isA = url.includes("type=A&") || url.endsWith("type=A");
      return Response.json(
        { Answer: isA ? [{ type: 1, data: "93.184.216.34" }] : [] },
        { status: 200, headers: { "content-type": "application/dns-json" } },
      );
    }
    return origFetch(input, init);
  });
  try {
    await rpc("tasks/pushNotificationConfig/set", {
      id,
      pushNotificationConfig: { url: "https://placeholder-a2a.test/push" },
    });
  } finally {
    dohSpy.mockRestore();
  }
  const event = buildTaskEvent({
    ...a.owner,
    command: "create",
    roomId: null,
    taskId: task_id,
    idempotencyKey: "placeholder-key",
    occurredAt: new Date().toISOString(),
    fromState: null,
    state: "CREATED",
    assigneeId: null,
    handoffCount: 0,
    humanReviewRequired: 0,
    pauseReason: null,
    version: 1,
  });
  await enqueueDomainPushJobs(a.e, event);
  const job = a.invoke.mock.calls[0]![0] as PushDeliveryQueueJob;
  expect(job.job_kind).toBe("a2a_push");
  const dns = vi.fn(async () => Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] }));
  const send = vi.fn(async () => new Response("ok"));
  const deliver = (j = job) =>
    executePushDeliveryJob(a.e, j, send, 5000, dns, { kind: "test", fetcher: send });
  expect((await deliver()).outcome).toBe("delivered");
  send.mockClear();
  dns.mockClear();
  await a.api(policy, outbound);
  expect((await deliver()).outcome).toBe("approval_required");
  expect(dns).not.toHaveBeenCalled();
  // Creating the linked task also emits a separate event on the background queue.
  const pending = async (eventId: string) =>
    (await a.list()).filter(
      (r) => r.status === "pending" && r.target.startsWith(`a2a_push:${id}:${eventId}:`),
    );
  const queued = await pending(job.event_id);
  expect(queued).toHaveLength(1);
  const row = queued[0]!;
  expect(
    await dispatchA2APushNotifications(
      a.e,
      a.orgId,
      task_id,
      "task.updated",
      { actor_id: a.actorId },
      send,
      5000,
      dns,
      { kind: "test", fetcher: send },
    ),
  ).toEqual({ attempted: 0, delivered: 0 });
  expect(await pending(job.event_id)).toHaveLength(1);
  expect(await pending(`${task_id}:task.updated`)).toHaveLength(1);
  await a.api(decision(row.id), approve);
  expect(a.invoke).toHaveBeenLastCalledWith(job);
  // Simulate process death immediately after claiming the approved job, before network I/O.
  expect(
    await authorizeRoomAction(a.e, {
      ...a.owner,
      roomId: a.roomId,
      action: "external",
      target: row.target,
      job,
    }),
  ).toBe(true);
  expect((await deliver({ ...job, delivery_id: "placeholder-different" })).outcome).toBe(
    "approval_required",
  );
  expect(send).not.toHaveBeenCalled();
  await sql(
    "UPDATE room_approvals SET retry_attempt=-1,dispatched_at=? WHERE id=?",
    new Date().toISOString(),
    row.id,
  );
  const retry = vi.fn(),
    ack = vi.fn();
  await handleQueue(
    {
      queue: "placeholder-agent-delivery",
      messages: [{ body: job, retry, ack }],
    } as unknown as MessageBatch<unknown>,
    a.e,
    undefined,
    { kind: "test", fetcher: send },
  );
  expect(retry).toHaveBeenCalledWith({ delaySeconds: 16 });
  expect(ack).not.toHaveBeenCalled();
  await sql(
    "UPDATE room_approvals SET dispatched_at=? WHERE id=?",
    new Date(Date.now() - 16_000).toISOString(),
    row.id,
  );
  const outcomes = await Promise.allSettled([deliver(), deliver()]);
  expect(outcomes).toContainEqual(
    expect.objectContaining({
      status: "fulfilled",
      value: expect.objectContaining({ outcome: "delivered" }),
    }),
  );
  await deliver();
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith(
    "https://placeholder-a2a.test/push",
    expect.objectContaining({
      headers: expect.objectContaining({ "x-kumiro-delivery": job.delivery_id }),
    }),
  );
});

it.each([
  { age: 86_400_000, consumed: 60_000, reason: "24h request lifetime" },
  { age: 1_800_000, consumed: 900_000, reason: "15m recovery window" },
])("stops all consumed external claims at the $reason", async ({ age, consumed }) => {
  const a = await setup();
  await a.api(policy, outbound);
  const job = { org_id: a.orgId, attempt: 1, delivery_id: "placeholder-delivery" };
  const claim = (attempt: number) =>
    externalApproval(a.e, { ...job, attempt }, a.roomId, a.owner.actorId, "placeholder-hook");
  expect(await claim(1)).toBeNull();
  const { id } = (await a.list())[0]!;
  expect((await a.api(decision(id), approve)).status).toBe(200);
  const first = await claim(1);
  expect(first?.finish).toBeDefined();
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  await sql(
    "UPDATE room_approvals SET created_at=?,consumed_at=? WHERE id=?",
    ago(age),
    ago(consumed),
    id,
  );
  // A busy claim must stop retrying too, even if its lease is still fresh.
  expect(await claim(1)).toBeNull();
  await first!.finish!(true);
  if (consumed >= 900_000) expect(await claim(2)).toEqual({ expiredApprovalId: id });
  else expect(await claim(2)).toBeNull();
  await sql("UPDATE room_approvals SET dispatched_at=? WHERE id=?", ago(16_000), id);
  expect(await claim(1)).toBeNull();
  await sql("UPDATE room_approvals SET retry_attempt=-1 WHERE id=?", id);
  expect(await claim(1)).toBeNull();
  await sql("UPDATE room_approvals SET retry_attempt=NULL WHERE id=?", id);
  expect(await claim(1)).toBeNull();
  expect(await a.list()).toEqual([expect.objectContaining({ id, status: "consumed" })]);
});

it("limits retries to attempts 1 through 5 and recovers an unpublished retry for the same delivery", async () => {
  const a = await setup();
  await a.api(policy, outbound);
  const claim = (attempt: number, delivery_id = "placeholder-delivery") => {
    const job = { org_id: a.orgId, attempt, delivery_id };
    return externalApproval(a.e, job, a.roomId, a.owner.actorId, "placeholder-hook");
  };
  for (const attempt of [-1, 0, 1.5, 6]) expect(await claim(attempt)).toBeNull();
  expect(await a.list()).toEqual([]);
  expect(await claim(1)).toBeNull();
  const { id } = (await a.list())[0]!;
  await a.api(decision(id), approve);
  const first = await claim(1);
  await first!.finish!(true);
  expect(await claim(3)).toBeNull();
  await sql(
    "UPDATE room_approvals SET dispatched_at=? WHERE id=?",
    new Date(Date.now() - 16_000).toISOString(),
    id,
  );
  expect(await claim(1, "placeholder-other")).toBeNull();
  for (let attempt = 1; attempt <= 5; attempt++) {
    const retry = await claim(attempt);
    expect(retry?.finish).toBeDefined();
    await retry!.finish!(attempt < 5);
  }
  expect(await claim(5)).toBeNull();
  expect(await claim(1)).toBeNull();
});

it("keeps employee-triggered agent wakes independent of outbound policy", async () => {
  const a = await setup();
  const id = crypto.randomUUID();
  await sql(
    `INSERT INTO agent_push_targets (id,org_id,employee_id,kind,url,signing_secret,events_json,status,created_by_user_id,created_at,updated_at)
    VALUES (?,?,?,'webhook','https://placeholder-agent.test','placeholder-key','["room.message.created"]','active',?,datetime('now'),datetime('now'))`,
    id,
    a.orgId,
    a.actorId,
    a.owner.actorId,
  );
  const job: PushDeliveryQueueJob = {
    kind: "v7_push_delivery",
    job_kind: "agent_push",
    org_id: a.orgId,
    room_id: a.roomId,
    target_id: id,
    event_id: "placeholder-event",
    delivery_id: "placeholder-wake",
    event_type: "room.message.created",
    payload: { actor_type: "employee", actor_id: a.actorId },
    attempt: 1,
  };
  const wakeFetcher: typeof fetch = async () => new Response("ok");
  const wakeDns: typeof fetch = async () =>
    Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
  const wake = () =>
    executePushDeliveryJob(a.e, job, wakeFetcher, 5000, wakeDns, {
      kind: "test",
      fetcher: wakeFetcher,
    });
  expect((await wake()).outcome).toBe("delivered");
  await a.api(policy, outbound);
  expect((await wake()).outcome).toBe("delivered");
  expect(await a.list()).toEqual([]);
});
