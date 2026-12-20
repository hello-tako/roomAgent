import { it, expect } from "vitest";
import { admit, initialChain, observe } from "../src/index.js";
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
