import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

describe("TaskDO shared notes wiring (KUMIRO_V14_SHARED_NOTES)", () => {
  it("is disabled by default", async () => {
    const { orgId } = await fixtureWithSession();
    expect(await taskStub(orgId).getSharedNotes({ orgId })).toEqual({
      ok: false,
      reason: "FEATURE_DISABLED",
    });
  });

  it("with the flag on, writes bump version and stale base conflicts", async () => {
    const { orgId, emp } = await fixtureWithSession();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_SHARED_NOTES: "1" };
    });
    const w1 = await stub.writeSharedNotes({
      orgId,
      employeeId: emp.id,
      baseVersion: 0,
      body: "a",
    });
    expect(w1).toMatchObject({ ok: true, notes: { version: 1, body: "a" } });
    expect(
      await stub.writeSharedNotes({ orgId, employeeId: emp.id, baseVersion: 0, body: "b" }),
    ).toEqual({ ok: false, reason: "conflict" });
    expect(await stub.getSharedNotes({ orgId })).toMatchObject({ ok: true, notes: { version: 1 } });
  });
});
