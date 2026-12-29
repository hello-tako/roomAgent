import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

describe("TaskDO DAG wiring (KUMIRO_V14_TASK_DAG)", () => {
  it("is disabled by default", async () => {
    const { orgId, emp } = await fixtureWithSession();
    const stub = taskStub(orgId);
    expect(await stub.setDagPlan({ orgId, employeeId: emp.id, nodes: [{ id: "a" }] })).toEqual({
      ok: false,
      reason: "FEATURE_DISABLED",
    });
    expect(await stub.getDagView({ orgId })).toEqual({ ok: false, reason: "FEATURE_DISABLED" });
  });

  it("with the flag on: validates, tracks ready and unreachable nodes", async () => {
    const { orgId, emp } = await fixtureWithSession();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_TASK_DAG: "1" };
    });
    const nodes = [{ id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] }];
    expect(
      await stub.setDagPlan({
        orgId,
        employeeId: emp.id,
        nodes: [
          { id: "x", dependsOn: ["y"] },
          { id: "y", dependsOn: ["x"] },
        ],
      }),
    ).toMatchObject({ ok: false, reason: "CYCLE" });
    expect(await stub.setDagPlan({ orgId, employeeId: emp.id, nodes: [{ id: "../" }] })).toEqual({
      ok: false,
      reason: "INVALID_NODES",
    });
    expect(await stub.setDagPlan({ orgId, employeeId: emp.id, nodes })).toEqual({
      ok: true,
      order: ["a", "b", "c"],
      ready: ["a"],
    });
    expect(
      await stub.setDagNodeStatus({ orgId, employeeId: emp.id, nodeId: "a", status: "done" }),
    ).toEqual({ ok: true, ready: ["b"], unreachable: [] });
    expect(
      await stub.setDagNodeStatus({ orgId, employeeId: emp.id, nodeId: "b", status: "failed" }),
    ).toEqual({ ok: true, ready: [], unreachable: ["c"] });
    expect(
      await stub.setDagNodeStatus({ orgId, employeeId: emp.id, nodeId: "zz", status: "done" }),
    ).toEqual({ ok: false, reason: "NOT_FOUND" });
    expect(
      await stub.setDagNodeStatus({ orgId, employeeId: emp.id, nodeId: "a", status: "bogus" }),
    ).toEqual({ ok: false, reason: "INVALID_STATUS" });
    expect(await stub.getDagView({ orgId: "org_other" })).toEqual({
      ok: false,
      reason: "TENANT_BOUNDARY",
    });
  });
});
