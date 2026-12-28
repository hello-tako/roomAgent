import { describe, expect, it } from "vitest";
import {
  TASK_LEASE_DEFAULT_TTL_S,
  TASK_LEASE_MAX_TTL_S,
  TASK_LEASE_MIN_TTL_S,
  decideTaskLease,
  leaseRecoveryChange,
  nextLeaseCheckAt,
  taskLeaseEnabled,
  taskLeaseTtlSeconds,
  type LeasedTaskView,
} from "../../../durable-objects/task/src/task-claim-lease";

const base: LeasedTaskView = {
  state: "WORKING",
  assigneeId: "emp_a",
  handoffCount: 0,
  lastActivityMs: 1_000_000,
};

describe("task claim lease (KUMIRO_V14_TASK_LEASE)", () => {
  it("flag is on only for exactly '1'", () => {
    expect(taskLeaseEnabled(undefined)).toBe(false);
    expect(taskLeaseEnabled("0")).toBe(false);
    expect(taskLeaseEnabled("true")).toBe(false);
    expect(taskLeaseEnabled("1")).toBe(true);
  });

  it("ttl falls back to default on bad input and clamps valid values", () => {
    expect(taskLeaseTtlSeconds(undefined)).toBe(TASK_LEASE_DEFAULT_TTL_S);
    expect(taskLeaseTtlSeconds("")).toBe(TASK_LEASE_DEFAULT_TTL_S);
    expect(taskLeaseTtlSeconds("abc")).toBe(TASK_LEASE_DEFAULT_TTL_S);
    expect(taskLeaseTtlSeconds(-5)).toBe(TASK_LEASE_DEFAULT_TTL_S);
    expect(taskLeaseTtlSeconds(1.5)).toBe(TASK_LEASE_DEFAULT_TTL_S);
    expect(taskLeaseTtlSeconds("5")).toBe(TASK_LEASE_MIN_TTL_S);
    expect(taskLeaseTtlSeconds(10_000_000)).toBe(TASK_LEASE_MAX_TTL_S);
    expect(taskLeaseTtlSeconds("1200")).toBe(1200);
  });

  it("ignores tasks that are not held by an assignee", () => {
    expect(decideTaskLease({ ...base, assigneeId: null }, 9e12).action).toBe("none");
    for (const state of [
      "CREATED",
      "QUEUED",
      "SUBMITTED",
      "REVIEW",
      "COMPLETED",
      "BLOCKED",
    ] as const) {
      expect(decideTaskLease({ ...base, state }, 9e12).action).toBe("none");
    }
  });

  it("keeps the lease before expiry and requeues at/after expiry", () => {
    const ttl = 600;
    const exp = base.lastActivityMs + ttl * 1000;
    expect(decideTaskLease(base, exp - 1, ttl)).toEqual({
      action: "keep",
      reason: "LEASE_ACTIVE",
      expiresAtMs: exp,
    });
    expect(decideTaskLease(base, exp, ttl)).toEqual({
      action: "requeue",
      reason: "CLAIM_LEASE_EXPIRED",
      expiredAtMs: exp,
    });
    for (const state of ["DELIVERED", "ACKNOWLEDGED"] as const) {
      expect(decideTaskLease({ ...base, state }, exp, ttl).action).toBe("requeue");
    }
  });

  it("blocks instead of requeueing once the reassign budget is spent", () => {
    const late = 9e12;
    expect(decideTaskLease({ ...base, handoffCount: 1 }, late, 600, 3).action).toBe("requeue");
    expect(decideTaskLease({ ...base, handoffCount: 2 }, late, 600, 3)).toMatchObject({
      action: "block",
      reason: "CLAIM_LEASE_EXHAUSTED",
    });
  });

  it("next check is the earliest expiry among leased tasks", () => {
    expect(nextLeaseCheckAt([], 600)).toBeNull();
    expect(nextLeaseCheckAt([{ ...base, state: "QUEUED" }], 600)).toBeNull();
    expect(
      nextLeaseCheckAt(
        [
          { ...base, lastActivityMs: 5_000_000 },
          { ...base, lastActivityMs: 2_000_000 },
          { ...base, assigneeId: null, lastActivityMs: 1 },
        ],
        600,
      ),
    ).toBe(2_000_000 + 600_000);
  });

  it("recovery change requeues, then blocks at the reassign ceiling, never above it", () => {
    const t = { ...base, lastActivityMs: 0 };
    expect(leaseRecoveryChange(t, 100_000, 600)).toBeNull();
    expect(leaseRecoveryChange({ ...t, handoffCount: 2 }, 700_000, 600)).toEqual({
      state: "QUEUED",
      reason: "CLAIM_LEASE_EXPIRED",
      count: 3,
    });
    expect(leaseRecoveryChange({ ...t, handoffCount: 7 }, 700_000, 600)).toEqual({
      state: "BLOCKED",
      reason: "CLAIM_LEASE_EXHAUSTED",
      count: 8,
    });
    expect(leaseRecoveryChange({ ...t, state: "QUEUED" }, 700_000, 600)).toBeNull();
  });
});
