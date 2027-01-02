import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

describe("TaskDO priority ordering (KUMIRO_V14_TASK_PRIORITY)", () => {
  it("is disabled by default", async () => {
    const { orgId } = await fixtureWithSession();
    expect(await taskStub(orgId).orderTasksByPriority({ orgId, tasks: [] })).toEqual({
      ok: false,
      reason: "FEATURE_DISABLED",
    });
  });

  it("with the flag on, orders and validates input", async () => {
    const { orgId } = await fixtureWithSession();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_TASK_PRIORITY: "1" };
    });
    const r = await stub.orderTasksByPriority({
      orgId,
      nowMs: 1000,
      tasks: [
        { id: "a", priority: 0 },
        { id: "b", priority: 3 },
      ],
    });
    expect(r).toEqual({ ok: true, ids: ["b", "a"] });
    expect(await stub.orderTasksByPriority({ orgId, tasks: [{ id: 1 }] })).toEqual({
      ok: false,
      reason: "INVALID_INPUT",
    });
    expect(await stub.orderTasksByPriority({ orgId, tasks: "x" })).toEqual({
      ok: false,
      reason: "INVALID_INPUT",
    });
    expect(await stub.orderTasksByPriority({ orgId: "org_other", tasks: [] })).toEqual({
      ok: false,
      reason: "TENANT_BOUNDARY",
    });
  });
});
