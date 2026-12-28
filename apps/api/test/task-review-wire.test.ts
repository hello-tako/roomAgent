import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

const OTHER = "emp_00000000000000000000000000000001";

async function setup() {
  const f = await fixtureWithSession();
  const plan = await f.call("task_plan", {
    room_id: f.roomId,
    idempotency_key: "review_wire_plan",
    tasks: [{ key: "a", title: "A", objective: "Review", depends_on: [], suggested_paths: [] }],
  });
  const id = (plan.tasks as Array<{ id: string }>)[0]!.id;
  await f.call("task_claim", { task_id: id, idempotency_key: "review_wire_claim" });
  return { ...f, id };
}

describe("TaskDO review gate wiring (KUMIRO_V14_TASK_REVIEW)", () => {
  it("is disabled by default and stores nothing", async () => {
    const { orgId, id } = await setup();
    const res = await taskStub(orgId).recordTaskReview({
      orgId,
      taskId: id,
      reviewerId: OTHER,
      verdict: "approve",
    });
    expect(res).toEqual({ ok: false, reason: "FEATURE_DISABLED" });
  });

  it("with the flag on, counts distinct reviewers and refuses self-review and bad input", async () => {
    const { orgId, emp, id } = await setup();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = {
        ...holder.env,
        KUMIRO_V14_TASK_REVIEW: "1",
        KUMIRO_V14_TASK_REVIEW_REQUIRED: "2",
      };
    });
    const base = { orgId, taskId: id };
    expect(await stub.recordTaskReview({ ...base, reviewerId: OTHER, verdict: "approve" })).toEqual(
      { ok: true, approvals: 1 },
    );
    expect(await stub.recordTaskReview({ ...base, reviewerId: OTHER, verdict: "approve" })).toEqual(
      { ok: true, approvals: 1 },
    );
    expect(
      await stub.recordTaskReview({ ...base, reviewerId: emp.id, verdict: "approve" }),
    ).toEqual({ ok: false, reason: "NO_SELF_APPROVAL" });
    expect(await stub.recordTaskReview({ ...base, reviewerId: OTHER, verdict: "maybe" })).toEqual({
      ok: false,
      reason: "INVALID_INPUT",
    });
    expect(
      await stub.recordTaskReview({
        ...base,
        orgId: "org_other",
        reviewerId: OTHER,
        verdict: "approve",
      }),
    ).toEqual({ ok: false, reason: "TENANT_BOUNDARY" });
    expect(
      await stub.recordTaskReview({ ...base, reviewerId: OTHER, verdict: "request_changes" }),
    ).toEqual({ ok: true, approvals: 0 });
  });
});
