import { createId, type DomainEvent } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { handleQueue } from "../src/events/consumer";
import { dispatchA2APushNotifications } from "../src/a2a-route";
import {
  estimateRunnerCostCents,
  executeHostedRunnerJob,
  HIGHEST_MODEL_RATE,
  recoverStaleHostedRunnerRuns,
} from "../src/hosted-runner";
import worker from "../src/index";
import {
  backoffDelaySeconds,
  enqueueDomainPushJobs,
  executePushDeliveryJob,
  MAX_PUSH_ATTEMPTS,
  recordPushDeadLetter,
  type HostedRunnerQueueJob,
  type PushDeliveryQueueJob,
} from "../src/push-queue";
import { sweepRecovery } from "../src/recovery";
import { verifyWebhookSignature, WORKERS_SOCKET_PINNING_UNAVAILABLE } from "../src/webhooks-route";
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

const rEnvForSsrf = () =>
  withEnv({
    V7_GATEWAY_ENABLED: "1",
    ENV: "staging-kumiro",
    WEBHOOK_ENCRYPTION_KEY: ENC,
    AGENT_DELIVERY: { send: async () => {} },
    DEAD_LETTER: { send: async () => {} },
  });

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

const testEgress = (fetcher: typeof fetch) => ({ kind: "test" as const, fetcher });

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
  return { store, org, owner, emp, tok, room, stub };
}

describe("G2: Queue push delivery (retry/backoff/DLQ) and Hosted BYOK Runner", () => {
  async function seedSweep() {
    const { org, owner, emp, room, stub } = await seed("placeholder-sweep");
    const actor = {
      orgId: org.id,
      roomId: room.id,
      actorType: "employee" as const,
      actorId: emp.id,
    };
    const addRun = async (id: string, createdAt: string) => {
      const message = await stub.postMessage({
        ...owner,
        roomId: room.id,
        body: id,
        idempotencyKey: id,
        mentionsJson: JSON.stringify([emp.id]),
      });
      const seq = message.event!.seq;
      await env.DB.prepare(
        `INSERT INTO hosted_runner_runs (id, org_id, room_id, employee_id, trigger_seq, provider, model, status, period_key, created_at)
         VALUES (?, ?, ?, ?, ?, 'openai', 'gpt-4o-mini', 'running', ?, ?)`,
      )
        .bind(id, org.id, room.id, emp.id, seq, createdAt.slice(0, 7), createdAt)
        .run();
      return seq;
    };
    onTestFinished(async () => {
      await env.DB.prepare(`DELETE FROM hosted_runner_runs WHERE org_id = ?`).bind(org.id).run();
    });
    const staleSeq = await addRun("placeholder-stale", "2026-12-13T23:57:00.000Z");
    await stub.heartbeat({
      ...actor,
      state: "online",
      activeWorkCount: 1,
      deliveryMode: "hosted_runner",
    });
    const snapshot = () => stub.snapshot({ ...owner, roomId: room.id });
    return { addRun, staleSeq, snapshot, now: Date.parse("2026-12-14T00:00:00Z") };
  }

  it("keeps the agent busy until the last running job in the room times out", async () => {
    const { addRun, staleSeq, snapshot, now } = await seedSweep();
    const freshSeq = await addRun("placeholder-fresh", "2026-12-13T23:59:00.000Z");
    expect(await recoverStaleHostedRunnerRuns(env, now)).toEqual({ recovered: 1 });
    const room = await snapshot();
    expect(room.deliveries?.find((d) => d.seq === staleSeq)).toMatchObject({
      status: "failed",
      detail: "RUNNER_STALE_TIMEOUT",
    });
    expect(room.deliveries?.find((d) => d.seq === freshSeq)?.status).toBe("delivered");
    expect(room.presence).toMatchObject([{ activeWorkCount: 1 }]);

    expect(await recoverStaleHostedRunnerRuns(env, now + 60_000)).toEqual({ recovered: 1 });
    expect((await snapshot()).presence).toMatchObject([{ state: "online", activeWorkCount: 0 }]);
  });

  it("leaves hosted runs and presence alone during scheduled recovery with V7 off", async () => {
    const { snapshot, now } = await seedSweep();
    await sweepRecovery(withEnv({ V7_GATEWAY_ENABLED: "0" }), now);
    expect(
      await env.DB.prepare(
        `SELECT status FROM hosted_runner_runs WHERE id = 'placeholder-stale'`,
      ).first("status"),
    ).toBe("running");
    expect((await snapshot()).presence).toMatchObject([{ activeWorkCount: 1 }]);
  });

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

    const noKeyLocal = withEnv({
      V7_GATEWAY_ENABLED: "1",
      ENV: "local",
      WEBHOOK_ENCRYPTION_KEY: "",
    });
    const rLocal = await api(
      noKeyLocal,
      `/orgs/${org.id}/agents/${emp.id}/runner`,
      tok,
      "PUT",
      putBody,
    );
    expect(rLocal.status).toBe(503);
    expect(((await rLocal.json()) as { error: { code: string } }).error.code).toBe(
      "RUNNER_ENCRYPTION_NOT_CONFIGURED",
    );
  });

  it("retries with backoff, derives deterministic delivery_id, stores valid DLQ JSON, & replays circuit targets", async () => {
    const { org, tok } = await seed("G2 Webhook");
    const whId = createId("whk"),
      evtId = createId("evt"),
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

    const domEv: DomainEvent = {
      event_version: 1,
      event_id: evtId,
      org_id: org.id,
      room_id: null,
      actor_type: "human",
      actor_id: org.createdByUserId,
      subject_type: "task",
      subject_id: "tsk_1",
      type: "task.created",
      seq: 1,
      correlation_id: "corr_1",
      causation_id: "caus_1",
      idempotency_key: `idem_${evtId}`,
      occurred_at: now,
      payload: {
        from_state: null,
        to_state: "CREATED",
        assignee_id: null,
        handoff_count: 0,
        human_review_required: 0,
        pause_reason: null,
      },
    };
    await enqueueDomainPushJobs(qEnv, domEv);
    await enqueueDomainPushJobs(qEnv, domEv);
    const id1 = (q[0]!.body as PushDeliveryQueueJob).delivery_id;
    const id2 = (q[1]!.body as PushDeliveryQueueJob).delivery_id;
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^whd_[0-9a-f]{24}$/);

    const job = mkPush({
      org_id: org.id,
      target_id: whId,
      job_kind: "org_webhook",
      delivery_id: id1,
      event_id: evtId,
      event_type: "task.created",
    });
    const fail503 = (async () => new Response("busy", { status: 503 })) as typeof fetch;
    const ok200 = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    const noDns = (async () =>
      new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }), {
        status: 200,
      })) as typeof fetch;
    let defaultPathHit = false;
    const defaultBlocked = await executePushDeliveryJob(
      qEnv,
      job,
      (async () => {
        defaultPathHit = true;
        return new Response("must not send", { status: 200 });
      }) as typeof fetch,
      1000,
      noDns,
    );
    expect(defaultBlocked).toEqual({
      outcome: "dead_letter",
      httpStatus: null,
      reason: WORKERS_SOCKET_PINNING_UNAVAILABLE,
    });
    expect(defaultPathHit).toBe(false);
    const blockedDelivery = await env.DB.prepare(
      `SELECT status, last_error FROM webhook_deliveries WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, job.delivery_id)
      .first<{ status: string; last_error: string }>();
    expect(blockedDelivery).toEqual({
      status: "blocked_ssrf",
      last_error: WORKERS_SOCKET_PINNING_UNAVAILABLE,
    });
    const blockedDl = await env.DB.prepare(
      `SELECT id FROM push_delivery_dead_letters WHERE org_id = ? AND job_kind = 'org_webhook' AND target_id = ? AND event_id = ? AND last_error = ?`,
    )
      .bind(org.id, whId, evtId, WORKERS_SOCKET_PINNING_UNAVAILABLE)
      .first<{ id: string }>();
    expect(blockedDl?.id).toBeTruthy();
    const ack = vi.fn();
    const retry = vi.fn();
    await handleQueue(
      {
        queue: "placeholder-agent-delivery",
        messages: [{ body: job, ack, retry }],
      } as unknown as MessageBatch<unknown>,
      qEnv,
    );
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    const blockedDls = await env.DB.prepare(
      `SELECT id FROM push_delivery_dead_letters WHERE org_id = ? AND job_kind = 'org_webhook' AND target_id = ? AND event_id = ? AND last_error = ?`,
    )
      .bind(org.id, whId, evtId, WORKERS_SOCKET_PINNING_UNAVAILABLE)
      .all<{ id: string }>();
    expect(blockedDls.results).toHaveLength(1);
    expect(blockedDls.results?.[0]?.id).toBe(blockedDl!.id);
    expect(dlq).toHaveLength(1);
    let a2aDefaultPathHit = false;
    const a2aDefaultBlocked = await dispatchA2APushNotifications(
      qEnv,
      org.id,
      "tsk_socket_pin_guard",
      "task.updated",
      { ok: true },
      (async () => {
        a2aDefaultPathHit = true;
        return new Response("must not send", { status: 200 });
      }) as typeof fetch,
    );
    expect(a2aDefaultBlocked).toEqual({
      attempted: 0,
      delivered: 0,
      blockedReason: WORKERS_SOCKET_PINNING_UNAVAILABLE,
    });
    expect(a2aDefaultPathHit).toBe(false);
    expect(
      await executePushDeliveryJob(qEnv, job, fail503, 1000, noDns, testEgress(fail503)),
    ).toEqual({
      outcome: "retried",
      httpStatus: 503,
      delaySeconds: backoffDelaySeconds(1),
    });
    expect(q[2]?.delaySeconds).toBe(5);
    expect(
      await executePushDeliveryJob(
        qEnv,
        q[2]!.body as PushDeliveryQueueJob,
        ok200,
        1000,
        noDns,
        testEgress(ok200),
      ),
    ).toEqual({ outcome: "delivered", httpStatus: 200 });

    await env.DB.prepare(`UPDATE webhook_endpoints SET consecutive_failures = 4 WHERE id = ?`)
      .bind(whId)
      .run();
    const maxJob = { ...job, delivery_id: createId("whd"), attempt: MAX_PUSH_ATTEMPTS };
    expect(
      (await executePushDeliveryJob(qEnv, maxJob, fail503, 1000, noDns, testEgress(fail503)))
        .outcome,
    ).toBe("dead_letter");
    expect(
      (
        await env.DB.prepare(`SELECT status FROM webhook_endpoints WHERE id = ?`)
          .bind(whId)
          .first<{ status: string }>()
      )?.status,
    ).toBe("disabled_circuit");

    const dlRow = await env.DB.prepare(
      `SELECT id FROM push_delivery_dead_letters WHERE org_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(org.id)
      .first<{ id: string }>();
    expect(
      (await api(qEnv, `/orgs/${org.id}/push-dead-letters/${dlRow!.id}/replay`, tok, "POST"))
        .status,
    ).toBe(200);
    const repJob = q[q.length - 1]!.body as PushDeliveryQueueJob;
    expect(repJob.attempt).toBe(1);
    expect(repJob.replay).toBe(true);
    expect(
      await executePushDeliveryJob(qEnv, repJob, ok200, 1000, noDns, testEgress(ok200)),
    ).toEqual({
      outcome: "delivered",
      httpStatus: 200,
    });
    expect(
      (
        await env.DB.prepare(`SELECT status FROM webhook_endpoints WHERE id = ?`)
          .bind(whId)
          .first<{ status: string }>()
      )?.status,
    ).toBe("active");

    const hugeJob = mkPush({
      org_id: org.id,
      target_id: whId,
      job_kind: "org_webhook",
      event_type: "task.created",
      payload: { big: "X".repeat(20_000), tok: "sk-proj-secret123456" },
    });
    const hugeId = await recordPushDeadLetter(
      qEnv,
      {
        orgId: org.id,
        jobKind: "org_webhook",
        targetId: whId,
        eventId: hugeJob.event_id,
        eventType: "task.created",
        attempts: 1,
        httpStatus: 500,
        error: "ERR",
        payload: hugeJob,
      },
      false,
    );
    const hugeStored = await env.DB.prepare(
      `SELECT payload_json FROM push_delivery_dead_letters WHERE id = ?`,
    )
      .bind(hugeId)
      .first<{ payload_json: string }>();
    const hugeParsed = JSON.parse(hugeStored!.payload_json) as {
      payload_ref?: boolean;
      event_id?: string;
    };
    expect(hugeParsed.payload_ref).toBe(true);
    expect(hugeParsed.event_id).toBe(hugeJob.event_id);

    // Oversized payload_ref DLQ replay must be rejected (400 PAYLOAD_REF_NOT_REPLAYABLE) and send 0 stubs
    const qBeforeRefReplay = q.length;
    const refReplayRes = await api(
      qEnv,
      `/orgs/${org.id}/push-dead-letters/${hugeId}/replay`,
      tok,
      "POST",
    );
    expect(refReplayRes.status).toBe(400);
    expect(((await refReplayRes.json()) as { error: { code: string } }).error.code).toBe(
      "PAYLOAD_REF_NOT_REPLAYABLE",
    );
    expect(q.length).toBe(qBeforeRefReplay);
  });

  it("delivers Mode 1 signed agent_push wake jobs and blocks DNS rebinding SSRF without mocking fetcher", async () => {
    const { org, emp, tok, room } = await seed("G2 AgentPush");
    const eKey = withEnv({
      V7_GATEWAY_ENABLED: "1",
      WEBHOOK_ENCRYPTION_KEY: ENC,
      DEAD_LETTER: { send: async () => {} },
    });
    const cr = await api(eKey, `/orgs/${org.id}/agents/${emp.id}/push-targets`, tok, "POST", {
      kind: "webhook",
      url: "https://agent.kumiro.test/wake",
      events: ["room.message.created"],
    });
    expect(cr.status).toBe(201);
    const created = (await cr.json()) as { id: string; signing_secret: string };

    let sig = "",
      body = "";
    const cap = (async (_u: unknown, i?: RequestInit) => {
      sig = new Headers(i?.headers).get("x-kumiro-signature-256") ?? "";
      body = String(i?.body ?? "");
      return new Response("accepted", { status: 202 });
    }) as typeof fetch;
    const noDns = (async () =>
      new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }), {
        status: 200,
      })) as typeof fetch;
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
    expect(
      (await executePushDeliveryJob(eKey, job, cap, 1000, noDns, testEgress(cap))).outcome,
    ).toBe("delivered");
    expect(await verifyWebhookSignature(created.signing_secret, sig, body)).toBe(true);

    const rebind = await api(eKey, `/orgs/${org.id}/agents/${emp.id}/push-targets`, tok, "POST", {
      kind: "webhook",
      url: "https://rebind.example.com/hook",
      events: ["room.message.created"],
    });
    const rebindId = ((await rebind.json()) as { id: string }).id;
    let hookHit = false;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const u =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.startsWith("https://cloudflare-dns.com/"))
        return new Response(JSON.stringify({ Answer: [{ type: 1, data: "127.0.0.1" }] }), {
          status: 200,
        });
      hookHit = true;
      return new Response("ok", { status: 200 });
    });
    try {
      const res = await executePushDeliveryJob(
        eKey,
        mkPush({
          org_id: org.id,
          target_id: rebindId,
          job_kind: "agent_push",
          event_type: "room.message.created",
        }),
      );
      expect(res).toEqual({
        outcome: "dead_letter",
        httpStatus: null,
        reason: WORKERS_SOCKET_PINNING_UNAVAILABLE,
      });
      expect(hookHit).toBe(false);
      // Even when a custom fetcher is supplied, DNS SSRF check still runs (no fetcher===fetch bypass).
      let customHit = false;
      const customFetcher = (async () => {
        customHit = true;
        return new Response("ok", { status: 200 });
      }) as typeof fetch;
      const resCustom = await executePushDeliveryJob(
        eKey,
        mkPush({
          org_id: org.id,
          target_id: rebindId,
          job_kind: "agent_push",
          event_type: "room.message.created",
        }),
        customFetcher,
        5000,
        (async () => new Response("dns unavailable", { status: 200 })) as typeof fetch,
        testEgress(customFetcher),
      );
      expect(resCustom.outcome).toBe("dead_letter");
      expect(customHit).toBe(false);
      // Keep SSRF coverage independent of the unknown-pricing fail-closed gate.
      const ssrfEnv = rEnvForSsrf();
      await api(ssrfEnv, `/orgs/${org.id}/agents/${emp.id}/runner`, tok, "PUT", {
        provider: "openai_compatible",
        model: "llama-3.3-70b-versatile",
        base_url: "https://rebind.example.com/v1",
        api_key: "sk-compat-1234",
      });
      const ssrfRunner = await executeHostedRunnerJob(ssrfEnv, {
        kind: "v7_hosted_runner",
        org_id: org.id,
        room_id: room.id,
        employee_id: emp.id,
        trigger_seq: 901,
        trigger_event_id: createId("evt"),
        actor_type: "human",
        actor_id: org.createdByUserId,
        body: "Test SSRF",
        attempt: 1,
      });
      expect(ssrfRunner).toMatchObject({ outcome: "failed" });
      expect(hookHit).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("holds unknown-priced hosted models for review before any network call", async () => {
    const { org, owner, emp, tok, room, stub } = await seed("G2 Unknown Price");
    const rEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      CLOUD_AUTOPILOT_RUNNER_ENABLED: "0",
      ENV: "staging-kumiro",
      WEBHOOK_ENCRYPTION_KEY: ENC,
      BILLING_ENABLED: "0",
      AGENT_DELIVERY: { send: async () => {} },
      DEAD_LETTER: { send: async () => {} },
    });
    const configuredRunner = await api(
      rEnv,
      `/orgs/${org.id}/agents/${emp.id}/runner`,
      tok,
      "PUT",
      {
        provider: "openai_compatible",
        model: "custom-unknown-v9",
        base_url: "https://rebind.example.com/v1",
        api_key: "sk-unknown-price-test",
        monthly_budget_cents: 500,
      },
    );
    expect(configuredRunner.status).toBe(200);
    expect(await configuredRunner.json()).toMatchObject({
      model: "custom-unknown-v9",
      pricing_unknown: true,
    });
    const message = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "Unknown price should pause before execution.",
      idempotencyKey: "g2_unknown_price_message",
      mentionsJson: JSON.stringify([emp.id]),
    });
    expect(message.decision).toBe("ALLOW");
    if (message.decision !== "ALLOW" || !message.event) return;
    const job: HostedRunnerQueueJob = {
      kind: "v7_hosted_runner",
      org_id: org.id,
      room_id: room.id,
      employee_id: emp.id,
      trigger_seq: message.event.seq,
      trigger_event_id: message.event.event_id,
      actor_type: "human",
      actor_id: org.createdByUserId,
      body: "Unknown price should pause before execution.",
      attempt: 1,
    };
    let networkCalls = 0;
    const unexpectedFetcher = (async () => {
      networkCalls += 1;
      return new Response("unexpected provider call", { status: 200 });
    }) as typeof fetch;
    const result = await executeHostedRunnerJob(
      rEnv,
      job,
      unexpectedFetcher,
      2000,
      unexpectedFetcher,
    );

    expect(result).toMatchObject({
      outcome: "budget_exceeded",
      reason: "BUDGET_PRICING_REVIEW_REQUIRED",
    });
    expect(networkCalls).toBe(0);
    const run = await env.DB.prepare(
      `SELECT status, error_code, estimated_cost_cents FROM hosted_runner_runs
       WHERE org_id = ? AND trigger_seq = ?`,
    )
      .bind(org.id, message.event.seq)
      .first<{ status: string; error_code: string; estimated_cost_cents: number }>();
    expect(run).toEqual({
      status: "budget_exceeded",
      error_code: "BUDGET_PRICING_REVIEW_REQUIRED",
      estimated_cost_cents: 0,
    });
  });

  it("bills multi-provider pricing, enforces atomic org+agent caps, bills failures, rate-limits, replays & recovers stale runs", async () => {
    expect(estimateRunnerCostCents("openai", "gpt-4o-mini", 1000, 1000)).toBe(0.075);
    expect(estimateRunnerCostCents("anthropic", "claude-3-7-sonnet-20250219", 1000, 1000)).toBe(
      1.8,
    );
    expect(estimateRunnerCostCents("gemini", "gemini-2.5-flash", 1000, 1000)).toBe(0.28);
    expect(estimateRunnerCostCents("gemini", "gemini-2.5-pro", 1000, 1000)).toBe(1.125);
    expect(estimateRunnerCostCents("openai_compatible", "custom-unknown-v9", 1000, 1000)).toBe(
      Number((HIGHEST_MODEL_RATE[0] + HIGHEST_MODEL_RATE[1]).toFixed(4)),
    );

    const { store, org, owner, emp, tok, room, stub } = await seed("G2 Runner");
    const emp2 = await hire(store, org.id, "Runner Two");
    const role = await store.getRoleByCode(org.id, "employee");
    await organizationStub(org.id).adoptEmployee({ ...owner, employeeId: emp2.id });
    await organizationStub(org.id).assignRole({ ...owner, employeeId: emp2.id, roleId: role!.id });
    await stub.join({ ...owner, roomId: room.id, employeeId: emp2.id });

    const q: unknown[] = [];
    const rEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      ENV: "staging-kumiro",
      WEBHOOK_ENCRYPTION_KEY: ENC,
      BILLING_ENABLED: "0",
      AGENT_DELIVERY: { send: async (b: unknown) => void q.push(b) },
      DEAD_LETTER: { send: async () => {} },
    });

    const missing = await executeHostedRunnerJob(rEnv, {
      kind: "v7_hosted_runner",
      org_id: org.id,
      room_id: room.id,
      employee_id: emp.id,
      trigger_seq: 1,
      trigger_event_id: createId("evt"),
      actor_type: "human",
      actor_id: org.createdByUserId,
      body: "Hi",
      attempt: 1,
    });
    expect(missing).toEqual({ outcome: "skipped", reason: "RUNNER_NOT_CONFIGURED" });

    await api(rEnv, `/orgs/${org.id}/agents/${emp.id}/runner`, tok, "PUT", {
      provider: "anthropic",
      model: "claude-3-5-haiku",
      api_key: "sk-ant-9999",
      monthly_budget_cents: 500,
    });
    await api(rEnv, `/orgs/${org.id}/agents/${emp2.id}/runner`, tok, "PUT", {
      provider: "openai",
      model: "gpt-4o-mini",
      api_key: "sk-emp2-9999",
      monthly_budget_cents: 500,
    });

    const m1 = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "Report",
      idempotencyKey: "g2_run_1",
      mentionsJson: JSON.stringify([emp.id]),
    });
    const okAnthropic = (async () =>
      new Response(
        JSON.stringify({
          content: [{ text: "Anthropic ok." }],
          usage: { input_tokens: 1000, output_tokens: 1000 },
        }),
        { status: 200 },
      )) as typeof fetch;
    const job1: HostedRunnerQueueJob = {
      kind: "v7_hosted_runner",
      org_id: org.id,
      room_id: room.id,
      employee_id: emp.id,
      trigger_seq: m1.event!.seq,
      trigger_event_id: m1.event!.event_id,
      actor_type: "human",
      actor_id: org.createdByUserId,
      body: "Report",
      attempt: 1,
    };
    expect((await executeHostedRunnerJob(rEnv, job1, okAnthropic, 2000)).outcome).toBe("completed");
    expect(
      (
        await env.DB.prepare(
          `SELECT estimated_cost_cents FROM hosted_runner_runs WHERE org_id = ? AND trigger_seq = ?`,
        )
          .bind(org.id, m1.event!.seq)
          .first<{ estimated_cost_cents: number }>()
      )?.estimated_cost_cents,
    ).toBe(0.48);

    // Failed provider run without usage releases its reservation, enters DLQ, and real replay completes it.
    const m2 = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "Retry me",
      idempotencyKey: "g2_run_2",
      mentionsJson: JSON.stringify([emp.id]),
    });
    const fail400 = (async () => new Response("bad", { status: 400 })) as typeof fetch;
    const job2: HostedRunnerQueueJob = {
      ...job1,
      trigger_seq: m2.event!.seq,
      trigger_event_id: m2.event!.event_id,
      body: "Retry me",
    };
    expect((await executeHostedRunnerJob(rEnv, job2, fail400, 2000)).outcome).toBe("failed");
    expect(
      await env.DB.prepare(
        `SELECT status, estimated_cost_cents FROM hosted_runner_runs WHERE org_id = ? AND trigger_seq = ?`,
      )
        .bind(org.id, m2.event!.seq)
        .first(),
    ).toEqual({ status: "failed", estimated_cost_cents: 0 });

    const dlRun = await env.DB.prepare(
      `SELECT id FROM push_delivery_dead_letters WHERE org_id = ? AND job_kind = 'hosted_runner' ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(org.id)
      .first<{ id: string }>();
    expect(
      (await api(rEnv, `/orgs/${org.id}/push-dead-letters/${dlRun!.id}/replay`, tok, "POST"))
        .status,
    ).toBe(200);
    const queuedReplay = q[q.length - 1] as HostedRunnerQueueJob;
    expect(queuedReplay.replay).toBe(true);
    let ackedReplay = false;
    const replaySpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => okAnthropic(input, init));
    try {
      await handleQueue(
        {
          queue: "kumiro-staging-agent-delivery",
          messages: [
            {
              id: "qrep",
              timestamp: new Date(),
              attempts: 1,
              body: queuedReplay,
              ack: () => void (ackedReplay = true),
              retry: () => {},
            },
          ],
        } as unknown as MessageBatch<unknown>,
        rEnv,
      );
    } finally {
      replaySpy.mockRestore();
    }
    expect(ackedReplay).toBe(true);
    expect(
      (
        await env.DB.prepare(
          `SELECT status FROM hosted_runner_runs WHERE org_id = ? AND trigger_seq = ?`,
        )
          .bind(org.id, m2.event!.seq)
          .first<{ status: string }>()
      )?.status,
    ).toBe("completed");

    // 4th run within 60s hits room rate limit (3/min) and emits runner.skipped.
    const m3 = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "Three",
      idempotencyKey: "g2_run_3",
      mentionsJson: JSON.stringify([emp.id]),
    });
    expect(
      (
        await executeHostedRunnerJob(
          rEnv,
          { ...job1, trigger_seq: m3.event!.seq, trigger_event_id: m3.event!.event_id },
          okAnthropic,
          2000,
        )
      ).outcome,
    ).toBe("completed");
    const m4 = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "Four",
      idempotencyKey: "g2_run_4",
      // Both jobs below must be eligible before their respective spending checks.
      mentionsJson: JSON.stringify([emp.id, emp2.id]),
    });
    expect(
      (
        await executeHostedRunnerJob(
          rEnv,
          { ...job1, trigger_seq: m4.event!.seq, trigger_event_id: m4.event!.event_id },
          okAnthropic,
          2000,
        )
      ).reason,
    ).toBe("RATE_LIMITED");
    expect(
      (await stub.history({ ...owner, roomId: room.id, limit: 20 })).events.filter(
        (e) => e.type === "runner.skipped",
      ).length,
    ).toBeGreaterThanOrEqual(2);

    // Age prior runs out of the 60s window, verify post-rejected run bills token cost, then test org plan cap.
    await env.DB.prepare(
      `UPDATE hosted_runner_runs SET created_at = '2020-01-01T00:00:00Z' WHERE org_id = ?`,
    )
      .bind(org.id)
      .run();
    await stub.applyControl({ ...owner, roomId: room.id, action: "pause", reason: "freeze" });
    const mPaused = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "While paused",
      idempotencyKey: "g2_run_pause",
      mentionsJson: JSON.stringify([emp.id]),
    });
    const pauseRes = await executeHostedRunnerJob(
      rEnv,
      { ...job1, trigger_seq: mPaused.event!.seq, trigger_event_id: mPaused.event!.event_id },
      okAnthropic,
      2000,
    );
    expect(pauseRes.outcome).toBe("failed");
    expect(
      await env.DB.prepare(
        `SELECT status, error_code, estimated_cost_cents FROM hosted_runner_runs WHERE org_id = ? AND trigger_seq = ?`,
      )
        .bind(org.id, mPaused.event!.seq)
        .first(),
    ).toEqual({
      status: "failed",
      error_code: "ROOM_POST_ROOM_PAUSED",
      estimated_cost_cents: 0.48,
    });
    await stub.applyControl({ ...owner, roomId: room.id, action: "resume" });

    // Org plan cap (free plan = 500 cents) blocks emp2 even though emp2 has $0 personal spend.
    await env.DB.prepare(
      `UPDATE hosted_runner_runs SET estimated_cost_cents = 499.98, created_at = '2020-01-01T00:00:00Z' WHERE org_id = ? AND trigger_seq = ?`,
    )
      .bind(org.id, m1.event!.seq)
      .run();
    await env.DB.prepare(
      `UPDATE hosted_runner_runs SET created_at = '2020-01-01T00:00:00Z' WHERE org_id = ?`,
    )
      .bind(org.id)
      .run();
    let llmHit = false;
    const capRes = await executeHostedRunnerJob(
      rEnv,
      {
        kind: "v7_hosted_runner",
        org_id: org.id,
        room_id: room.id,
        employee_id: emp2.id,
        trigger_seq: m4.event!.seq,
        trigger_event_id: m4.event!.event_id,
        actor_type: "human",
        actor_id: org.createdByUserId,
        body: "Cap?",
        attempt: 1,
      },
      (async () => {
        llmHit = true;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
      2000,
    );
    expect(capRes.outcome).toBe("budget_exceeded");
    expect(llmHit).toBe(false);

    // Pre-120s redelivery while status='running' is recorded (not silently dropped) and sweep marks stale failed + acks failed in RoomDO.
    const mStale = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "Worker crashes mid-run @G2",
      idempotencyKey: "g2_run_stale",
      mentionsJson: JSON.stringify([emp.id]),
    });
    const staleJob: HostedRunnerQueueJob = {
      kind: "v7_hosted_runner",
      org_id: org.id,
      room_id: room.id,
      employee_id: emp.id,
      trigger_seq: mStale.event!.seq,
      trigger_event_id: mStale.event!.event_id,
      actor_type: "human",
      actor_id: org.createdByUserId,
      body: "Worker crashes mid-run",
      attempt: 1,
    };
    const recentIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO hosted_runner_runs (id, org_id, room_id, employee_id, trigger_seq, provider, model, status, period_key, created_at) VALUES ('hrun_stale_1', ?, ?, ?, ?, 'openai', 'gpt-4o-mini', 'running', ?, ?)`,
    )
      .bind(org.id, room.id, emp.id, mStale.event!.seq, recentIso.slice(0, 7), recentIso)
      .run();

    const redelivRes = await executeHostedRunnerJob(rEnv, { ...staleJob, attempt: 2 });
    expect(redelivRes.outcome).toBe("in_progress_redelivered");
    expect(
      await env.DB.prepare(
        `SELECT status, error_code FROM hosted_runner_runs WHERE id = 'hrun_stale_1'`,
      ).first(),
    ).toEqual({ status: "running", error_code: "REDELIVERED_WHILE_RUNNING" });

    await env.DB.prepare(
      `UPDATE hosted_runner_runs SET created_at = '2020-01-01T00:00:00Z' WHERE id = 'hrun_stale_1'`,
    ).run();
    expect(await recoverStaleHostedRunnerRuns(rEnv, Date.parse("2026-12-14T00:00:00Z"))).toEqual({
      recovered: 1,
    });
    expect(
      await env.DB.prepare(
        `SELECT status, error_code FROM hosted_runner_runs WHERE id = 'hrun_stale_1'`,
      ).first(),
    ).toEqual({ status: "failed", error_code: "RUNNER_STALE_TIMEOUT" });
    const staleDeliv = (
      await stub.listDeliveries({ ...owner, roomId: room.id, seq: mStale.event!.seq })
    ).deliveries.find((d) => d.employeeId === emp.id);
    expect(staleDeliv?.status).toBe("failed");
    expect(staleDeliv?.detail).toBe("RUNNER_STALE_TIMEOUT");
  });

  it("routes approve_before_post output through shared moderation without draft deltas", async () => {
    const { org, owner, emp, tok, room, stub } = await seed("G2 Moderated Runner");
    await env.DB.prepare(
      `UPDATE employees SET moderation_mode = 'approve_before_post' WHERE id = ?`,
    )
      .bind(emp.id)
      .run();
    const rEnv = withEnv({
      V7_GATEWAY_ENABLED: "1",
      V9_STREAMING_ENABLED: "1",
      ENV: "staging-kumiro",
      WEBHOOK_ENCRYPTION_KEY: ENC,
      BILLING_ENABLED: "0",
      AGENT_DELIVERY: { send: async () => {} },
      DEAD_LETTER: { send: async () => {} },
    });
    await api(rEnv, `/orgs/${org.id}/agents/${emp.id}/runner`, tok, "PUT", {
      provider: "openai",
      model: "gpt-4o-mini",
      api_key: "sk-moderated-runner",
      monthly_budget_cents: 500,
    });
    const trigger = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: "Queue this reply",
      idempotencyKey: "g2_moderated_trigger",
      mentionsJson: JSON.stringify([emp.id]),
    });
    const job: HostedRunnerQueueJob = {
      kind: "v7_hosted_runner",
      org_id: org.id,
      room_id: room.id,
      employee_id: emp.id,
      trigger_seq: trigger.event!.seq,
      trigger_event_id: trigger.event!.event_id,
      actor_type: "human",
      actor_id: owner.actorId,
      body: "Queue this reply",
      attempt: 1,
    };
    let capturedBody: Record<string, unknown> = {};
    const fetcher: typeof fetch = async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return Response.json({
        choices: [{ message: { content: "Pending moderated reply" } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
    };
    const result = await executeHostedRunnerJob(rEnv, job, fetcher);
    expect(result.outcome).toBe("queued");
    expect(capturedBody?.stream).toBeUndefined();
    const pending = await env.DB.prepare(
      `SELECT body, status, metadata_json FROM v11_pending_agent_messages WHERE org_id = ? AND room_id = ? AND employee_id = ?`,
    )
      .bind(org.id, room.id, emp.id)
      .first<{ body: string; status: string; metadata_json: string }>();
    expect(pending).toMatchObject({ body: "Pending moderated reply", status: "pending" });
    expect(JSON.parse(pending!.metadata_json)).toMatchObject({ source: "hosted_runner" });
    expect(
      (await stub.history({ ...owner, roomId: room.id, limit: 20 })).events.some(
        (event) => event.type === "message.created" && event.data.actor_id === emp.id,
      ),
    ).toBe(false);
    expect(
      await env.DB.prepare(
        `SELECT status FROM hosted_runner_runs WHERE org_id = ? AND room_id = ? AND employee_id = ? AND trigger_seq = ?`,
      )
        .bind(org.id, room.id, emp.id, trigger.event!.seq)
        .first<{ status: string }>(),
    ).toEqual({ status: "completed" });
    expect(
      (
        await stub.listDeliveries({ ...owner, roomId: room.id, seq: trigger.event!.seq })
      ).deliveries.find((delivery) => delivery.employeeId === emp.id),
    ).toMatchObject({ status: "done", detail: "PENDING_APPROVAL" });

    await env.DB.prepare(`UPDATE employees SET moderation_mode = 'read_only' WHERE id = ?`)
      .bind(emp.id)
      .run();
    let providerHit = false;
    const skipped = await executeHostedRunnerJob(rEnv, job, async () => {
      providerHit = true;
      return Response.json({ choices: [{ message: { content: "must not run" } }] });
    });
    expect(skipped).toEqual({ outcome: "skipped", reason: "AGENT_READ_ONLY" });
    expect(providerHit).toBe(false);
  });
});
