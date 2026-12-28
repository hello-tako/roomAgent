import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

async function setup() {
  const f = await fixtureWithSession();
  const plan = await f.call("task_plan", {
    room_id: f.roomId,
    idempotency_key: "handoff_wire_plan",
    tasks: [{ key: "a", title: "A", objective: "Hand", depends_on: [], suggested_paths: [] }],
  });
  const id = (plan.tasks as Array<{ id: string }>)[0]!.id;
  await f.call("task_claim", { task_id: id, idempotency_key: "handoff_wire_claim" });
  return { ...f, id };
}

describe("TaskDO handoff checklist wiring (KUMIRO_V14_TASK_HANDOFF)", () => {
  it("is disabled by default and stores nothing", async () => {
    const { orgId, emp, id } = await setup();
    const stub = taskStub(orgId);
    const res = await stub.recordHandoffChecklist({
      orgId,
      taskId: id,
      employeeId: emp.id,
      reason: "NEEDS_INPUT",
      items: ["ask owner"],
    });
    expect(res).toEqual({ ok: false, reason: "FEATURE_DISABLED" });
    expect(await stub.getHandoffChecklist({ orgId, taskId: id })).toEqual({ checklist: null });
  });

  it("with the flag on, the assignee stores and reads a checklist; others and bad input are refused", async () => {
    const { orgId, emp, id } = await setup();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_TASK_HANDOFF: "1" };
    });
    const ok = await stub.recordHandoffChecklist({
      orgId,
      taskId: id,
      employeeId: emp.id,
      reason: "NEEDS_INPUT",
      note: "waiting on API key",
      items: ["ask owner", { text: "tests green", done: true }],
    });
    expect(ok).toMatchObject({ ok: true });
    const read = await stub.getHandoffChecklist({ orgId, taskId: id });
    expect(read.checklist?.items).toHaveLength(2);
    expect(
      await stub.recordHandoffChecklist({
        orgId,
        taskId: id,
        employeeId: emp.id,
        reason: "nope",
        items: ["x"],
      }),
    ).toEqual({ ok: false, reason: "INVALID_REASON" });
    expect(
      await stub.recordHandoffChecklist({
        orgId,
        taskId: id,
        employeeId: "emp_00000000000000000000000000",
        reason: "OTHER",
        items: ["x"],
      }),
    ).toMatchObject({ ok: false });
    expect(
      await stub.recordHandoffChecklist({
        orgId: "org_other",
        taskId: id,
        employeeId: emp.id,
        reason: "OTHER",
        items: ["x"],
      }),
    ).toEqual({ ok: false, reason: "TENANT_BOUNDARY" });
  });
});
