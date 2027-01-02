import { it, expect } from "vitest";
import {
  admit,
  DEFAULT_BREAKERS,
  initialChain,
  observe,
  rateLimitRetryMs,
} from "../src/index.js";
const msg = (seq: number, actor_id = "a") => ({
  seq,
  actor_id,
  actor_type: "employee",
  room_id: "r",
  type: "message.created",
  data: { reply_to_seq: seq - 1 },
});
it("AC-04 blocks the fourth alternating idle turn", () => {
  const s = initialChain();
  for (let i = 1; i <= 4; i++)
    expect(admit(s, [msg(i, i % 2 ? "a" : "b")], i % 2 ? "b" : "a", i)).toBe(
      i === 4 ? "IDLE_CHAT_LOOP_DETECTED" : undefined,
    );
});
it("AC-05 allows eight employee hops, resets on human activity", () => {
  const s = initialChain();
  for (let i = 1; i <= 9; i++)
    expect(admit(s, [msg(i, "agent" + i)], "b", i * 6000)).toBe(
      i === 9 ? "MAX_AUTONOMOUS_HOPS_REACHED" : undefined,
    );
  observe(s, { ...msg(10), actor_type: "human" });
  expect(s.hop_count).toBe(0);
  expect(admit(s, [msg(11)], "b", 66000)).toBeUndefined();
});
it("trips after burst and unchanged review head", () => {
  const s = initialChain();
  for (let i = 1; i <= 5; i++)
    expect(admit(s, [msg(i, "a" + i)], "b", 1)).toBe(i === 5 ? "ROOM_RATE_LIMIT" : undefined);
  const t = initialChain();
  for (let i = 1; i <= 2; i++)
    expect(
      admit(
        t,
        [
          {
            ...msg(i),
            type: "review.submitted",
            data: { task_id: "x", head_sha: "same", verdict: "changes_requested" },
          },
        ],
        "b",
        i,
      ),
    ).toBe(i === 2 ? "REVIEW_DEADLOCK" : undefined);
});
const transient = { ...DEFAULT_BREAKERS, transient_rate_limit: true };
it("transient rate limit defers wakes without tripping or losing any", () => {
  const s = initialChain();
  let now = 0;
  let passed = 0;
  const deferred: number[] = [];
  for (let i = 1; i <= 8; i++) {
    now = i * 100;
    const result = admit(s, [msg(i, "a" + i)], "b", now, transient);
    expect(result).toBe(i <= 4 ? undefined : "ROOM_RATE_LIMIT");
    if (result) deferred.push(i);
    else passed++;
  }
  expect(s.tripped_reason).toBeUndefined();
  expect(s.hop_count).toBe(4);
  for (const i of deferred) {
    const ms = rateLimitRetryMs(s, now, transient);
    expect(ms).toBeGreaterThan(0);
    expect(admit(structuredClone(s), [msg(i, "a" + i)], "b", now + ms - 1, transient)).toBe(
      "ROOM_RATE_LIMIT",
    );
    now += ms;
    expect(admit(s, [msg(i, "a" + i)], "b", now, transient)).toBeUndefined();
    passed++;
  }
  expect(passed).toBe(8);
  expect(s.hop_count).toBe(8);
});
it("transient retry waits for the 60s window", () => {
  const c = { ...transient, burst: 20 };
  const s = initialChain(20);
  for (let i = 1; i <= 12; i++) expect(admit(s, [], "b", i, c)).toBeUndefined();
  expect(admit(s, [], "b", 13, c)).toBe("ROOM_RATE_LIMIT");
  const ms = rateLimitRetryMs(s, 13, c);
  expect(ms).toBe(60001 - 13);
  expect(admit(s, [], "b", 13 + ms, c)).toBeUndefined();
});
it("transient rate limit leaves hop, deadlock and idle breakers tripping", () => {
  const hops = initialChain();
  for (let i = 1; i <= 9; i++)
    expect(admit(hops, [msg(i, "agent" + i)], "b", i * 6000, transient)).toBe(
      i === 9 ? "MAX_AUTONOMOUS_HOPS_REACHED" : undefined,
    );
  expect(hops.tripped_reason).toBe("MAX_AUTONOMOUS_HOPS_REACHED");

  const review = initialChain();
  const rejected = (seq: number) => ({
    ...msg(seq),
    type: "review.submitted",
    data: { task_id: "x", head_sha: "same", verdict: "changes_requested" },
  });
  expect(admit(review, [rejected(1)], "b", 1, transient)).toBeUndefined();
  expect(admit(review, [rejected(2)], "b", 2, transient)).toBe("REVIEW_DEADLOCK");
  expect(review.tripped_reason).toBe("REVIEW_DEADLOCK");

  const idle = initialChain();
  for (let i = 1; i <= 4; i++)
    expect(admit(idle, [msg(i, i % 2 ? "a" : "b")], i % 2 ? "b" : "a", i, transient)).toBe(
      i === 4 ? "IDLE_CHAT_LOOP_DETECTED" : undefined,
    );
  expect(idle.tripped_reason).toBe("IDLE_CHAT_LOOP_DETECTED");
});
