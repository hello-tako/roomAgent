import { describe, expect, it } from "vitest";
import {
  KumiroApiError,
  KumiroClient,
  verifyKumiroWebhookSignature,
  type FetchLike,
} from "../src/v1-sdk";

const TEST_BASE_URL = "https://api.kumiro.example";
const TEST_TOKEN = "placeholder-kmr-bot-token";

async function signPayload(secret: string, timestampSec: number, rawBody: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestampSec}.${rawBody}`));
  const hex = Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${timestampSec},v1=${hex}`;
}

describe("Kumiro TypeScript SDK (v1-sdk)", () => {
  it("sends Bearer auth header and covers status, me, rooms, messages, tasks, and webhooks", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];

    const mockFetch: FetchLike = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: input,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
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
      if (input.endsWith("/v1/rooms/room_1/messages")) {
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

    const msg = await client.createMessage("room_1", {
      text: "Hello from SDK",
      idempotency_key: "idem-msg-1",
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
    expect(calls.find((c) => c.url.endsWith("/messages"))?.body).toBe(
      JSON.stringify({ text: "Hello from SDK" }),
    );
  });

  it("retries boundedly on HTTP 429 and 503 before succeeding or throwing KumiroApiError", async () => {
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

    let exhaustedCalls = 0;
    const always503 = new KumiroClient({
      baseUrl: TEST_BASE_URL,
      token: TEST_TOKEN,
      maxRetries: 1,
      retryBaseDelayMs: 10,
      sleep: async () => {},
      fetch: async () => {
        exhaustedCalls += 1;
        return new Response(
          JSON.stringify({
            error: {
              code: "UPSTREAM_UNAVAILABLE",
              message: "Try again later",
              request_id: "req_abc12345",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      },
    });

    await expect(always503.getStatus()).rejects.toMatchObject({
      name: "KumiroApiError",
      status: 503,
      code: "UPSTREAM_UNAVAILABLE",
      requestId: "req_abc12345",
    });
    expect(exhaustedCalls).toBe(2);
  });

  it("throws typed KumiroApiError immediately on non-retryable 4xx errors", async () => {
    let calls = 0;
    const client = new KumiroClient({
      baseUrl: TEST_BASE_URL,
      token: TEST_TOKEN,
      maxRetries: 3,
      fetch: async () => {
        calls += 1;
        return new Response(
          JSON.stringify({
            error: {
              code: "insufficient_scope",
              message: "Token lacks required scope.",
              request_id: "req_scope99",
            },
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      },
    });

    try {
      await client.listWebhooks();
      expect.unreachable("Expected KumiroApiError");
    } catch (err) {
      expect(err).toBeInstanceOf(KumiroApiError);
      const apiErr = err as KumiroApiError;
      expect(apiErr.status).toBe(403);
      expect(apiErr.code).toBe("insufficient_scope");
      expect(apiErr.requestId).toBe("req_scope99");
    }
    expect(calls).toBe(1);
  });

  it("verifies Kumiro webhook HMAC-SHA256 signatures and rejects tampering/replays", async () => {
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
