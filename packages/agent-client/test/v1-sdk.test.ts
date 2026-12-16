import { describe, expect, it } from "vitest";
import {
  KumiroClient,
  verifyKumiroConnectorSignature,
  verifyKumiroWebhookSignature,
  type FetchLike,
} from "../src/v1-sdk";

const TEST_BASE_URL = "https://api.kumiro.example";
const TEST_TOKEN = "placeholder-kmr-bot-token";

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function signPayload(secret: string, timestampSec: number, rawBody: string): Promise<string> {
  const hex = await hmacHex(secret, `${timestampSec}.${rawBody}`);
  return `t=${timestampSec},v1=${hex}`;
}

describe("Kumiro TypeScript SDK (v1-sdk)", () => {
  it("sends Bearer auth header and covers status, me, rooms, listRoomMessages, messages, tasks, and webhooks", async () => {
    const calls: Array<{
      url: string;
      method: string;
      auth: string | null;
      idem: string | null;
      body?: string;
    }> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: input,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        idem: headers.get("x-idempotency-key"),
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (input.endsWith("/v1/status")) {
        return Response.json({
          ok: true,
          api_version: "v1",
          org_id: "org_123",
          scopes: ["room.read"],
        });
      }
      if (input.endsWith("/v1/me")) {
        return Response.json({
          org_id: "org_123",
          actor_type: "employee",
          actor_id: "emp_1",
          display_name: "Builder Bot",
          token_id: "tok_1",
          token_kind: "bot_pat",
          roles: ["manager"],
          scopes: ["room.read", "task.create"],
        });
      }
      if (input.endsWith("/v1/rooms")) {
        return Response.json({
          rooms: [
            { id: "room_1", name: "General", status: "active", created_at: "2026-12-01T00:00:00Z" },
          ],
        });
      }
      if (
        input.endsWith("/v1/rooms/room_1/messages?limit=20&after_seq=5") &&
        init?.method === "GET"
      ) {
        return Response.json({
          room_id: "room_1",
          events: [
            {
              type: "message.created",
              event_id: "evt_6",
              seq: 6,
              data: { body: "Incremental event" },
            },
          ],
        });
      }
      if (input.endsWith("/v1/rooms/room_1/messages") && init?.method === "POST") {
        return Response.json(
          { room_id: "room_1", seq: 42, event_id: "evt_42", duplicate: false },
          { status: 201 },
        );
      }
      if (input.endsWith("/v1/rooms/room_1/tasks?state=OPEN")) {
        return Response.json({
          room_id: "room_1",
          tasks: [
            {
              id: "task_1",
              room_id: "room_1",
              title: "Ship SDK",
              objective: "Release v1 SDK",
              state: "OPEN",
              assignee_id: null,
              updated_at: "2026-12-01T00:00:00Z",
            },
          ],
        });
      }
      if (input.endsWith("/v1/rooms/room_1/tasks")) {
        return Response.json(
          { task_id: "task_2", state: "CREATED", duplicate: false },
          { status: 201 },
        );
      }
      if (input.endsWith("/v1/webhooks") && init?.method === "GET") {
        return Response.json({ webhooks: [] });
      }
      if (input.endsWith("/v1/webhooks") && init?.method === "POST") {
        return Response.json(
          {
            webhook: {
              id: "whk_1",
              org_id: "org_123",
              name: "CI Hook",
              target_url: "https://hooks.kumiro.example/ingest",
              secret_hint: "whsec_...1234",
              events: ["room.message"],
              status: "active",
              created_by: "emp_1",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            },
            signing_secret: "placeholder-signing-secret",
          },
          { status: 201 },
        );
      }
      return Response.json(
        { error: { code: "NOT_FOUND", message: "Unknown path" } },
        { status: 404 },
      );
    };

    const client = new KumiroClient({
      baseUrl: `${TEST_BASE_URL}/`,
      token: TEST_TOKEN,
      fetch: mockFetch,
      retryBaseDelayMs: 0,
    });

    const status = await client.getStatus();
    expect(status.ok).toBe(true);
    expect(status.org_id).toBe("org_123");

    const me = await client.getMe();
    expect(me.actor_id).toBe("emp_1");

    const rooms = await client.listRooms();
    expect(rooms.rooms).toHaveLength(1);

    const history = await client.listRoomMessages("room_1", { limit: 20, afterSeq: 5 });
    expect(history.room_id).toBe("room_1");
    expect(history.events).toHaveLength(1);
    expect(history.events[0]?.seq).toBe(6);

    const msg = await client.createMessage("room_1", {
      text: "Hello from SDK",
      idempotency_key: "placeholder-idem-msg-1",
    });
    expect(msg.seq).toBe(42);

    const tasks = await client.listTasks("room_1", { state: "OPEN" });
    expect(tasks.tasks[0]?.id).toBe("task_1");

    const createdTask = await client.createTask("room_1", {
      title: "Verify build",
      objective: "Run CI suite",
    });
    expect(createdTask.task_id).toBe("task_2");

    const webhooks = await client.listWebhooks();
    expect(webhooks.webhooks).toEqual([]);

    const createdHook = await client.createWebhook({
      name: "CI Hook",
      target_url: "https://hooks.kumiro.example/ingest",
      events: ["room.message"],
    });
    expect(createdHook.webhook.id).toBe("whk_1");

    for (const call of calls) {
      expect(call.auth).toBe(`Bearer ${TEST_TOKEN}`);
    }
    const postMsgCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/messages"));
    expect(postMsgCall?.body).toBe(JSON.stringify({ text: "Hello from SDK" }));
    expect(postMsgCall?.idem).toBe("placeholder-idem-msg-1");

    const postTaskCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/tasks"));
    expect(postTaskCall?.idem).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it("retries boundedly on HTTP 429/503 for GET and idempotent POSTs, but never retries POSTs without X-Idempotency-Key", async () => {
    let attempts = 0;
    const sleeps: number[] = [];

    const retryFetch: FetchLike = async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(
          JSON.stringify({ error: { code: "RATE_LIMITED", message: "Slow down" } }),
          {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "0" },
          },
        );
      }
      if (attempts === 2) {
        return new Response(JSON.stringify({ error: { code: "UNAVAILABLE", message: "Busy" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json({ ok: true, api_version: "v1", org_id: "org_1", scopes: [] });
    };

    const client = new KumiroClient({
      baseUrl: TEST_BASE_URL,
      token: TEST_TOKEN,
      fetch: retryFetch,
      maxRetries: 2,
      retryBaseDelayMs: 25,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const status = await client.getStatus();
    expect(status.ok).toBe(true);
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([50]);

    // Auto-generated X-Idempotency-Key on createMessage must be identical across retries of one call
    const seenIdemKeys: string[] = [];
    let msgAttempts = 0;
    const msgClient = new KumiroClient({
      baseUrl: TEST_BASE_URL,
      token: TEST_TOKEN,
      maxRetries: 2,
      retryBaseDelayMs: 0,
      sleep: async () => {},
      fetch: async (_url, init) => {
        msgAttempts += 1;
        seenIdemKeys.push(new Headers(init?.headers).get("x-idempotency-key") ?? "");
        if (msgAttempts === 1) {
          return new Response(JSON.stringify({ error: { code: "BUSY", message: "Retry" } }), {
            status: 503,
          });
        }
        return Response.json(
          { room_id: "room_1", seq: 9, event_id: "evt_9", duplicate: false },
          { status: 201 },
        );
      },
    });
    const sentMsg = await msgClient.createMessage("room_1", { text: "Retry safe message" });
    expect(sentMsg.seq).toBe(9);
    expect(seenIdemKeys).toHaveLength(2);
    expect(seenIdemKeys[0]).toBeTruthy();
    expect(seenIdemKeys[0]).toBe(seenIdemKeys[1]);

    // Non-idempotent POSTs (createWebhook, testWebhook) must NOT retry on 429/503
    let nonIdemPostCalls = 0;
    const webhookClient = new KumiroClient({
      baseUrl: TEST_BASE_URL,
      token: TEST_TOKEN,
      maxRetries: 3,
      retryBaseDelayMs: 0,
      sleep: async () => {},
      fetch: async () => {
        nonIdemPostCalls += 1;
        return new Response(
          JSON.stringify({ error: { code: "SERVICE_BUSY", message: "Temporary outage" } }),
          { status: 503 },
        );
      },
    });

    await expect(
      webhookClient.createWebhook({
        name: "No Retry Hook",
        target_url: "https://hooks.kumiro.example/events",
      }),
    ).rejects.toMatchObject({ status: 503, code: "SERVICE_BUSY" });
    expect(nonIdemPostCalls).toBe(1);

    await expect(webhookClient.testWebhook("whk_123")).rejects.toMatchObject({
      status: 503,
      code: "SERVICE_BUSY",
    });
    expect(nonIdemPostCalls).toBe(2);
  });

  it("handles 204/empty 2xx bodies without SyntaxError and parses error JSON regardless of content-type", async () => {
    const emptyBodyClient = new KumiroClient({
      baseUrl: TEST_BASE_URL,
      token: TEST_TOKEN,
      maxRetries: 0,
      fetch: async (url) => {
        if (url.endsWith("/whk_204")) {
          return new Response(null, { status: 204 });
        }
        if (url.endsWith("/whk_empty200")) {
          return new Response("   ", { status: 200 });
        }
        return new Response(
          JSON.stringify({
            error: {
              code: "insufficient_scope",
              message: "Token lacks required scope.",
              request_id: "req_plain_err",
            },
          }),
          { status: 403, headers: { "content-type": "text/plain" } },
        );
      },
    });

    expect(await emptyBodyClient.deleteWebhook("whk_204")).toEqual({});
    expect(await emptyBodyClient.deleteWebhook("whk_empty200")).toEqual({});

    await expect(emptyBodyClient.listWebhooks()).rejects.toMatchObject({
      name: "KumiroApiError",
      status: 403,
      code: "insufficient_scope",
      message: "Token lacks required scope.",
      requestId: "req_plain_err",
    });
  });

  it("verifies Kumiro webhook & connector HMAC-SHA256 signatures and blocks NaN/negative replay bypasses", async () => {
    const webhookSecret = "placeholder-webhook-secret-value";
    const rawBody = JSON.stringify({ id: "evt_1", type: "webhook.test", data: { ping: true } });
    const now = 1_765_000_000;
    const signature = await signPayload(webhookSecret, now, rawBody);

    expect(
      await verifyKumiroWebhookSignature(webhookSecret, signature, rawBody, { nowSeconds: now }),
    ).toBe(true);
    expect(
      await verifyKumiroWebhookSignature("placeholder-wrong-secret", signature, rawBody, {
        nowSeconds: now,
      }),
    ).toBe(false);
    expect(
      await verifyKumiroWebhookSignature(webhookSecret, signature, `${rawBody} `, {
        nowSeconds: now,
      }),
    ).toBe(false);
    expect(
      await verifyKumiroWebhookSignature(webhookSecret, signature, rawBody, {
        nowSeconds: now + 301,
        toleranceSeconds: 300,
      }),
    ).toBe(false);

    // [MED-03] NaN, Infinity, and negative replay tolerance MUST fail closed (never bypass replay window)
    expect(
      await verifyKumiroWebhookSignature(webhookSecret, signature, rawBody, {
        nowSeconds: Number.NaN,
      }),
    ).toBe(false);
    expect(
      await verifyKumiroWebhookSignature(webhookSecret, signature, rawBody, {
        nowSeconds: now + 99_999,
        toleranceSeconds: Number.NaN,
      }),
    ).toBe(false);
    expect(
      await verifyKumiroWebhookSignature(webhookSecret, signature, rawBody, {
        nowSeconds: now + 99_999,
        toleranceSeconds: Number.POSITIVE_INFINITY,
      }),
    ).toBe(false);
    expect(
      await verifyKumiroWebhookSignature(webhookSecret, signature, rawBody, {
        nowSeconds: now,
        toleranceSeconds: -1,
      }),
    ).toBe(false);

    // [MED-02] Connector outbound signature verification (sha256=<hex> + X-Kumiro-Timestamp)
    const connectorSecret = "placeholder-connector-secret-value";
    const connectorBody = JSON.stringify({ connector_id: "w5td_1", text: "Hello outbound" });
    const colonSig = `sha256=${await hmacHex(connectorSecret, `${now}:${connectorBody}`)}`;
    const prefixedSig = `sha256=${await hmacHex(connectorSecret, `outbound:${now}:${connectorBody}`)}`;

    expect(
      await verifyKumiroConnectorSignature(connectorSecret, colonSig, String(now), connectorBody, {
        nowSeconds: now,
      }),
    ).toBe(true);
    expect(
      await verifyKumiroConnectorSignature(
        connectorSecret,
        prefixedSig,
        String(now),
        connectorBody,
        { nowSeconds: now },
      ),
    ).toBe(true);
    expect(
      await verifyKumiroWebhookSignature(connectorSecret, colonSig, connectorBody, {
        timestampHeader: String(now),
        nowSeconds: now,
      }),
    ).toBe(true);
    expect(
      await verifyKumiroConnectorSignature(connectorSecret, colonSig, String(now), connectorBody, {
        nowSeconds: now + 301,
        toleranceSeconds: 300,
      }),
    ).toBe(false);
    expect(
      await verifyKumiroConnectorSignature(connectorSecret, colonSig, String(now), connectorBody, {
        nowSeconds: Number.NaN,
      }),
    ).toBe(false);
    expect(
      await verifyKumiroConnectorSignature(connectorSecret, signature, String(now), rawBody, {
        nowSeconds: now,
      }),
    ).toBe(false);

    // Case-insensitive header deduplication in KumiroClient
    let seenHeaders: Record<string, string> = {};
    const dedupClient = new KumiroClient({
      baseUrl: "https://api.kumiro.example",
      token: "placeholder-bot-token",
      defaultHeaders: { Authorization: "Bearer placeholder-stale", "Content-Type": "text/plain" },
      fetch: async (_url, init) => {
        seenHeaders = (init?.headers as Record<string, string>) ?? {};
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      sleep: async () => {},
    });
    await dedupClient.createTask("room_1", { title: "T", objective: "O" });
    expect(seenHeaders.authorization).toBe("Bearer placeholder-bot-token");
    expect(seenHeaders["content-type"]).toBe("application/json");
    expect("Authorization" in seenHeaders).toBe(false);
    expect("Content-Type" in seenHeaders).toBe(false);
  });
});
