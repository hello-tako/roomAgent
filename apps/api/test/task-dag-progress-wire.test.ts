import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

describe("TaskDO getDagProgress (KUMIRO_V14_TASK_DAG)", () => {
  it("is disabled by default", async () => {
    const { orgId } = await fixtureWithSession();
    expect(await taskStub(orgId).getDagProgress({ orgId })).toEqual({
      ok: false,
      reason: "FEATURE_DISABLED",
    });
  });

  it("with the flag on: reports progress and critical path", async () => {
    const { orgId, emp } = await fixtureWithSession();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_TASK_DAG: "1" };
    });
    await stub.setDagPlan({
      orgId,
      employeeId: emp.id,
      nodes: [{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] }],
    });
    await stub.setDagNodeStatus({ orgId, employeeId: emp.id, nodeId: "a", status: "done" });
    const r = await stub.getDagProgress({ orgId });
    expect(r).toMatchObject({ ok: true, criticalPath: ["a", "b", "c"] });
    if (r.ok) {
      expect(r.progress.percentDone).toBe(33);
      expect(r.progress.state).toBe("in_progress");
      expect(r.progress.ready).toEqual(["b"]);
    }
    expect(await stub.getDagProgress({ orgId: "org_other" })).toEqual({
      ok: false,
      reason: "TENANT_BOUNDARY",
    });
  });
});
