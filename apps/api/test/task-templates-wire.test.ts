import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

describe("TaskDO template preview (KUMIRO_V14_TASK_TEMPLATES)", () => {
  it("is disabled by default", async () => {
    const { orgId } = await fixtureWithSession();
    expect(await taskStub(orgId).previewTaskTemplate({ orgId })).toEqual({
      ok: false,
      reason: "FEATURE_DISABLED",
    });
  });

  it("with the flag on, lists and expands presets", async () => {
    const { orgId } = await fixtureWithSession();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_TASK_TEMPLATES: "1" };
    });
    expect(await stub.previewTaskTemplate({ orgId })).toMatchObject({
      ok: true,
      templates: ["bugfix", "feature", "review"],
    });
    const r = await stub.previewTaskTemplate({ orgId, name: "bugfix", prefix: "t1" });
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.nodes?.map((n) => n.id)).toEqual(["t1:repro", "t1:fix", "t1:review"]);
    expect(await stub.previewTaskTemplate({ orgId, name: "nope", prefix: "t1" })).toEqual({
      ok: false,
      reason: "UNKNOWN_TEMPLATE",
    });
    expect(await stub.previewTaskTemplate({ orgId: "org_other" })).toEqual({
      ok: false,
      reason: "TENANT_BOUNDARY",
    });
  });
});
