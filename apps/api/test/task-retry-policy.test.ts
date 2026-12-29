import { describe, expect, it } from "vitest";
import {
  decideRetry,
  retryDelayMs,
  retryFailChange,
  taskRetryEnabled,
} from "../../../durable-objects/task/src/task-retry-policy";

describe("task retry policy (KUMIRO_V14_TASK_RETRY)", () => {
  it("flag is on only for exactly '1'", () => {
    expect(taskRetryEnabled(undefined)).toBe(false);
    expect(taskRetryEnabled("0")).toBe(false);
    expect(taskRetryEnabled("1")).toBe(true);
  });

  it("backs off exponentially and caps", () => {
    const p = { baseDelayMs: 1000, maxDelayMs: 5000 };
    expect(retryDelayMs(1, p)).toBe(1000);
    expect(retryDelayMs(2, p)).toBe(2000);
    expect(retryDelayMs(3, p)).toBe(4000);
    expect(retryDelayMs(4, p)).toBe(5000);
    expect(retryDelayMs(500, p)).toBe(5000);
  });

  it("retries transient failures until attempts are exhausted", () => {
    expect(decideRetry("transient", 1)).toEqual({ action: "retry", attempt: 2, delayMs: 30_000 });
    expect(decideRetry("timeout", 2)).toEqual({ action: "retry", attempt: 3, delayMs: 60_000 });
    expect(decideRetry("agent_error", 3)).toEqual({
      action: "block",
      reason: "attempts_exhausted",
    });
  });

  it("permanent blocks, cancelled stops, policy overrides within hard cap", () => {
    expect(decideRetry("permanent", 0)).toEqual({ action: "block", reason: "permanent_failure" });
    expect(decideRetry("cancelled", 0)).toEqual({ action: "stop", reason: "cancelled" });
    expect(decideRetry("transient", 4, { maxAttempts: 5 }).action).toBe("retry");
    expect(decideRetry("transient", 10, { maxAttempts: 99 }).action).toBe("block");
    expect(decideRetry("transient", Number.NaN).action).toBe("retry");
  });
});

describe("retryFailChange", () => {
  it("requeues until attempts are exhausted, then blocks", () => {
    expect(retryFailChange(0)).toEqual({ state: "QUEUED", reason: "RETRY", count: 1 });
    expect(retryFailChange(1)).toEqual({ state: "QUEUED", reason: "RETRY", count: 2 });
    expect(retryFailChange(2)).toEqual({ state: "BLOCKED", reason: "RETRY_EXHAUSTED", count: 3 });
  });
  it("blocks permanent failures at once and ignores cancelled", () => {
    expect(retryFailChange(0, null, "permanent")?.state).toBe("BLOCKED");
    expect(retryFailChange(0, null, "cancelled")).toBeNull();
  });
});
