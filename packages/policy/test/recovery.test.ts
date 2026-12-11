import { afterEach, describe, it, expect, vi } from "vitest";
import { RECOVERY, breakerAfter, recoverStalled } from "../src/recovery-config";
afterEach(() => vi.useRealTimers());
describe("recovery thresholds", () => {
  it("stalls only after 15 minutes, resets on heartbeat, and fails on handoff eight", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000000);
    const start = Date.now();
    vi.advanceTimersByTime(15 * 60000);
    expect(recoverStalled("WORKING", 1, start, null, Date.now())).toBeNull();
    vi.advanceTimersByTime(1);
    expect(recoverStalled("WORKING", 1, start, null, Date.now())).toEqual({
      state: "QUEUED",
      reason: "STALLED",
      count: 2,
    });
    expect(recoverStalled("ACKNOWLEDGED", 7, start, null, Date.now())).toEqual({
      state: "FAILED",
      reason: "HANDOFF_LIMIT",
      count: 8,
    });
    expect(recoverStalled("WORKING", 1, start, Date.now(), Date.now())).toBeNull();
    expect(RECOVERY.batchSize).toBe(100);
  });
  it("breaks on three consecutive failures within an hour for thirty minutes; success clears the streak", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000000);
    const t = Date.now();
    expect(breakerAfter([t, t], 0, "failure", t).cooldownUntil).toBe(t + 30 * 60000);
    expect(breakerAfter([t - 3600001, t], 0, "failure", t).cooldownUntil).toBe(0);
    expect(breakerAfter([t, t], 0, "success", t).failures).toEqual([]);
  });
});
