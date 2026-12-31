import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

const OTHER = "emp_00000000000000000000000000000001";

describe("TaskDO artifact review wiring (KUMIRO_V14_ARTIFACT_REVIEW)", () => {
  it("is disabled by default", async () => {
    const { orgId, emp } = await fixtureWithSession();
    const stub = taskStub(orgId);
    expect(await stub.addArtifact({ orgId, employeeId: emp.id, kind: "diff", title: "x" })).toEqual(
      { ok: false, reason: "FEATURE_DISABLED" },
    );
  });

  it("with the flag on, author cannot self-approve; another employee can", async () => {
    const { orgId, emp } = await fixtureWithSession();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_ARTIFACT_REVIEW: "1" };
    });
    const a = await stub.addArtifact({ orgId, employeeId: emp.id, kind: "diff", title: "patch" });
    expect(a).toMatchObject({ ok: true });
    const artifactId = (a as { artifactId: string }).artifactId;
    expect(
      await stub.reviewArtifact({ orgId, employeeId: emp.id, artifactId, action: "submit" }),
    ).toEqual({ ok: true, state: "in_review" });
    expect(
      await stub.reviewArtifact({ orgId, employeeId: emp.id, artifactId, action: "approve" }),
    ).toEqual({ ok: false, reason: "self_review" });
    expect(
      await stub.reviewArtifact({ orgId, employeeId: OTHER, artifactId, action: "reject" }),
    ).toEqual({ ok: false, reason: "comment_required" });
    expect(
      await stub.reviewArtifact({ orgId, employeeId: OTHER, artifactId, action: "approve" }),
    ).toEqual({ ok: true, state: "approved" });
    expect(await stub.addArtifact({ orgId, employeeId: emp.id, kind: "nope", title: "x" })).toEqual(
      { ok: false, reason: "INVALID_KIND" },
    );
  });
});
