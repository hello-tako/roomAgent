import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { executeHostedRunnerJob } from "../src/hosted-runner";
import worker from "../src/index";
import type { HostedRunnerQueueJob } from "../src/push-queue";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const cap = { monthly_budget_cents: 100 };
const off = Object.create(env, {
  V7_GATEWAY_ENABLED: { value: "0" },
}) as Env;
async function setup() {
  const { org, store } = await createStudio("placeholder-budget");
  const orgId = org.id,
    od = organizationStub(orgId);
  const owner = { orgId, actorId: org.createdByUserId, actorType: "human" as const };
  const roomId = (await store.createRoom(orgId, { name: "placeholder-room", departmentId: null }))
    .id;
  const stub = roomStub(orgId, roomId);
  const employeeId = (await hire(store, orgId, "placeholder-agent")).id;
  await od.adoptEmployee({ ...owner, employeeId });
  await od.assignRole({
    ...owner,
    employeeId,
    roleId: (await store.getRoleByCode(orgId, "employee"))!.id,
  });
  await stub.join({ ...owner, roomId, employeeId });
  const body = "placeholder-message";
  const { event } = await stub.postMessage({
    ...owner,
    roomId,
    body,
    idempotencyKey: "placeholder-message",
  });
  const token = async (actorId: string) =>
    (await od.issueHumanSession({ ...owner, actorId, ttlSeconds: 600 })).token!;
  const auth = await token(owner.actorId);
  const queued: HostedRunnerQueueJob[] = [];
  const e = Object.create(env, {
    AGENT_DELIVERY: { value: { send: async (j: HostedRunnerQueueJob) => void queued.push(j) } },
    WEBHOOK_ENCRYPTION_KEY: { value: "placeholder-encryption-key" },
  }) as Env;
  const api = (route: string, data?: unknown, bearer = auth, room = roomId, bindings = e) =>
    worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgId}/${route === "runner" ? `agents/${employeeId}/runner` : `rooms/${room}/ops/${route}`}`,
        {
          method: data === undefined ? "GET" : route.endsWith("decision") ? "POST" : "PUT",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify(data),
        },
      ),
      bindings,
    );
  const job: HostedRunnerQueueJob = {
    kind: "v7_hosted_runner",
    org_id: orgId,
    room_id: roomId,
    employee_id: employeeId,
    actor_type: "human",
    actor_id: owner.actorId,
    trigger_seq: event!.seq,
    trigger_event_id: event!.event_id,
    body,
    attempt: 1,
  };
  const provider = vi.fn(async () =>
    Response.json({
      choices: [{ message: { content: "placeholder-result" } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    }),
  );
  const run = (j = job, bindings = e) => executeHostedRunnerJob(bindings, j, provider);
  const configure = async (system_prompt = "") =>
    expect(
      (
        await api("runner", {
          provider: "openai",
          model: "gpt-4o",
          api_key: "placeholder-key",
          system_prompt,
        })
      ).status,
    ).toBe(200);
  return {
    api,
    owner,
    store,
    od,
    token,
    roomId,
    employeeId,
    e,
    job,
    stub,
    provider,
    run,
    configure,
    queued,
  };
}

it("posts a hosted runner reply without an OAuth scope request", async () => {
  const s = await setup();
  await s.configure();
  expect((await s.run()).outcome).toBe("completed");
  const history = await s.stub.history({ ...s.owner, roomId: s.roomId });
  expect(
    history.events.some(
      (event) => event.data.actor_id === s.employeeId && event.data.body === "placeholder-result",
    ),
  ).toBe(true);
});

it("skips a delayed job when the stored message excludes this runner", async () => {
  const s = await setup();
  await s.configure();
  const { event } = await s.stub.postMessage({
    ...s.owner,
    roomId: s.roomId,
    body: "@here",
    idempotencyKey: "placeholder-here",
  });
  const result = await s.run({
    ...s.job,
    trigger_seq: event!.seq,
    trigger_event_id: event!.event_id,
  });
  expect(result.outcome).toBe("skipped");
  expect(s.provider).not.toHaveBeenCalled();
});

it("isolates budget and usage by org, room membership and V7 gate", async () => {
  const a = await setup(),
    b = await setup();
  const user = await a.store.createHumanUser({ displayName: "placeholder-outsider" });
  await a.od.upsertHumanMember({ ...a.owner, targetUserId: user.id, role: "member" });
  const other = await a.token(user.id);
  for (const [route, body] of [
    ["budget", undefined],
    ["budget", cap],
    ["usage", undefined],
  ] as const) {
    expect((await a.api(route, body, undefined, b.roomId)).status).toBe(404);
    expect((await a.api(route, body, other)).status).toBe(403);
    expect((await a.api(route, body, undefined, a.roomId, off)).status).toBe(404);
  }
  expect((await a.api("budget", { ...cap, summary_employee_id: b.employeeId })).status).toBe(404);
  expect((await a.api("budget", { ...cap, approval_threshold_cents: -1 })).status).toBe(400);
  expect((await a.api("usage?period_key=2026-13")).status).toBe(400);
  expect(await (await a.api("budget")).json()).toEqual({ budget: null });
  await a.api(`roles/${user.id}`, { role: "approver" });
  expect((await a.api("budget", cap, other)).status).toBe(403);
});

it("limits concurrent reservations and retries, and reports settled per-agent costs and tokens", async () => {
  const a = await setup();
  await a.configure();
  const limit = { monthly_budget_cents: 2 };
  expect((await a.api("budget", limit)).status).toBe(200);
  expect(await (await a.api("budget")).json()).toMatchObject({ budget: limit });
  expect((await a.run(a.job, off)).outcome).toBe("skipped");
  const next = { ...a.job, trigger_seq: a.job.trigger_seq + 1 };
  const first = deferred<Response>();
  const started = deferred<void>();
  a.provider.mockImplementationOnce(() => {
    started.resolve();
    return first.promise;
  });
  const pending = a.run();
  await started.promise;
  expect((await a.run(next)).outcome).toBe("budget_exceeded");
  expect((await a.run({ ...next, replay: true })).outcome).toBe("budget_exceeded");
  first.resolve(
    Response.json({
      choices: [{ message: { content: "placeholder-ok" } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    }),
  );
  expect((await pending).outcome).toBe("completed");
  expect(a.provider).toHaveBeenCalledTimes(1);
  const totals = { runs: 1, prompt_tokens: 100, completion_tokens: 50, cost_cents: 0.075 };
  expect(await (await a.api("usage")).json()).toMatchObject({
    room: totals,
    agents: [{ ...totals, employee_id: a.employeeId }],
  });
  const audit = await (
    await a.api("audit")
  ).json<{ events: { actor_id: string; action: string }[] }>();
  expect(audit.events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ actor_id: a.owner.actorId, action: "budget.set" }),
      expect.objectContaining({ actor_id: a.employeeId, action: "runner.running" }),
      expect.objectContaining({ actor_id: a.employeeId, action: "runner.completed" }),
      expect.objectContaining({ actor_id: a.employeeId, action: "runner.budget_exceeded" }),
    ]),
  );
  expect(JSON.stringify(audit)).not.toContain(a.job.body);
  expect(await (await a.api("usage?period_key=2001-01")).json()).toMatchObject({
    room: { runs: 0 },
    agents: [],
  });
});

it("binds approval to job and configuration, ignoring transport attempts", async () => {
  const a = await setup();
  await a.configure("placeholder-first");
  await a.api("budget", { ...cap, approval_threshold_cents: 0 });
  const approve = async () => {
    const { approvals } = await (
      await a.api("approvals")
    ).json<{ approvals: { id: string; status: string }[] }>();
    const pending = approvals.filter((r) => r.status === "pending");
    expect(pending).toHaveLength(1);
    expect(
      (await a.api(`approvals/${pending[0]!.id}/decision`, { decision: "approve" })).status,
    ).toBe(200);
  };
  expect((await a.run()).outcome).toBe("approval_required");
  expect((await a.run({ ...a.job, attempt: 2 })).outcome).toBe("approval_required");
  await approve();
  await a.configure("placeholder-other");
  expect((await a.run(a.queued[0]!)).outcome).toBe("approval_required");
  await approve();
  expect((await a.run({ ...a.job, body: "placeholder-changed" })).outcome).toBe(
    "approval_required",
  );
  expect(a.provider).not.toHaveBeenCalled();
  expect((await a.run({ ...a.queued[1]!, attempt: 3, replay: true })).outcome).toBe("completed");
  expect((await a.run()).outcome).toBe("duplicate");
  expect(a.provider).toHaveBeenCalledOnce();
});

it("refunds failed calls without usage and requires a new decision for the next call", async () => {
  const a = await setup();
  await a.configure();
  await a.api("budget", { ...cap, approval_threshold_cents: 0 });
  const resume = async () => {
    const { approvals } = await (
      await a.api("approvals")
    ).json<{ approvals: { id: string; status: string }[] }>();
    const id = approvals.find((r) => r.status === "pending")!.id;
    expect((await a.api(`approvals/${id}/decision`, { decision: "approve" })).status).toBe(200);
    return a.run(a.queued.shift()!);
  };
  a.provider.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect((await a.run()).outcome).toBe("approval_required");
  expect((await resume()).outcome).toBe("retried");
  const usage = async () =>
    (await (await a.api("usage")).json<{ room: { cost_cents: number } }>()).room;
  const first = await usage();
  expect(first.cost_cents).toBe(0);
  expect((await a.run(a.queued.shift()!)).outcome).toBe("approval_required");
  expect(a.provider).toHaveBeenCalledTimes(1);
  expect((await resume()).outcome).toBe("completed");
  expect((await usage()).cost_cents).toBeCloseTo(first.cost_cents + 0.075, 4);
  expect(a.provider).toHaveBeenCalledTimes(2);
});

it("keeps a runner approval tied to its original chat even after 13 new messages", async () => {
  const a = await setup();
  await a.configure();
  await a.api("budget", { ...cap, approval_threshold_cents: 0 });
  expect((await a.run()).outcome).toBe("approval_required");
  const { approvals } = await (await a.api("approvals")).json<{ approvals: { id: string }[] }>();
  for (let i = 0; i < 13; i++) {
    const res = await a.stub.postMessage({
      ...a.owner,
      roomId: a.roomId,
      idempotencyKey: `placeholder-extra-${i}`,
      body: `placeholder-later-${i}`,
    });
    expect(res.decision).toBe("ALLOW");
  }
  expect(
    (await a.api(`approvals/${approvals[0]!.id}/decision`, { decision: "approve" })).status,
  ).toBe(200);
  const provider = vi.fn(async (_url: unknown, init?: RequestInit) => {
    expect(String(init?.body)).toContain(a.job.body);
    expect(String(init?.body)).not.toContain("placeholder-later");
    return a.provider();
  });
  expect((await executeHostedRunnerJob(a.e, a.queued[0]!, provider)).outcome).toBe("completed");
  expect(provider).toHaveBeenCalledOnce();
});

it("starts a new monthly allowance without moving prior costs, including a previously capped job", async () => {
  const a = await setup();
  await a.configure();
  await a.api("budget", { monthly_budget_cents: 2 });
  expect((await a.run()).outcome).toBe("completed");
  const next = { ...a.job, trigger_seq: a.job.trigger_seq + 1 };
  await env.DB.prepare("UPDATE hosted_runner_runs SET estimated_cost_cents=2 WHERE room_id=?")
    .bind(a.roomId)
    .run();
  expect((await a.run(next)).outcome).toBe("budget_exceeded");
  await env.DB.prepare("UPDATE hosted_runner_runs SET period_key='2001-12' WHERE room_id=?")
    .bind(a.roomId)
    .run();
  expect((await a.run({ ...next, replay: true })).outcome).toBe("completed");
  expect(await (await a.api("usage?period_key=2001-12")).json()).toMatchObject({
    room: { runs: 1, cost_cents: 2 },
  });
  expect(await (await a.api("usage")).json()).toMatchObject({
    room: { runs: 1, cost_cents: 0.075 },
  });
});
