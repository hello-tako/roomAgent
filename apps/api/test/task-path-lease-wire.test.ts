import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

const OTHER = "emp_00000000000000000000000000000001";

describe("TaskDO path lease wiring (KUMIRO_V14_PATH_LEASES)", () => {
  it("is disabled by default", async () => {
    const { orgId, emp } = await fixtureWithSession();
    const stub = taskStub(orgId);
    expect(
      await stub.acquirePathLease({ orgId, employeeId: emp.id, patterns: ["src/**"] }),
    ).toEqual({
      ok: false,
      reason: "FEATURE_DISABLED",
    });
    expect(await stub.checkPathWrite({ orgId, employeeId: emp.id, path: "src/a.ts" })).toEqual({
      ok: true,
      conflicts: [],
    });
  });

  it("with the flag on, exclusive leases conflict, release frees them", async () => {
    const { orgId, emp } = await fixtureWithSession();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_PATH_LEASES: "1" };
    });
    const a = await stub.acquirePathLease({ orgId, employeeId: emp.id, patterns: ["src/**"] });
    expect(a).toMatchObject({ ok: true });
    const leaseId = (a as { leaseId: string }).leaseId;
    const b = await stub.acquirePathLease({ orgId, employeeId: OTHER, patterns: ["src/x.ts"] });
    expect(b).toMatchObject({ ok: false, reason: "PATH_LEASE_CONFLICT" });
    expect(await stub.checkPathWrite({ orgId, employeeId: OTHER, path: "src/x.ts" })).toMatchObject(
      {
        ok: false,
      },
    );
    expect(
      await stub.checkPathWrite({ orgId, employeeId: emp.id, path: "src/x.ts" }),
    ).toMatchObject({
      ok: true,
    });
    expect(await stub.releasePathLease({ orgId, employeeId: OTHER, leaseId })).toEqual({
      ok: false,
      reason: "NOT_HOLDER",
    });
    expect(await stub.releasePathLease({ orgId, employeeId: emp.id, leaseId })).toEqual({
      ok: true,
    });
    expect(
      await stub.acquirePathLease({ orgId, employeeId: OTHER, patterns: ["src/x.ts"] }),
    ).toMatchObject({
      ok: true,
    });
    expect(
      await stub.acquirePathLease({ orgId, employeeId: emp.id, patterns: ["../etc"] }),
    ).toEqual({
      ok: false,
      reason: "INVALID_PATTERNS",
    });
    expect(
      await stub.acquirePathLease({ orgId: "org_other", employeeId: emp.id, patterns: ["a"] }),
    ).toEqual({ ok: false, reason: "TENANT_BOUNDARY" });
  });
});
