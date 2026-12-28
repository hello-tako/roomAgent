import { describe, expect, it } from "vitest";
import {
  THREAD_SUMMARY_MAX_LINES,
  buildThreadSummary,
  isThreadSummaryEnabled,
  threadSummaryDue,
} from "../../../durable-objects/room/src/room-thread-summary";

describe("room-thread-summary", () => {
  it("flag defaults off", () => {
    expect(isThreadSummaryEnabled(undefined)).toBe(false);
    expect(isThreadSummaryEnabled("0")).toBe(false);
    expect(isThreadSummaryEnabled("1")).toBe(true);
  });
  it("due thresholds", () => {
    expect(threadSummaryDue(7, 0)).toBe(false);
    expect(threadSummaryDue(8, 0)).toBe(true);
    expect(threadSummaryDue(12, 8)).toBe(false);
    expect(threadSummaryDue(14, 8)).toBe(true);
    expect(threadSummaryDue(Number.NaN, 0)).toBe(false);
  });
  it("summary is bounded, keeps topic and latest", () => {
    const msgs = Array.from({ length: 30 }, (_, i) => ({
      seq: i + 1,
      actorId: "a",
      body: i === 5 ? "   " : "x".repeat(500) + i,
    }));
    const s = buildThreadSummary(msgs).split("\n");
    expect(s.length).toBe(THREAD_SUMMARY_MAX_LINES);
    expect(s[0]?.startsWith("#1 ")).toBe(true);
    expect(s[s.length - 1]?.startsWith("#30 ")).toBe(true);
    expect(s.every((l) => l.length < 200)).toBe(true);
    expect(buildThreadSummary([])).toBe("");
  });
});
