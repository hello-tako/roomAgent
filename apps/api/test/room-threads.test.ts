import { describe, expect, it } from "vitest";
import {
  THREAD_WAKE_BODY_MAX,
  buildThreadReplyBroadcast,
  buildThreadWakePushData,
  selectThreadWakeTargets,
  threadWakeIdempotencyKey,
} from "../../../durable-objects/room/src/room-threads";

describe("room-threads pure helpers", () => {
  it("idempotency key uses last 24 chars", () => {
    expect(threadWakeIdempotencyKey("m".repeat(30) + "abcdefghijklmnopqrstuvwx")).toBe(
      "thr_abcdefghijklmnopqrstuvwx",
    );
  });
  it("broadcast shape", () => {
    const e = buildThreadReplyBroadcast(
      { roomId: "r", threadId: "t", parentSeq: 5, message: { a: 1 }, messageCount: 2 },
      "evt_1",
      "2026-01-01T00:00:00.000Z",
    );
    expect(e).toEqual({
      v: 1,
      type: "thread.reply.created",
      event_id: "evt_1",
      ts: "2026-01-01T00:00:00.000Z",
      data: {
        room_id: "r",
        thread_id: "t",
        parent_seq: 5,
        root_event_seq: 5,
        message: { a: 1 },
        message_count: 2,
      },
    });
  });
  it("targets exclude self employee and cap at 10", () => {
    const ids = Array.from({ length: 15 }, (_, i) => `e${i}`);
    expect(selectThreadWakeTargets(ids, "employee", "e0")).toEqual(ids.slice(1, 11));
    expect(selectThreadWakeTargets(ids, "human", "e0")).toEqual(ids.slice(0, 10));
  });
  it("push data truncates body", () => {
    const d = buildThreadWakePushData({
      roomId: "r",
      refSeq: 0,
      threadId: "t",
      messageId: "m",
      actorType: "human",
      actorId: "h",
      body: "x".repeat(5000),
      nowIso: "n",
    });
    expect(d.body.length).toBe(THREAD_WAKE_BODY_MAX);
    expect(d.event_type).toBe("thread.reply.created");
  });
});
