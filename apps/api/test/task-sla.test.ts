import { describe, expect, it } from "vitest";
import { evaluateSla, taskSlaEnabled } from "../../../durable-objects/task/src/task-sla";

const P = { warnMs: 1000, criticalAfterMs: 5000 };

describe("task SLA (KUMIRO_V14_TASK_SLA)", () => {
  it("flag on only for '1'", () => {
    expect(taskSlaEnabled(undefined)).toBe(false);
    expect(taskSlaEnabled("0")).toBe(false);
    expect(taskSlaEnabled("1")).toBe(true);
  });
  it("no deadline -> none", () => {
    expect(evaluateSla(null, 10, false, P).level).toBe("none");
    expect(evaluateSla(NaN, 10, false, P).level).toBe("none");
  });
  it("levels by time", () => {
    expect(evaluateSla(10_000, 0, false, P).level).toBe("ok");
    expect(evaluateSla(10_000, 9_500, false, P).level).toBe("warn");
    expect(evaluateSla(10_000, 10_001, false, P)).toMatchObject({
      level: "overdue",
      escalate: true,
    });
    expect(evaluateSla(10_000, 15_001, false, P)).toMatchObject({
      level: "critical",
      escalate: true,
    });
  });
  it("done tasks never escalate", () => {
    expect(evaluateSla(10, 99_999, true, P)).toMatchObject({ level: "ok", escalate: false });
  });
});
