import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { it, expect, vi } from "vitest";
import { handleQueue } from "../src/events/consumer";
it("exposes only the public health alias and rejects unknown queues; isolated dead letters keep their actual source", async () => {
  const res = await SELF.fetch("https://example.test/healthz");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ status: "ok", service: "kumiro-api" });
  const make = (queue: string) => {
    const msg = {
      id: crypto.randomUUID(),
      timestamp: new Date(),
      attempts: 1,
      body: {},
      ack: vi.fn(),
      retry: vi.fn(),
    };
    return {
      msg,
      batch: {
        queue,
        messages: [msg],
        retryAll: vi.fn(),
        ackAll: vi.fn(),
      } as unknown as MessageBatch<unknown>,
    };
  };
  const dead = make("kumiro-dead-letter");
  await handleQueue(dead.batch, env);
  expect(dead.msg.ack).toHaveBeenCalledOnce();
  const row = await env.DB.prepare("SELECT queue_name FROM dead_letters WHERE message_id=?")
    .bind(dead.msg.id)
    .first<{ queue_name: string }>();
  expect(row?.queue_name).toBe("kumiro-dead-letter");
  const other = make("wrong-queue");
  await handleQueue(other.batch, env);
  expect(other.msg.retry).toHaveBeenCalledOnce();
});
