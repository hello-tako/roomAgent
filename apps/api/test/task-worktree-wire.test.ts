import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

describe("TaskDO worktree plan (KUMIRO_V14_TASK_WORKTREE)", () => {
  it("is disabled by default", async () => {
    const { orgId } = await fixtureWithSession();
    expect(await taskStub(orgId).planWorktree({ orgId, taskId: "t1" })).toEqual({
      ok: false,
      reason: "FEATURE_DISABLED",
    });
  });

  it("with the flag on, plans a worktree and validates input", async () => {
    const { orgId } = await fixtureWithSession();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_TASK_WORKTREE: "1" };
    });
    expect(await stub.planWorktree({ orgId, taskId: "T1", title: "Fix Bug" })).toEqual({
      ok: true,
      plan: { branch: "kumiro/task/t1-fix-bug", dir: ".kumiro/worktrees/t1-fix-bug" },
    });
    expect(await stub.planWorktree({ orgId, taskId: "///" })).toEqual({
      ok: false,
      reason: "INVALID_INPUT",
    });
    expect(await stub.planWorktree({ orgId, taskId: 5 })).toEqual({
      ok: false,
      reason: "INVALID_INPUT",
    });
    expect(await stub.planWorktree({ orgId: "org_other", taskId: "t1" })).toEqual({
      ok: false,
      reason: "TENANT_BOUNDARY",
    });
  });
});
