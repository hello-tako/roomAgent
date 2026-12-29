import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

async function setup() {
  const f = await fixtureWithSession();
  const plan = await f.call("task_plan", {
    room_id: f.roomId,
    idempotency_key: "budget_wire_plan",
    tasks: [{ key: "a", title: "A", objective: "Budget", depends_on: [], suggested_paths: [] }],
  });
  const id = (plan.tasks as Array<{ id: string }>)[0]!.id;
  await f.call("task_claim", { task_id: id, idempotency_key: "budget_wire_claim" });
  return { ...f, id };
}

describe("TaskDO budget wiring (KUMIRO_V14_TASK_BUDGET)", () => {
  it("is disabled by default and stores nothing", async () => {
    const { orgId, emp, id } = await setup();
    const stub = taskStub(orgId);
    const res = await stub.recordTaskBudget({
      orgId,
      taskId: id,
      employeeId: emp.id,
      budget: { maxTurns: 2 },
    });
    expect(res).toEqual({ ok: false, reason: "FEATURE_DISABLED" });
    expect((await stub.getTaskBudget({ orgId, taskId: id })).budget).toBeNull();
  });

  it("with the flag on, accumulates usage and reports warn/exceeded; refuses outsiders", async () => {
    const { orgId, emp, id } = await setup();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_TASK_BUDGET: "1" };
    });
    const a = await stub.recordTaskBudget({
      orgId,
      taskId: id,
      employeeId: emp.id,
      budget: { maxTurns: 5 },
      usageDelta: { turns: 4 },
    });
    expect(a).toMatchObject({ ok: true, decision: { status: "warn", dimension: "turns" } });
    const b = await stub.recordTaskBudget({
      orgId,
      taskId: id,
      employeeId: emp.id,
      usageDelta: { turns: 1 },
    });
    expect(b).toMatchObject({ ok: true, decision: { status: "exceeded" } });
    expect((await stub.getTaskBudget({ orgId, taskId: id })).usage?.turns).toBe(5);
    expect(
      await stub.recordTaskBudget({
        orgId,
        taskId: id,
        employeeId: "emp_00000000000000000000000000",
        usageDelta: { turns: 1 },
      }),
    ).toMatchObject({ ok: false });
    expect(
      await stub.recordTaskBudget({ orgId: "org_other", taskId: id, employeeId: emp.id }),
    ).toEqual({ ok: false, reason: "TENANT_BOUNDARY" });
  });

  it("auto-blocks on exceeded only with KUMIRO_V14_TASK_BUDGET_AUTOBLOCK=1", async () => {
    for (const autoblock of ["0", "1"]) {
      const { orgId, emp, id } = await setup();
      const stub = taskStub(orgId);
      await runInDurableObject(stub, async (instance) => {
        const holder = instance as unknown as { env: Record<string, unknown> };
        holder.env = {
          ...holder.env,
          KUMIRO_V14_TASK_BUDGET: "1",
          KUMIRO_V14_TASK_BUDGET_AUTOBLOCK: autoblock,
        };
      });
      await stub.recordTaskBudget({
        orgId,
        taskId: id,
        employeeId: emp.id,
        budget: { maxTurns: 1 },
        usageDelta: { turns: 1 },
      });
      const state = await runInDurableObject(stub, async (instance) => {
        const row = (
          instance as unknown as {
            taskById(i: string): { state: string; pause_reason: string | null } | null;
          }
        ).taskById(id);
        return row ? `${row.state}:${row.pause_reason}` : null;
      });
      if (autoblock === "1") expect(state).toBe("BLOCKED:TASK_BUDGET_EXCEEDED");
      else expect(state).not.toContain("BLOCKED");
    }
  });
});
