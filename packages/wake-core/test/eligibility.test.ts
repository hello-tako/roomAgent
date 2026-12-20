import { describe, expect, it } from "vitest";
import { evaluateWakeTargets } from "../src/index.js";
const e = (type: string, data: Record<string, unknown>, actor_id = "a") => ({
  type,
  seq: 1,
  room_id: "r",
  actor_id,
  actor_type: "employee",
  data,
});
describe("wake eligibility", () => {
  it("suppresses self, broadcast, ack and no-wake", () => {
    expect(evaluateWakeTargets(e("message.created", { mentions: ["a", "b"] }))).toMatchObject([
      { employee_id: "b" },
    ]);
    expect(evaluateWakeTargets(e("message.created", { mentions: [] }))).toEqual([]);
    expect(evaluateWakeTargets(e("message.created", { mentions: ["b"], intent: "ack" }))).toEqual(
      [],
    );
    expect(evaluateWakeTargets(e("message.created", { mentions: ["b"], no_wake: true }))).toEqual(
      [],
    );
  });
  it("routes only eligible task and review events", () => {
    expect(
      evaluateWakeTargets(
        e("task.assigned", { assignee_id: "b", state: "CREATED", dependencies_completed: true }),
      ),
    ).toHaveLength(1);
    expect(
      evaluateWakeTargets(
        e("task.assigned", { assignee_id: "b", state: "CREATED", depends_on: ["x"] }),
      ),
    ).toEqual([]);
    expect(
      evaluateWakeTargets(
        e("task.created", {
          state: "CREATED",
          assignee_id: "b",
          depends_on: [],
          dependencies_completed: true,
        }),
      ),
    ).toMatchObject([{ employee_id: "b", reason: "task.created" }]);
    expect(
      evaluateWakeTargets(e("review.submitted", { verdict: "approved", assignee_id: "a" })),
    ).toEqual([]);
    expect(
      evaluateWakeTargets(
        e("review.submitted", { verdict: "changes_requested", assignee_id: "b" }),
      ),
    ).toHaveLength(1);
  });
});
