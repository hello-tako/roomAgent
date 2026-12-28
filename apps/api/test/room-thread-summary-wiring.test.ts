import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createStudio, roomStub } from "./helpers";

async function run(flag: string | undefined, count: number) {
  const { store, org } = await createStudio("placeholder-tsum");
  const room = await store.createRoom(org.id, { name: "placeholder-tsum", departmentId: null });
  const stub = roomStub(org.id, room.id);
  await stub
    .join({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      roomId: room.id,
      employeeId: org.createdByUserId,
    } as never)
    .catch(() => {});
  const uid = crypto.randomUUID().slice(0, 8);
  const threadId = `thr_sum_${uid}`;
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO w3_message_threads (id, org_id, room_id, title, message_count, created_by_type, created_by_id, created_at, updated_at)
     VALUES (?, ?, ?, 'topic', ?, 'human', ?, ?, ?)`,
  )
    .bind(threadId, org.id, room.id, count, org.createdByUserId, now, now)
    .run();
  for (let i = 1; i <= count; i += 1) {
    await env.DB.prepare(
      `INSERT INTO w3_thread_messages (id, thread_id, org_id, room_id, author_type, author_id, body, created_at)
       VALUES (?, ?, ?, ?, 'human', ?, ?, ?)`,
    )
      .bind(`tm_${uid}_${i}`, threadId, org.id, room.id, org.createdByUserId, `message ${i}`, now)
      .run();
  }
  const seen: Array<{ type?: string; data?: { summary?: string } }> = [];
  await runInDurableObject(stub, (inst) => {
    const o = (inst as unknown as { env: object }).env;
    Object.defineProperty(inst, "env", {
      configurable: true,
      value: Object.create(o, { KUMIRO_V14_THREAD_SUMMARY: { value: flag } }),
    });
    const orig = (inst as unknown as { broadcastRaw: (e: unknown) => void }).broadcastRaw.bind(
      inst,
    );
    (inst as unknown as { broadcastRaw: (e: unknown) => void }).broadcastRaw = (e) => {
      seen.push(e as never);
      orig(e);
    };
  });
  await stub.notifyThreadReply({
    orgId: org.id,
    roomId: room.id,
    threadId,
    parentSeq: null,
    message: {},
    messageId: "tm_last",
    actorType: "human",
    actorId: org.createdByUserId,
    body: "no mention",
    messageCount: count,
  });
  return seen.filter((e) => e.type === "thread.summary.updated");
}

describe("thread summary wiring", () => {
  it("emits summary when flag on and due", async () => {
    const out = await run("1", 8);
    expect(out).toHaveLength(1);
    expect(out[0]?.data?.summary).toContain("message 1");
  });
  it("emits nothing when flag off", async () => {
    expect(await run(undefined, 8)).toHaveLength(0);
  });
  it("emits nothing below the minimum", async () => {
    expect(await run("1", 3)).toHaveLength(0);
  });
});
