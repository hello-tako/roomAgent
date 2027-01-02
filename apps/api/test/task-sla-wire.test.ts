import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

describe("TaskDO SLA (KUMIRO_V14_TASK_SLA)", () => {
  it("is disabled by default", async () => {
    const { orgId } = await fixtureWithSession();
    expect(await taskStub(orgId).evaluateTaskSla({ orgId, deadlineMs: 1 })).toEqual({
      ok: false,
      reason: "FEATURE_DISABLED",
    });
  });

  it("with the flag on, evaluates and validates input", async () => {
    const { orgId } = await fixtureWithSession();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_TASK_SLA: "1" };
    });
    const r = await stub.evaluateTaskSla({ orgId, deadlineMs: 1000, nowMs: 2000 });
    expect(r).toMatchObject({ ok: true, verdict: { level: "overdue", escalate: true } });
    expect(
      await stub.evaluateTaskSla({ orgId, deadlineMs: 1000, nowMs: 2000, done: true }),
    ).toMatchObject({
      ok: true,
      verdict: { level: "ok", escalate: false },
    });
    expect(await stub.evaluateTaskSla({ orgId, deadlineMs: "x" })).toEqual({
      ok: false,
      reason: "INVALID_INPUT",
    });
    expect(await stub.evaluateTaskSla({ orgId: "org_other", deadlineMs: 1 })).toEqual({
      ok: false,
      reason: "TENANT_BOUNDARY",
    });
  });
});
