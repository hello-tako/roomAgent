import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OutboundQueue, outboundQueueEnabled } from "../src/outbound-queue.ts";

async function q(max?: number) {
  const d = await mkdtemp(join(tmpdir(), "oq-"));
  return new OutboundQueue(join(d, "sub", "q.jsonl"), max);
}

describe("outbound queue", () => {
  it("flag default off", () => {
    expect(outboundQueueEnabled({})).toBe(false);
    expect(outboundQueueEnabled({ KUMIRO_V14_OUTBOUND_QUEUE: "1" })).toBe(true);
  });
  it("dedups and caps", async () => {
    const a = await q(2);
    expect(await a.enqueue({ id: "1", room: "r", body: "x" })).toBe(true);
    expect(await a.enqueue({ id: "1", room: "r", body: "x" })).toBe(false);
    expect(await a.enqueue({ id: "2", room: "r", body: "y" })).toBe(true);
    expect(await a.enqueue({ id: "3", room: "r", body: "z" })).toBe(false);
  });
  it("flushes in order and stops at first failure", async () => {
    const a = await q();
    for (const id of ["1", "2", "3"]) await a.enqueue({ id, room: "r", body: id });
    const seen: string[] = [];
    const r = await a.flush(async (m) => {
      if (m.id === "2") throw new Error("offline");
      seen.push(m.id);
    });
    expect(r).toEqual({ sent: 1, remaining: 2 });
    expect(seen).toEqual(["1"]);
    const left = await a.list();
    expect(left.map((m) => m.id)).toEqual(["2", "3"]);
    expect(left[0]?.attempts).toBe(1);
    const r2 = await a.flush(async () => {});
    expect(r2).toEqual({ sent: 2, remaining: 0 });
  });
});
