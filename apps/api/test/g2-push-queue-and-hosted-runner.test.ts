import { createId } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { handleQueue } from "../src/events/consumer";
import { executeHostedRunnerJob } from "../src/hosted-runner";
import worker from "../src/index";
import {
  backoffDelaySeconds,
  executePushDeliveryJob,
  MAX_PUSH_ATTEMPTS,
  type HostedRunnerQueueJob,
  type PushDeliveryQueueJob,
} from "../src/push-queue";
import { verifyWebhookSignature } from "../src/webhooks-route";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const ENC = "test-webhook-encryption-key-0123456789abcdef";

function withEnv(overrides: Record<string, unknown>): Env {
  const d: PropertyDescriptorMap = {};
  for (const [k, value] of Object.entries(overrides))
    d[k] = { value, enumerable: true, configurable: true };
  return Object.create(env, d) as Env;
}

const api = (e: Env, path: string, token: string, method = "GET", json?: unknown) =>
  worker.fetch(
    new Request(`https://api.kumiro.test${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    }),
    e,
    ctx,
  );

const mkPush = (
  p: Partial<PushDeliveryQueueJob> &
    Pick<PushDeliveryQueueJob, "org_id" | "target_id" | "job_kind" | "event_type">,
): PushDeliveryQueueJob => ({
  kind: "v7_push_delivery",
  delivery_id: createId("whd"),
  event_id: createId("evt"),
  payload: { ok: true },
  attempt: 1,
  ...p,
});

async function seed(title: string) {
  const { store, org } = await createStudio(title);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const role = await store.getRoleByCode(org.id, "employee");
  const emp = await hire(store, org.id, `${title} Agent`);
  const orgDo = organizationStub(org.id);
  await orgDo.adoptEmployee({ ...owner, employeeId: emp.id });
  await orgDo.assignRole({ ...owner, employeeId: emp.id, roleId: role!.id });
  const tok = (await orgDo.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;
  const room = await store.createRoom(org.id, { name: `${title} Room`, departmentId: null });
  const stub = roomStub(org.id, room.id);
  await stub.join({ ...owner, roomId: room.id, employeeId: emp.id });
  return { org, owner, emp, tok, room, stub };
}

describe("G2: Queue push delivery (retry/backoff/DLQ) and Hosted BYOK Runner", () => {
  it("gates push-targets, runner & dead-letters and enforces staging encryption key", async () => {
    const { org, emp, tok } = await seed("G2 Gate");
    const off = withEnv({ V7_GATEWAY_ENABLED: "0" });
    expect((await api(off, `/orgs/${org.id}/agents/${emp.id}/push-targets`, tok)).status).toBe(404);
    expect((await api(off, `/orgs/${org.id}/agents/${emp.id}/runner`, tok)).status).toBe(404);
    expect((await api(off, `/orgs/${org.id}/push-dead-letters`, tok)).status).toBe(404);

    const noKey = withEnv({
      V7_GATEWAY_ENABLED: "1",
      ENV: "staging-kumiro",
      WEBHOOK_ENCRYPTION_KEY: "",
    });
    const putBody = { provider: "openai", model: "gpt-4o-mini", api_key: "sk-test-1234" };
    const r = await api(noKey, `/orgs/${org.id}/agents/${emp.id}/runner`, tok, "PUT", putBody);
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe(
      "RUNNER_ENCRYPTION_NOT_CONFIGURED",
    );
  });

  it("retries org webhooks with backoff via queue, dead-letters on exhaustion, and replays", async () => {
    const { org, tok } = await seed("G2 Webhook");
    const whId = createId("whk"),
      dlId = createId("whd"),
      now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO webhook_endpoints (id, org_id, url, description, signing_secret, events_json, status, created_by, created_at, updated_at) VALUES (?, ?, 'https://hooks.kumiro.test/retry', 'r', 'whsec_test_123', '["*"]', 'active', ?, ?, ?)`,
    )
      .bind(whId, org.id, org.createdByUserId, now, now)
      .run();

    const q: Array<{ body: unknown; delaySeconds?: number }> = [],
      dlq: unknown[] = [];
    const qEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      AGENT_DELIVERY: {
        send: async (body: unknown, o?: { delaySeconds?: number }) =>
          void q.push({ body, delaySeconds: o?.delaySeconds }),
      },
      DEAD_LETTER: { send: async (body: unknown) => void dlq.push(body) },
    });
    const job = mkPush({
      org_id: org.id,
      target_id: whId,
      job_kind: "org_webhook",
      delivery_id: dlId,
      event_type: "task.created",
    });
    const fail503 = (async () => new Response("busy", { status: 503 })) as typeof fetch;
    const ok200 = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    expect(await executePushDeliveryJob(qEnv, job, fail503, 1000)).toEqual({
      outcome: "retried",
      httpStatus: 503,
      delaySeconds: backoffDelaySeconds(1),
    });
    expect(q[0]?.delaySeconds).toBe(5);

    const retryJob = q[0]!.body as PushDeliveryQueueJob;
    expect(retryJob.attempt).toBe(2);
    expect(await executePushDeliveryJob(qEnv, retryJob, ok200, 1000)).toEqual({
      outcome: "delivered",
      httpStatus: 200,
    });
    const wRow = await env.DB.prepare(
      `SELECT status, attempt_count FROM webhook_deliveries WHERE id = ?`,
    )
      .bind(dlId)
      .first();
    expect(wRow).toEqual({ status: "delivered", attempt_count: 2 });

    const maxJob = { ...job, delivery_id: createId("whd"), attempt: MAX_PUSH_ATTEMPTS };
    expect((await executePushDeliveryJob(qEnv, maxJob, fail503, 1000)).outcome).toBe("dead_letter");
    expect(dlq).toHaveLength(1);
    const dlList = (await (await api(qEnv, `/orgs/${org.id}/push-dead-letters`, tok)).json()) as {
      dead_letters: Array<{ id: string }>;
    };
    expect(dlList.dead_letters.length).toBeGreaterThanOrEqual(1);
    const repPath = `/orgs/${org.id}/push-dead-letters/${dlList.dead_letters[0]!.id}/replay`;
    expect((await api(qEnv, repPath, tok, "POST")).status).toBe(200);
    expect((q[q.length - 1]!.body as PushDeliveryQueueJob).attempt).toBe(1);
  });

  it("delivers Mode 1 signed agent_push wake jobs", async () => {
    const { org, emp, tok, room } = await seed("G2 AgentPush");
    const eKey = withEnv({ V7_GATEWAY_ENABLED: "1", WEBHOOK_ENCRYPTION_KEY: ENC });
    const cr = await api(eKey, `/orgs/${org.id}/agents/${emp.id}/push-targets`, tok, "POST", {
      kind: "webhook",
      url: "https://agent.kumiro.test/wake",
    });
    expect(cr.status).toBe(201);
    const created = (await cr.json()) as { id: string; signing_secret: string };
    expect(created.signing_secret).toMatch(/^whsec_/);
    expect(
      await (await api(eKey, `/orgs/${org.id}/agents/${emp.id}/push-targets`, tok)).text(),
    ).not.toContain(created.signing_secret);

    let sig = "",
      body = "";
    const cap = (async (_u: unknown, i?: RequestInit) => {
      sig = new Headers(i?.headers).get("x-kumiro-signature-256") ?? "";
      body = String(i?.body ?? "");
      return new Response("accepted", { status: 202 });
    }) as typeof fetch;
    const job = mkPush({
      org_id: org.id,
      target_id: created.id,
      job_kind: "agent_push",
      event_type: "room.message.created",
      room_id: room.id,
      seq: 2,
      employee_id: emp.id,
      payload: { room_id: room.id, body: "Wake up" },
    });
    expect((await executePushDeliveryJob(eKey, job, cap, 1000)).outcome).toBe("delivered");
    expect(await verifyWebhookSignature(created.signing_secret, sig, body)).toBe(true);
  });

  it("runs Mode 4 BYOK runner, marks receipt done, posts reply, and enforces monthly budget", async () => {
    const { org, owner, emp, tok, room, stub } = await seed("G2 Runner");
    const rEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      ENV: "staging-kumiro",
      WEBHOOK_ENCRYPTION_KEY: ENC,
      BILLING_ENABLED: "0",
    });
    const put = await api(rEnv, `/orgs/${org.id}/agents/${emp.id}/runner`, tok, "PUT", {
      provider: "openai",
      model: "gpt-4o-mini",
      api_key: "sk-byok-9999",
      monthly_budget_cents: 500,
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ api_key_hint: "...9999", model: "gpt-4o-mini" });
    const getText = await (await api(rEnv, `/orgs/${org.id}/agents/${emp.id}/runner`, tok)).text();
    expect(getText).toContain("...9999");
    expect(getText).not.toContain("sk-byok-9999");

    const m1 = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "Status please",
      idempotencyKey: "g2_runner_msg_1",
      mentionsJson: JSON.stringify([emp.id]),
    });
    const seq = m1.event!.seq;
    let authHdr = "";
    const mockLlm = (async (_u: unknown, i?: RequestInit) => {
      authHdr = new Headers(i?.headers).get("authorization") ?? "";
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Hosted summary." } }],
          usage: { prompt_tokens: 120, completion_tokens: 40 },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const job: HostedRunnerQueueJob = {
      kind: "v7_hosted_runner",
      org_id: org.id,
      room_id: room.id,
      employee_id: emp.id,
      trigger_seq: seq,
      trigger_event_id: m1.event!.event_id,
      actor_type: "human",
      actor_id: org.createdByUserId,
      body: "Status please",
      attempt: 1,
    };
    expect((await executeHostedRunnerJob(rEnv, job, mockLlm, 2000)).outcome).toBe("completed");
    expect(authHdr).toBe("Bearer sk-byok-9999");
    const stOf = async (seqNum: number) =>
      (await stub.listDeliveries({ ...owner, roomId: room.id, seq: seqNum })).deliveries.find(
        (d) => d.employeeId === emp.id,
      )?.status;
    expect(await stOf(seq)).toBe("done");
    const hist = await stub.history({ ...owner, roomId: room.id, limit: 10 });
    expect(hist.events.some((ev) => String(ev.data.body ?? "").includes("Hosted summary."))).toBe(
      true,
    );

    const upd = { provider: "openai", model: "gpt-4o-mini", monthly_budget_cents: 10 };
    await api(rEnv, `/orgs/${org.id}/agents/${emp.id}/runner`, tok, "PUT", upd);
    const month = new Date().toISOString().slice(0, 7);
    await env.DB.prepare(
      `UPDATE hosted_runner_runs SET estimated_cost_cents = 50 WHERE org_id = ? AND period_key = ?`,
    )
      .bind(org.id, month)
      .run();
    const m2 = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "Next?",
      idempotencyKey: "g2_runner_msg_2",
      mentionsJson: JSON.stringify([emp.id]),
    });
    let called = false;
    const mock2 = (async () => {
      called = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const job2 = {
      ...job,
      trigger_seq: m2.event!.seq,
      trigger_event_id: m2.event!.event_id,
      body: "Next?",
    };
    expect((await executeHostedRunnerJob(rEnv, job2, mock2, 2000)).outcome).toBe("budget_exceeded");
    expect(called).toBe(false);
    expect(await stOf(m2.event!.seq)).toBe("failed");

    let ack = false;
    const msg = {
      id: "qm1",
      timestamp: new Date(),
      attempts: 1,
      body: job,
      ack: () => void (ack = true),
      retry: () => {},
    };
    await handleQueue(
      {
        queue: "kumiro-staging-agent-delivery",
        messages: [msg],
      } as unknown as MessageBatch<unknown>,
      rEnv,
    );
    expect(ack).toBe(true);
  });
});
