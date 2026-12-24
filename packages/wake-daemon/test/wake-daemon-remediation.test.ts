import { describe, expect, it } from "vitest";
import { pollRoom } from "../src/poller.js";
import { WakeStore } from "../src/store.js";
import { LlmApiAdapter } from "../src/adapters/llm-api.js";
import { WebhookAgentAdapter } from "../src/adapters/webhook-agent.js";
import type { WakeEvent } from "@ai-company/wake-core";

const batch = {
  room_id: "room",
  employee_id: "agent",
  from_seq: 1,
  to_seq: 1,
  events: [
    {
      room_id: "room",
      seq: 1,
      type: "message.created",
      data: { body: "hello", bearer: "never-show-this-bearer" },
    },
  ] as WakeEvent[],
  hop_number: 1,
  turn_id: "turn_1234",
};

describe("wake daemon remediation regressions", () => {
  it("does not advance over a gap or a truncated page", async () => {
    const store = new WakeStore();
    const seen: Array<{ seqs: number[]; next: number }> = [];
    let calls = 0;
    const controller = new AbortController();
    const client = {
      roomWait: async () => {
        calls += 1;
        return calls === 1
          ? {
              events: [
                { seq: 1, type: "message.created", data: {} },
                { seq: 3, type: "message.created", data: {} },
              ],
              next_seq: 3,
            }
          : {
              events: [{ seq: 2, type: "message.created", data: {} }],
              next_seq: 3,
              truncated: true,
            };
      },
      roomContext: async () => ({ summary: "resync" }),
    } as never;
    await pollRoom(client, store, "room", "agent", {
      signal: controller.signal,
      onEvents: (events, _state, next) => {
        seen.push({ seqs: events.map((event) => event.seq), next });
        controller.abort();
      },
    });
    expect(seen[0]).toEqual({ seqs: [1], next: 1 });
    expect(store.cursor("room", "agent")).toBe(0);
    store.close();
  });

  it("omits sensitive event metadata and context from webhook payloads", async () => {
    let body = "";
    const adapter = new WebhookAgentAdapter(
      "https://example.test/hook",
      "signing-secret",
      1000,
      async (_url, init) => {
        body = String(init?.body);
        return new Response("ok", { status: 200 });
      },
    );
    await adapter.run({
      batch,
      prompt: "ignored",
      client: { endpoint: "https://mcp.example.test" } as never,
      context: {
        summary: "Bearer never-show-this-bearer",
        token: "never-show-this-token",
        status: "open",
      },
    });
    expect(body).toContain("hello");
    expect(body).not.toContain("never-show-this-bearer");
    expect(body).not.toContain("never-show-this-token");
    expect(body).not.toContain("callback_mcp_url");
  });

  it("redacts labeled secrets from the LLM prompt before egress", async () => {
    let body = "";
    const adapter = new LlmApiAdapter({
      provider: "openai",
      model: "test",
      apiKey: "api-key",
      fetchImpl: async (_url, init) => {
        body = String(init?.body);
        return Response.json({ output_text: "done", output: [] });
      },
    });
    const client = { toolsList: async () => ({ tools: [] }) } as never;
    await adapter.run({
      client,
      batch,
      prompt: "Context bearer: never-show-this-bearer; continue",
    });
    expect(body).not.toContain("never-show-this-bearer");
    expect(body).toContain("[REDACTED]");
  });

  it("redacts exact available secrets even when unlabeled in nested egress data", async () => {
    let body = "";
    const exactKey = "exact-provider-key-7f9c";
    const adapter = new LlmApiAdapter({
      provider: "openai",
      model: "test",
      apiKey: exactKey,
      fetchImpl: async (_url, init) => {
        body = String(init?.body);
        return Response.json({ output_text: "done", output: [] });
      },
    });
    await adapter.run({
      client: { toolsList: async () => ({ tools: [] }) } as never,
      batch,
      prompt: `nested context contains ${exactKey}`,
    });
    expect(body).not.toContain(exactKey);
    expect(body).toContain("[REDACTED]");
  });

  it("persists stream frames before advancing the cursor and rejects concurrent gaps", async () => {
    const store = new WakeStore();
    expect(() => store.acceptStreamFrame("agent", 2, { seq: 2 })).toThrow("STREAM_GAP");
    expect(store.cursor("__agent_stream__", "agent")).toBe(0);

    const accepted = await Promise.all([
      Promise.resolve().then(() => store.acceptStreamFrame("agent", 1, { seq: 1 })),
      Promise.resolve().then(() => store.acceptStreamFrame("agent", 1, { seq: 1 })),
    ]);
    expect(accepted.filter(Boolean)).toHaveLength(1);
    expect(store.cursor("__agent_stream__", "agent")).toBe(1);
    expect(
      store.db.prepare("SELECT COUNT(*) AS n FROM stream_frames WHERE employee_id=?").get("agent"),
    ).toMatchObject({ n: 1 });
    store.close();
  });

  it("retains exhausted inbox in durable DLQ and makes an explicit replay available", () => {
    const store = new WakeStore();
    const exhausted = { ...batch, turn_id: "turn_dlq", to_seq: 1 };
    store.append(exhausted.events[0]!, exhausted.employee_id);
    store.deadLetter(exhausted, 3, "TURN_FAILED");

    expect(store.db.prepare("SELECT COUNT(*) AS n FROM inbox_events").get()).toMatchObject({
      n: 1,
    });
    const [entry] = store.listDlq("room", "agent");
    expect(entry?.status).toBe("pending");
    expect(store.replayDlq(entry!.id)?.turn_id).toBe("turn_dlq");
    expect(store.listDlq("room", "agent")[0]?.status).toBe("replayed");
    store.close();
  });
});
