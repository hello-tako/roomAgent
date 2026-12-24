import { buildTaskEvent, createId } from "@ai-company/domain";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { handleQueue } from "../src/events/consumer";
import { AGENT_DELIVERY_QUEUE, DOMAIN_EVENTS_QUEUE } from "../src/events/names";
import worker from "../src/index";
import {
  backoffDelaySeconds,
  executeMcpEventJob,
  executePushDeliveryJob,
  MAX_PUSH_ATTEMPTS,
  type McpEventQueueJob,
  type PushDeliveryQueueJob,
} from "../src/push-queue";
import {
  decodeStandardWebhookSecret,
  generateStandardWebhookSecret,
  signStandardWebhook,
  verifyStandardWebhook,
} from "../src/standard-webhooks";
import {
  enqueueMcpEventDeliveries,
  listMcpEvents,
  MCP_EVENT_TYPES,
  subscribeMcpEvents,
  unsubscribeMcpEvents,
} from "../src/v11-mcp-events";
import { decryptOrgEnvelopeV2 } from "../src/v9-finops-kms-v2";
import { verifyWebhookSignature } from "../src/webhooks-route";
import { createStudio, hire, organizationStub, roomStub, taskStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const makeKmsMaterial = () => ["placeholder", "kms", "material", "0123456789abcdef"].join("-");
const makeWhsec = (b64: string) => ["whsec", b64].join("_");
const SPEC_VECTOR_B64 = "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const SPEC_VECTOR_MSG_ID = "msg_p5jXN8AQM9LWM0D4loKWxJek";
const SPEC_VECTOR_TS = 1614265330;
const SPEC_VECTOR_BODY = '{"test": 2432232314}';
const SPEC_VECTOR_SIG = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

function withEnv(overrides: Record<string, unknown>): Env {
  const descriptors: PropertyDescriptorMap = {};
  for (const [key, value] of Object.entries(overrides)) {
    descriptors[key] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

const publicDns: typeof fetch = async (input) => {
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const isA = url.includes("type=A&") || url.endsWith("type=A");
  return new Response(JSON.stringify({ Answer: isA ? [{ type: 1, data: "93.184.216.34" }] : [] }), {
    status: 200,
    headers: { "content-type": "application/dns-json" },
  });
};

const privateDns: typeof fetch = async () =>
  new Response(JSON.stringify({ Answer: [{ type: 1, data: "127.0.0.1" }] }), {
    status: 200,
    headers: { "content-type": "application/dns-json" },
  });

const echoChallengeFetcher =
  (mutate?: (challenge: string) => Response): typeof fetch =>
  async (_input, init) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as {
      type?: string;
      challenge?: string;
    };
    expect(parsed.type).toBe("verification");
    expect(typeof parsed.challenge).toBe("string");
    const challenge = parsed.challenge ?? "";
    if (mutate) return mutate(challenge);
    return Response.json({ challenge }, { status: 200 });
  };

const api = (bindings: Env, path: string, bearer: string, method = "GET", json?: unknown) =>
  worker.fetch(
    new Request(`https://api.kumiro.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    }),
    bindings,
    ctx,
  );

function makeBatch(queue: string, bodies: unknown[]) {
  const acked: number[] = [];
  const retried: number[] = [];
  const batch = {
    queue,
    messages: bodies.map((body, idx) => ({
      id: `qmsg_${idx}_${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date(),
      attempts: 1,
      body,
      ack: () => void acked.push(idx),
      retry: () => void retried.push(idx),
    })),
  } as unknown as MessageBatch<unknown>;
  return { batch, acked, retried };
}

async function seedWorkspace(label: string) {
  const { store, org } = await createStudio(label);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const role = await store.getRoleByCode(org.id, "employee");
  if (!role) throw new Error("Missing employee role");
  const orgDo = organizationStub(org.id);
  const addAgent = async (name: string, roomId?: string) => {
    const emp = await hire(store, org.id, name);
    await orgDo.adoptEmployee({ ...owner, employeeId: emp.id });
    await orgDo.assignRole({ ...owner, employeeId: emp.id, roleId: role.id });
    if (roomId) {
      await roomStub(org.id, roomId).join({ ...owner, roomId, employeeId: emp.id });
    }
    return emp;
  };
  const room = await store.createRoom(org.id, { name: `${label} Room`, departmentId: null });
  const emp = await addAgent(`${label} Agent`, room.id);
  const session = await orgDo.issueHumanSession({ ...owner, ttlSeconds: 3600 });
  const bearer = session.token ?? "";
  return { store, org, owner, room, emp, bearer, addAgent };
}

describe("M3-C: Standard Webhooks & MCP 2.0 Events", () => {
  it("generates, decodes, signs, and verifies per the Standard Webhooks spec", async () => {
    const generated = generateStandardWebhookSecret();
    expect(generated.startsWith(["whsec", ""].join("_"))).toBe(true);
    expect(decodeStandardWebhookSecret(generated).byteLength).toBe(32);

    const specKey = makeWhsec(SPEC_VECTOR_B64);
    expect(decodeStandardWebhookSecret(specKey).byteLength).toBe(24);
    expect(decodeStandardWebhookSecret(SPEC_VECTOR_B64).byteLength).toBe(24);

    // Rejects short (<16 bytes) and invalid base64 values.
    const shortB64 = btoa("0123456789abcde");
    expect(() => decodeStandardWebhookSecret(makeWhsec(shortB64))).toThrow();
    expect(() => decodeStandardWebhookSecret(makeWhsec("not-valid-base64!"))).toThrow();
    expect(() => decodeStandardWebhookSecret(makeWhsec("AAAA"))).toThrow();
    expect(() => decodeStandardWebhookSecret(makeWhsec("abc"))).toThrow();

    // Matches exact Standard Webhooks HMAC-SHA256 vector.
    const sigWithPrefix = await signStandardWebhook(
      specKey,
      SPEC_VECTOR_MSG_ID,
      SPEC_VECTOR_TS,
      SPEC_VECTOR_BODY,
    );
    const sigRaw = await signStandardWebhook(
      SPEC_VECTOR_B64,
      SPEC_VECTOR_MSG_ID,
      SPEC_VECTOR_TS,
      SPEC_VECTOR_BODY,
    );
    expect(sigWithPrefix).toBe(SPEC_VECTOR_SIG);
    expect(sigRaw).toBe(SPEC_VECTOR_SIG);

    // Cross-checks against raw Web Crypto HMAC-SHA256.
    const rawBytes = Uint8Array.from(atob(SPEC_VECTOR_B64), (ch) => ch.charCodeAt(0));
    const hmacKey = await crypto.subtle.importKey(
      "raw",
      rawBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const digest = new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        hmacKey,
        new TextEncoder().encode(`${SPEC_VECTOR_MSG_ID}.${SPEC_VECTOR_TS}.${SPEC_VECTOR_BODY}`),
      ),
    );
    const expectedB64 = btoa(String.fromCharCode(...digest));
    expect(sigWithPrefix).toBe(`v1,${expectedB64}`);

    // Accepts single and space-separated multi-signature headers within window.
    const tsHeader = String(SPEC_VECTOR_TS);
    expect(
      await verifyStandardWebhook(
        specKey,
        SPEC_VECTOR_MSG_ID,
        tsHeader,
        SPEC_VECTOR_SIG,
        SPEC_VECTOR_BODY,
        300,
        SPEC_VECTOR_TS + 120,
      ),
    ).toBe(true);
    expect(
      await verifyStandardWebhook(
        specKey,
        SPEC_VECTOR_MSG_ID,
        tsHeader,
        `v1a,ignored v1,${btoa("x".repeat(32))} ${SPEC_VECTOR_SIG}`,
        SPEC_VECTOR_BODY,
        300,
        SPEC_VECTOR_TS,
      ),
    ).toBe(true);

    // Rejects tampered body, wrong secret, wrong msgId, and stale/future/bad timestamps.
    expect(
      await verifyStandardWebhook(
        specKey,
        SPEC_VECTOR_MSG_ID,
        tsHeader,
        SPEC_VECTOR_SIG,
        '{"test": 0}',
        300,
        SPEC_VECTOR_TS,
      ),
    ).toBe(false);
    expect(
      await verifyStandardWebhook(
        generateStandardWebhookSecret(),
        SPEC_VECTOR_MSG_ID,
        tsHeader,
        SPEC_VECTOR_SIG,
        SPEC_VECTOR_BODY,
        300,
        SPEC_VECTOR_TS,
      ),
    ).toBe(false);
    expect(
      await verifyStandardWebhook(
        specKey,
        "msg_other",
        tsHeader,
        SPEC_VECTOR_SIG,
        SPEC_VECTOR_BODY,
        300,
        SPEC_VECTOR_TS,
      ),
    ).toBe(false);
    expect(
      await verifyStandardWebhook(
        specKey,
        SPEC_VECTOR_MSG_ID,
        tsHeader,
        SPEC_VECTOR_SIG,
        SPEC_VECTOR_BODY,
        300,
        SPEC_VECTOR_TS + 301,
      ),
    ).toBe(false);
    expect(
      await verifyStandardWebhook(
        specKey,
        SPEC_VECTOR_MSG_ID,
        tsHeader,
        SPEC_VECTOR_SIG,
        SPEC_VECTOR_BODY,
        300,
        SPEC_VECTOR_TS - 301,
      ),
    ).toBe(false);
    expect(
      await verifyStandardWebhook(
        specKey,
        SPEC_VECTOR_MSG_ID,
        "not-a-timestamp",
        SPEC_VECTOR_SIG,
        SPEC_VECTOR_BODY,
      ),
    ).toBe(false);
  });

  it("honors agent_push_targets kind formatting, Standard Webhooks signing, X-MCP-Subscription-Id, and events_json filtering", async () => {
    const { org, emp, room, bearer } = await seedWorkspace("M3C PushTargets");
    const bindings = withEnv({
      V7_GATEWAY_ENABLED: "1",
      KMS_MASTER_KEK: makeKmsMaterial(),
      AGENT_DELIVERY: { send: async () => {} },
      DEAD_LETTER: { send: async () => {} },
    });

    const createTarget = async (payload: Record<string, unknown>) => {
      const res = await api(
        bindings,
        `/orgs/${org.id}/agents/${emp.id}/push-targets`,
        bearer,
        "POST",
        payload,
      );
      expect(res.status).toBe(201);
      return res.json<{
        id: string;
        kind: string;
        signature_format: string;
        subscription_id: string | null;
        events: string[];
        signing_secret: string;
      }>();
    };

    // Validation rejections
    expect(
      (
        await api(bindings, `/orgs/${org.id}/agents/${emp.id}/push-targets`, bearer, "POST", {
          kind: "unknown_kind",
          url: "https://hooks.kumiro.test/bad",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(bindings, `/orgs/${org.id}/agents/${emp.id}/push-targets`, bearer, "POST", {
          kind: "standard_webhooks",
          url: "https://hooks.kumiro.test/bad-events",
          events: [],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(bindings, `/orgs/${org.id}/agents/${emp.id}/push-targets`, bearer, "POST", {
          kind: "webhook",
          signature_format: "bogus",
          url: "https://hooks.kumiro.test/bad-sig",
        })
      ).status,
    ).toBe(400);

    for (const kind of ["standard_webhooks", "mcp_event"]) {
      const conflict = await api(
        bindings,
        `/orgs/${org.id}/agents/${emp.id}/push-targets`,
        bearer,
        "POST",
        {
          kind,
          signature_format: "kumiro_v1",
          url: "https://hooks.kumiro.test/bad-sig",
        },
      );
      expect(conflict.status).toBe(400);
    }

    const missingKms = await api(
      withEnv({
        V7_GATEWAY_ENABLED: "1",
        KMS_MASTER_KEK: "short",
        WEBHOOK_ENCRYPTION_KEY: makeKmsMaterial(),
      }),
      `/orgs/${org.id}/agents/${emp.id}/push-targets`,
      bearer,
      "POST",
      { kind: "standard_webhooks", url: "https://hooks.kumiro.test/strict-kms" },
    );
    expect(missingKms.status).toBe(503);

    const std = await createTarget({
      kind: "standard_webhooks",
      url: "https://hooks.kumiro.test/std",
      events: ["*"],
    });
    expect(std.signature_format).toBe("standard_webhooks");
    expect(decodeStandardWebhookSecret(std.signing_secret).byteLength).toBe(32);
    const storedRow = await env.DB.prepare(
      `SELECT signing_secret FROM agent_push_targets WHERE id = ?`,
    )
      .bind(std.id)
      .first<{ signing_secret: string }>();
    expect(storedRow?.signing_secret.startsWith(`enc:v2:${org.id}:`)).toBe(true);

    const mcp = await createTarget({
      kind: "mcp_event",
      url: "https://hooks.kumiro.test/mcp",
      subscription_id: "mcpsub_target_42",
      events: ["room.message.mentioned"],
    });
    expect(mcp.signature_format).toBe("standard_webhooks");
    expect(mcp.subscription_id).toBe("mcpsub_target_42");

    const a2a = await createTarget({
      kind: "a2a_push",
      url: "https://hooks.kumiro.test/a2a",
      events: ["task.assigned"],
    });
    expect(a2a.signature_format).toBe("kumiro_v1");

    const bot = await createTarget({
      kind: "bot_api",
      url: "https://hooks.kumiro.test/bot",
      events: ["room.message.created"],
    });
    expect(bot.signature_format).toBe("kumiro_v1");

    const legacy = await createTarget({
      kind: "webhook",
      url: "https://hooks.kumiro.test/legacy",
    });
    expect(legacy.signature_format).toBe("kumiro_v1");
    expect(legacy.events).toEqual(["message.mentioned", "task.assigned"]);

    const deliver = async (targetId: string, eventType: string) => {
      let headers = new Headers();
      let rawBody = "";
      let called = false;
      const job: PushDeliveryQueueJob = {
        kind: "v7_push_delivery",
        job_kind: "agent_push",
        org_id: org.id,
        target_id: targetId,
        delivery_id: createId("whd"),
        event_id: createId("evt"),
        event_type: eventType,
        room_id: room.id,
        seq: 7,
        employee_id: emp.id,
        payload: { body: "hello" },
        attempt: 1,
      };
      const testFetcher: typeof fetch = async (_u, init) => {
        called = true;
        headers = new Headers(init?.headers);
        rawBody = String(init?.body ?? "");
        return new Response("ok", { status: 200 });
      };
      const outcome = await executePushDeliveryJob(bindings, job, testFetcher, 2000, publicDns, {
        kind: "test",
        fetcher: testFetcher,
      });
      return { outcome, called, headers, rawBody, job };
    };

    // 1. standard_webhooks: legacy payload shape + Standard Webhooks headers
    const stdRes = await deliver(std.id, "task.updated");
    expect(stdRes.outcome).toEqual({ outcome: "delivered", httpStatus: 200 });
    expect(stdRes.headers.get("webhook-id")).toBe(`msg_${stdRes.job.delivery_id}`);
    expect(stdRes.headers.get("x-kumiro-signature-256")).toBeNull();
    expect(
      await verifyStandardWebhook(
        std.signing_secret,
        stdRes.headers.get("webhook-id") ?? "",
        stdRes.headers.get("webhook-timestamp") ?? "",
        stdRes.headers.get("webhook-signature") ?? "",
        stdRes.rawBody,
      ),
    ).toBe(true);
    expect(JSON.parse(stdRes.rawBody)).toMatchObject({
      id: stdRes.job.event_id,
      type: "task.updated",
      org_id: org.id,
      room_id: room.id,
      employee_id: emp.id,
      data: { body: "hello" },
    });

    // 2. mcp_event: filtered skip does not call fetch or bump consecutive_failures
    const mcpSkip = await deliver(mcp.id, "room.message.created");
    expect(mcpSkip.outcome).toEqual({ outcome: "skipped" });
    expect(mcpSkip.called).toBe(false);
    const mcpFails = await env.DB.prepare(
      `SELECT consecutive_failures FROM agent_push_targets WHERE id = ?`,
    )
      .bind(mcp.id)
      .first<{ consecutive_failures: number }>();
    expect(mcpFails?.consecutive_failures).toBe(0);

    // 3. mcp_event: matching event emits JSON-RPC notifications/event + X-MCP-Subscription-Id
    const mcpRes = await deliver(mcp.id, "room.message.mentioned");
    expect(mcpRes.outcome).toEqual({ outcome: "delivered", httpStatus: 200 });
    expect(mcpRes.headers.get("x-mcp-subscription-id")).toBe("mcpsub_target_42");
    expect(
      await verifyStandardWebhook(
        mcp.signing_secret,
        mcpRes.headers.get("webhook-id") ?? "",
        mcpRes.headers.get("webhook-timestamp") ?? "",
        mcpRes.headers.get("webhook-signature") ?? "",
        mcpRes.rawBody,
      ),
    ).toBe(true);
    expect(JSON.parse(mcpRes.rawBody)).toEqual({
      jsonrpc: "2.0",
      method: "notifications/event",
      params: {
        subscription_id: "mcpsub_target_42",
        event: "room.message.mentioned",
        room_id: room.id,
        data: { body: "hello" },
      },
    });

    // 4. a2a_push: JSON-RPC tasks/pushNotification + kumiro_v1 signature
    const a2aSkip = await deliver(a2a.id, "room.message.created");
    expect(a2aSkip.outcome).toEqual({ outcome: "skipped" });
    expect(a2aSkip.called).toBe(false);
    const a2aRes = await deliver(a2a.id, "task.assigned");
    expect(a2aRes.outcome).toEqual({ outcome: "delivered", httpStatus: 200 });
    expect(
      await verifyWebhookSignature(
        a2a.signing_secret,
        a2aRes.headers.get("x-kumiro-signature-256") ?? undefined,
        a2aRes.rawBody,
      ),
    ).toBe(true);
    expect(JSON.parse(a2aRes.rawBody)).toMatchObject({
      jsonrpc: "2.0",
      method: "tasks/pushNotification",
      params: {
        event: "task.assigned",
        org_id: org.id,
        room_id: room.id,
        employee_id: emp.id,
        data: { body: "hello" },
      },
    });

    // 5. bot_api: compact bot message envelope
    const botRes = await deliver(bot.id, "room.message.created");
    expect(botRes.outcome).toEqual({ outcome: "delivered", httpStatus: 200 });
    expect(JSON.parse(botRes.rawBody)).toEqual({
      event: "room.message.created",
      room_id: room.id,
      employee_id: emp.id,
      message: { body: "hello" },
    });

    // RoomDO now distinguishes a targeted mention from an ordinary message.
    expect((await deliver(legacy.id, "room.message.created")).called).toBe(false);
    const legRes = await deliver(legacy.id, "room.message.mentioned");
    expect(legRes.outcome).toEqual({ outcome: "delivered", httpStatus: 200 });
    expect(
      await verifyWebhookSignature(
        legacy.signing_secret,
        legRes.headers.get("x-kumiro-signature-256") ?? undefined,
        legRes.rawBody,
      ),
    ).toBe(true);
    expect(JSON.parse(legRes.rawBody)).toMatchObject({
      id: legRes.job.event_id,
      type: "room.message.mentioned",
      data: { body: "hello" },
    });
  });

  it("enforces SSRF, challenge verification, fail-closed KMS encryption, cap, and revocation in MCP events", async () => {
    expect(listMcpEvents()).toEqual({ events: [...MCP_EVENT_TYPES] });

    const { org, room, emp, addAgent } = await seedWorkspace("M3C Subscribe");
    const otherEmp = await addAgent("Other Agent", room.id);
    const bindings = withEnv({
      V7_GATEWAY_ENABLED: "1",
      KMS_MASTER_KEK: makeKmsMaterial(),
    });
    const noKms = withEnv({
      V7_GATEWAY_ENABLED: "1",
      KMS_MASTER_KEK: "",
      WEBHOOK_ENCRYPTION_KEY: "",
    });
    const countSubs = async () =>
      (
        await env.DB.prepare(
          `SELECT COUNT(*) AS n FROM v11_mcp_event_subscriptions WHERE org_id = ?`,
        )
          .bind(org.id)
          .first<{ n: number }>()
      )?.n ?? 0;

    // SSRF & scheme rejections
    const blockedUrls = [
      "http://hooks.example.com/cb",
      "https://127.0.0.1/cb",
      "https://10.0.0.1/cb",
      "https://169.254.169.254/latest",
      "https://localhost/cb",
      "https://[::1]/cb",
    ];
    for (const callbackUrl of blockedUrls) {
      const fetchSpy = vi.fn<typeof fetch>();
      const res = await subscribeMcpEvents(
        bindings,
        {
          orgId: org.id,
          roomId: room.id,
          employeeId: emp.id,
          events: ["task.assigned"],
          callbackUrl,
        },
        { fetcher: fetchSpy, dnsFetcher: publicDns },
      );
      expect(res.ok).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    }

    // DNS resolving to private IP
    const dnsFail = await subscribeMcpEvents(
      bindings,
      {
        orgId: org.id,
        roomId: room.id,
        employeeId: emp.id,
        events: ["task.assigned"],
        callbackUrl: "https://rebind.example.com/cb",
      },
      { fetcher: echoChallengeFetcher(), dnsFetcher: privateDns },
    );
    expect(dnsFail.ok).toBe(false);

    // DNS rebinding between initial pin and pre-send check
    let dnsCalls = 0;
    const rebindDns: typeof fetch = async (input) => {
      dnsCalls += 1;
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const isA = url.includes("type=A&") || url.endsWith("type=A");
      const ip = dnsCalls <= 2 ? "93.184.216.34" : "127.0.0.1";
      return Response.json({ Answer: isA ? [{ type: 1, data: ip }] : [] }, { status: 200 });
    };
    const rebindRes = await subscribeMcpEvents(
      bindings,
      {
        orgId: org.id,
        roomId: room.id,
        employeeId: emp.id,
        events: ["task.assigned"],
        callbackUrl: "https://rebind.example.com/cb",
      },
      { fetcher: echoChallengeFetcher(), dnsFetcher: rebindDns },
    );
    expect(rebindRes).toMatchObject({ ok: false, code: "CHALLENGE_FAILED" });

    // Wrong challenge echo, HTTP 500, HTTP 302 redirect, oversized >4096 body
    const badResponses = [
      () => Response.json({ challenge: "wrong-echo" }, { status: 200 }),
      () => new Response("server error", { status: 500 }),
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://other.example.com/cb" },
        }),
      () => new Response(JSON.stringify({ challenge: "a".repeat(5000) }), { status: 200 }),
    ];
    for (const respond of badResponses) {
      const res = await subscribeMcpEvents(
        bindings,
        {
          orgId: org.id,
          roomId: room.id,
          employeeId: emp.id,
          events: ["task.assigned"],
          callbackUrl: "https://hooks.example.com/cb",
        },
        { fetcher: echoChallengeFetcher(respond), dnsFetcher: publicDns },
      );
      expect(res).toMatchObject({ ok: false, code: "CHALLENGE_FAILED" });
    }
    expect(await countSubs()).toBe(0);

    // A valid echo that arrives after the shared fetch/body deadline must be rejected.
    const clock = vi.spyOn(Date, "now");
    try {
      const delayed = await subscribeMcpEvents(
        bindings,
        {
          orgId: org.id,
          roomId: room.id,
          employeeId: emp.id,
          events: ["task.assigned"],
          callbackUrl: "https://hooks.example.com/cb",
        },
        {
          fetcher: echoChallengeFetcher((challenge) => {
            clock.mockReturnValue(Date.now() + 5_001);
            return Response.json({ challenge });
          }),
          dnsFetcher: publicDns,
        },
      );
      expect(delayed).toMatchObject({ ok: false, code: "CHALLENGE_FAILED" });
    } finally {
      clock.mockRestore();
    }
    expect(await countSubs()).toBe(0);

    // Fail-closed when KMS KEK is missing
    const kmsFail = await subscribeMcpEvents(
      noKms,
      {
        orgId: org.id,
        roomId: room.id,
        employeeId: emp.id,
        events: ["task.assigned"],
        callbackUrl: "https://hooks.example.com/cb",
      },
      { fetcher: echoChallengeFetcher(), dnsFetcher: publicDns },
    );
    expect(kmsFail).toMatchObject({ ok: false, code: "KMS_KEK_UNCONFIGURED" });
    expect(await countSubs()).toBe(0);

    // Valid subscription saves enc:v2: secret and clamps TTL
    const fixedNow = Date.parse("2026-12-18T00:00:00.000Z");
    const created = await subscribeMcpEvents(
      bindings,
      {
        orgId: org.id,
        roomId: room.id,
        employeeId: emp.id,
        clientId: "https://client.example.com/app.json",
        events: ["room.message.mentioned", "task.assigned"],
        callbackUrl: "https://hooks.example.com/cb",
        ttlSeconds: 10, // clamped up to 300
      },
      { fetcher: echoChallengeFetcher(), dnsFetcher: publicDns, now: () => fixedNow },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected ok");
    expect(created.refresh_before).toBe(new Date(fixedNow + 300_000).toISOString());
    expect(decodeStandardWebhookSecret(created.secret).byteLength).toBe(32);

    const dbSub = await env.DB.prepare(
      `SELECT secret_enc, status, client_id FROM v11_mcp_event_subscriptions WHERE id = ?`,
    )
      .bind(created.subscription_id)
      .first<{ secret_enc: string; status: string; client_id: string | null }>();
    expect(dbSub?.status).toBe("active");
    expect(dbSub?.client_id).toBe("https://client.example.com/app.json");
    expect(dbSub?.secret_enc.startsWith(`enc:v2:${org.id}:`)).toBe(true);
    expect(await decryptOrgEnvelopeV2(bindings, org.id, dbSub?.secret_enc ?? "")).toBe(
      created.secret,
    );

    // Enforce per-(orgId, employeeId) cap of 10 active subscriptions
    for (let i = 1; i < 10; i += 1) {
      const next = await subscribeMcpEvents(
        bindings,
        {
          orgId: org.id,
          roomId: room.id,
          employeeId: emp.id,
          events: ["task.updated"],
          callbackUrl: `https://hooks.example.com/cb/${i}`,
        },
        { fetcher: echoChallengeFetcher(), dnsFetcher: publicDns, now: () => fixedNow },
      );
      expect(next.ok).toBe(true);
    }
    const eleventh = await subscribeMcpEvents(
      bindings,
      {
        orgId: org.id,
        roomId: room.id,
        employeeId: emp.id,
        events: ["task.updated"],
        callbackUrl: "https://hooks.example.com/cb/11",
      },
      { fetcher: echoChallengeFetcher(), dnsFetcher: publicDns, now: () => fixedNow },
    );
    expect(eleventh).toMatchObject({
      ok: false,
      status: 409,
      code: "SUBSCRIPTION_LIMIT_REACHED",
    });

    // Other employee cannot revoke; owner employee revokes cleanly; second revoke returns 404
    const wrongOwner = await unsubscribeMcpEvents(bindings, {
      orgId: org.id,
      employeeId: otherEmp.id,
      subscriptionId: created.subscription_id,
    });
    expect(wrongOwner).toMatchObject({ ok: false, status: 404 });

    const revoked = await unsubscribeMcpEvents(bindings, {
      orgId: org.id,
      employeeId: emp.id,
      subscriptionId: created.subscription_id,
    });
    expect(revoked).toEqual({
      ok: true,
      subscription_id: created.subscription_id,
      status: "revoked",
    });
    const revokedAgain = await unsubscribeMcpEvents(bindings, {
      orgId: org.id,
      employeeId: emp.id,
      subscriptionId: created.subscription_id,
    });
    expect(revokedAgain).toMatchObject({ ok: false, status: 404 });
  });

  it("suppresses MCP wakes for disabled bridges, inbound webhooks, system events and unavailable branch state", async () => {
    const { org, owner, room, emp } = await seedWorkspace("MCP wakes");
    const scope = { orgId: org.id, roomId: room.id };
    const sub = await subscribeMcpEvents(
      withEnv({ KMS_MASTER_KEK: makeKmsMaterial() }),
      {
        ...scope,
        employeeId: emp.id,
        events: ["room.message.created", "room.message.mentioned", "task.created"],
        callbackUrl: "https://agent.example.com/events",
      },
      { fetcher: echoChallengeFetcher(), dnsFetcher: publicDns },
    );
    expect(sub.ok).toBe(true);
    const stub = roomStub(org.id, room.id);
    const events: string[] = [];
    let unavailable = false;
    await runInDurableObject(stub, (instance) => {
      const original = (instance as unknown as { env: Env }).env;
      const DB = Object.create(original.DB, {
        prepare: {
          value: (sql: string) => {
            if (unavailable && sql.includes("v10_room_branches"))
              throw new Error("no such table: v10_room_branches");
            return original.DB.prepare(sql);
          },
        },
      });
      Object.defineProperty(instance, "env", {
        configurable: true,
        value: Object.create(original, {
          DB: { value: DB },
          AGENT_DELIVERY: {
            value: {
              send: async (job: McpEventQueueJob) => {
                events.push(job.event_type);
              },
            },
          },
        }),
      });
    });
    const message = { ...scope, body: "External", mentionsJson: JSON.stringify([emp.id]) };
    const fromBridge = (allowAgentTrigger: boolean) =>
      stub.postExternalBridgeMessage({
        ...message,
        employeeId: emp.id,
        bridgeId: "fixture",
        platform: "telegram",
        externalSender: "fixture",
        allowAgentTrigger,
        idempotencyKey: crypto.randomUUID(),
      });
    expect((await fromBridge(false)).decision).toBe("ALLOW");
    expect(
      (
        await stub.postInboundWebhookMessage({
          ...message,
          hookId: "fixture",
          hookName: "Fixture",
          createdBy: owner.actorId,
          idempotencyKey: crypto.randomUUID(),
        })
      ).decision,
    ).toBe("ALLOW");
    expect(
      (
        await stub.emitSystemEvent({
          ...scope,
          type: "task.created",
          data: {},
          wakeEmployeeIds: [emp.id],
          wakeBody: "Private",
        })
      ).decision,
    ).toBe("ALLOW");
    expect(events).toEqual(["task.created"]);
    unavailable = true;
    expect((await fromBridge(true)).decision).toBe("ALLOW");
    expect(events).toEqual(["task.created"]);
    unavailable = false;
    expect((await fromBridge(true)).decision).toBe("ALLOW");
    expect(events.sort()).toEqual([
      "room.message.created",
      "room.message.mentioned",
      "task.created",
    ]);
  });

  it("delivers signed MCP event notifications via queue, retries 5xx to DEAD_LETTER, and filters mentions & speculative branches", async () => {
    const { store, org, owner, room, emp, addAgent } = await seedWorkspace("M3C Delivery");
    const emp2 = await addAgent("Unmentioned Agent", room.id);
    const queued: Array<{ body: unknown; delaySeconds?: number }> = [];
    const dlqNotices: unknown[] = [];
    const bindings = withEnv({
      V7_GATEWAY_ENABLED: "1",
      KMS_MASTER_KEK: makeKmsMaterial(),
      AGENT_DELIVERY: {
        send: async (body: unknown, opts?: { delaySeconds?: number }) =>
          void queued.push({ body, delaySeconds: opts?.delaySeconds }),
      },
      DEAD_LETTER: {
        send: async (body: unknown) => void dlqNotices.push(body),
      },
    });

    const sub1 = await subscribeMcpEvents(
      bindings,
      {
        orgId: org.id,
        roomId: room.id,
        employeeId: emp.id,
        events: [
          "room.message.created",
          "room.message.mentioned",
          "task.assigned",
          "approval.requested",
        ],
        callbackUrl: "https://agent1.example.com/mcp-events",
      },
      { fetcher: echoChallengeFetcher(), dnsFetcher: publicDns },
    );
    const sub2 = await subscribeMcpEvents(
      bindings,
      {
        orgId: org.id,
        roomId: room.id,
        employeeId: emp2.id,
        events: ["room.message.mentioned", "task.assigned"],
        callbackUrl: "https://agent2.example.com/mcp-events",
      },
      { fetcher: echoChallengeFetcher(), dnsFetcher: publicDns },
    );
    if (!sub1.ok || !sub2.ok) throw new Error("expected subscriptions");

    // 1. room.message.mentioned delivers only to mentioned employee
    const mentionCount = await enqueueMcpEventDeliveries(bindings, {
      orgId: org.id,
      roomId: room.id,
      eventId: createId("evt"),
      eventType: "room.message.mentioned",
      payload: { text: "ping agent 1" },
      targetEmployeeIds: [emp.id],
    });
    expect(mentionCount).toBe(1);
    const job = queued[0]?.body as McpEventQueueJob;
    expect(job.kind).toBe("v11_mcp_event_delivery");
    expect(job.subscription_id).toBe(sub1.subscription_id);

    // 2. Consumer dispatches v11_mcp_event_delivery with signed Standard Webhooks headers
    let capturedHeaders = new Headers();
    let capturedBody = "";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/")) {
        return publicDns(input, init);
      }
      capturedHeaders = new Headers(init?.headers);
      capturedBody = String(init?.body ?? "");
      return new Response("ok", { status: 202 });
    });
    try {
      const { batch, acked, retried } = makeBatch(AGENT_DELIVERY_QUEUE, [job]);
      await handleQueue(batch, bindings, undefined, {
        kind: "test",
        fetcher: globalThis.fetch,
      });
      expect(acked).toEqual([0]);
      expect(retried).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }

    expect(capturedHeaders.get("x-mcp-subscription-id")).toBe(sub1.subscription_id);
    expect(
      await verifyStandardWebhook(
        sub1.secret,
        capturedHeaders.get("webhook-id") ?? "",
        capturedHeaders.get("webhook-timestamp") ?? "",
        capturedHeaders.get("webhook-signature") ?? "",
        capturedBody,
      ),
    ).toBe(true);
    expect(JSON.parse(capturedBody)).toMatchObject({
      jsonrpc: "2.0",
      method: "notifications/event",
      params: {
        subscription_id: sub1.subscription_id,
        event: "room.message.mentioned",
        event_id: job.event_id,
        room_id: room.id,
        data: { text: "ping agent 1" },
      },
    });

    // 3. Repeated 5xx retries with exponential backoff up to MAX_PUSH_ATTEMPTS -> DEAD_LETTER
    const fail503: typeof fetch = async () => new Response("unavailable", { status: 503 });
    let currentJob: McpEventQueueJob = { ...job, event_id: createId("evt"), attempt: 1 };
    for (let attempt = 1; attempt < MAX_PUSH_ATTEMPTS; attempt += 1) {
      const res = await executeMcpEventJob(bindings, currentJob, {
        egressProvider: { kind: "test", fetcher: fail503 },
        dnsFetcher: publicDns,
      });
      expect(res).toEqual({
        outcome: "retried",
        httpStatus: 503,
        delaySeconds: backoffDelaySeconds(attempt),
      });
      const last = queued[queued.length - 1];
      expect(last?.delaySeconds).toBe(backoffDelaySeconds(attempt));
      currentJob = last?.body as McpEventQueueJob;
      expect(currentJob.attempt).toBe(attempt + 1);
    }
    const finalRes = await executeMcpEventJob(bindings, currentJob, {
      egressProvider: { kind: "test", fetcher: fail503 },
      dnsFetcher: publicDns,
    });
    expect(finalRes).toEqual({ outcome: "dead_letter", httpStatus: 503 });
    expect(dlqNotices.length).toBe(1);
    const noProviderJob: McpEventQueueJob = {
      ...job,
      event_id: createId("evt"),
      attempt: 1,
    };
    const uncalledDns = vi.fn<typeof fetch>();
    expect(await executeMcpEventJob(bindings, noProviderJob, { dnsFetcher: uncalledDns })).toEqual({
      outcome: "dead_letter",
      httpStatus: null,
    });
    expect(uncalledDns).not.toHaveBeenCalled();
    const noProviderDlq = await env.DB.prepare(
      `SELECT last_error FROM push_delivery_dead_letters WHERE org_id = ? AND event_id = ?`,
    )
      .bind(org.id, noProviderJob.event_id)
      .first<{ last_error: string }>();
    expect(noProviderDlq?.last_error).toBe("WORKERS_SOCKET_PINNING_UNAVAILABLE");
    const dlRow = await env.DB.prepare(
      `SELECT target_id, event_type, attempts, last_http_status FROM push_delivery_dead_letters WHERE org_id = ? AND event_id = ?`,
    )
      .bind(org.id, currentJob.event_id)
      .first<{
        target_id: string;
        event_type: string;
        attempts: number;
        last_http_status: number;
      }>();
    expect(dlRow).toEqual({
      target_id: sub1.subscription_id,
      event_type: "room.message.mentioned",
      attempts: MAX_PUSH_ATTEMPTS,
      last_http_status: 503,
    });

    // 4. Domain consumer dispatches message.created (+ mention), task.assigned, and approval.requested
    queued.length = 0;
    const createdTask = await taskStub(org.id).execute({
      ...owner,
      command: "create",
      taskId: null,
      assigneeId: null,
      title: "M3C MCP Task",
      objective: "Verify MCP task.assigned delivery",
      roomId: room.id,
      dependsOn: [],
      completionPolicy: "NONE",
      idempotencyKey: `idem_${crypto.randomUUID()}`,
    });
    const taskId = createdTask.taskId ?? "";
    expect(taskId).toBeTruthy();
    const taskEvt = buildTaskEvent({
      ...owner,
      command: "assign",
      roomId: room.id,
      taskId,
      idempotencyKey: `idem_${crypto.randomUUID()}`,
      occurredAt: new Date().toISOString(),
      fromState: "CREATED",
      state: "QUEUED",
      assigneeId: emp.id,
      handoffCount: 0,
      humanReviewRequired: 0,
      pauseReason: null,
      version: 2,
    });
    const domainBatch = makeBatch(DOMAIN_EVENTS_QUEUE, [
      taskEvt,
      {
        event_id: createId("evt"),
        org_id: org.id,
        room_id: room.id,
        type: "message.created",
        payload: { body: "hi @emp2", mentions_json: JSON.stringify([emp2.id]) },
      },
      {
        event_id: createId("evt"),
        org_id: org.id,
        room_id: room.id,
        type: "approval.requested",
        payload: { action: "merge" },
      },
    ]);
    await handleQueue(domainBatch.batch, bindings);
    expect(domainBatch.acked).toEqual([0, 1, 2]);
    const mcpJobs = queued
      .map((entry) => entry.body as { kind?: string; event_type?: string; employee_id?: string })
      .filter((entry) => entry.kind === "v11_mcp_event_delivery");
    expect(mcpJobs.map((j) => `${j.event_type}:${j.employee_id}`).sort()).toEqual(
      [
        `approval.requested:${emp.id}`,
        `room.message.created:${emp.id}`,
        `room.message.mentioned:${emp2.id}`,
        `task.assigned:${emp.id}`,
      ].sort(),
    );

    queued.length = 0;
    const muted = makeBatch(
      DOMAIN_EVENTS_QUEUE,
      [
        { source: "inbound_webhook" },
        { bridge_allow_agent_trigger: false },
        { agent_turn_paused: true },
      ].map((payload) => ({
        event_id: createId("evt"),
        org_id: org.id,
        room_id: room.id,
        type: "message.created",
        payload: { ...payload, mentions: [emp.id] },
      })),
    );
    await handleQueue(muted.batch, bindings);
    expect(muted.acked).toEqual([0, 1, 2]);
    expect(queued).toEqual([]);

    // 5. Speculative branch room is skipped
    const specRoom = await store.createRoom(org.id, { name: "Speculative", departmentId: null });
    await roomStub(org.id, specRoom.id).join({ ...owner, roomId: specRoom.id, employeeId: emp.id });
    const nowIso = new Date().toISOString();
    const cpId = `cp_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO v10_room_checkpoints (id, org_id, room_id, label, at_seq, events_merkle_root, created_by, created_at)
       VALUES (?, ?, ?, 'base', 0, '00', ?, ?)`,
    )
      .bind(cpId, org.id, room.id, owner.actorId, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO v10_room_branches (id, org_id, parent_room_id, branch_room_id, checkpoint_id, forked_at_seq, name, branch_mode, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, 'what-if', 'speculative', 'active', ?, ?, ?)`,
    )
      .bind(
        `br_${crypto.randomUUID().replaceAll("-", "")}`,
        org.id,
        room.id,
        specRoom.id,
        cpId,
        owner.actorId,
        nowIso,
        nowIso,
      )
      .run();
    const specSub = await subscribeMcpEvents(
      bindings,
      {
        orgId: org.id,
        roomId: specRoom.id,
        employeeId: emp.id,
        events: ["room.message.created", "task.updated"],
        callbackUrl: "https://spec.example.com/cb",
      },
      { fetcher: echoChallengeFetcher(), dnsFetcher: publicDns },
    );
    expect(specSub.ok).toBe(true);
    queued.length = 0;
    const specBatch = makeBatch(DOMAIN_EVENTS_QUEUE, [
      {
        event_id: createId("evt"),
        org_id: org.id,
        room_id: specRoom.id,
        type: "task.updated",
        payload: { state: "WORKING" },
      },
    ]);
    await handleQueue(specBatch.batch, bindings);
    expect(queued).toEqual([]);

    // 6. Revoked subscription and removed room member are skipped on execution
    await unsubscribeMcpEvents(bindings, {
      orgId: org.id,
      employeeId: emp.id,
      subscriptionId: sub1.subscription_id,
    });
    expect(
      await executeMcpEventJob(bindings, job, {
        egressProvider: {
          kind: "test",
          fetcher: async () => {
            throw new Error("should not call revoked");
          },
        },
        dnsFetcher: publicDns,
      }),
    ).toEqual({ outcome: "skipped" });

    // 7. SSRF resolution at delivery time dead-letters without invoking callback fetcher
    const ssrfJob: McpEventQueueJob = {
      kind: "v11_mcp_event_delivery",
      org_id: org.id,
      room_id: room.id,
      employee_id: emp2.id,
      subscription_id: sub2.subscription_id,
      event_id: createId("evt"),
      event_type: "room.message.mentioned",
      payload_json: JSON.stringify({ text: "ssrf" }),
      attempt: 1,
    };
    const ssrfFetch = vi.fn<typeof fetch>();
    const noDns = vi.fn<typeof fetch>();
    expect(
      await executeMcpEventJob(
        bindings,
        { ...ssrfJob, replay: true, event_type: "room.message.created" },
        { dnsFetcher: noDns },
      ),
    ).toEqual({ outcome: "skipped" });
    expect(noDns).not.toHaveBeenCalled();
    const ssrfRes = await executeMcpEventJob(bindings, ssrfJob, {
      egressProvider: { kind: "test", fetcher: ssrfFetch },
      dnsFetcher: privateDns,
    });
    expect(ssrfRes).toEqual({ outcome: "dead_letter", httpStatus: null });
    expect(ssrfFetch).not.toHaveBeenCalled();

    // 8. Deleted/inactive employee and removed room membership are skipped
    await env.DB.prepare(
      `UPDATE room_memberships SET status = 'left' WHERE org_id = ? AND room_id = ? AND employee_id = ?`,
    )
      .bind(org.id, room.id, emp2.id)
      .run();
    expect(
      await executeMcpEventJob(bindings, ssrfJob, {
        egressProvider: {
          kind: "test",
          fetcher: async () => {
            throw new Error("should not call left member");
          },
        },
        dnsFetcher: publicDns,
      }),
    ).toEqual({ outcome: "skipped" });
  });
});
