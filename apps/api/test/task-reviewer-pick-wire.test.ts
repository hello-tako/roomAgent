import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

const cands = [
  { agentId: "b", available: true, openReviews: 2 },
  { agentId: "a", available: true, openReviews: 0 },
  { agentId: "c", available: false, openReviews: 0 },
];

describe("TaskDO reviewer pick (KUMIRO_V14_REVIEWER_PICK)", () => {
  it("is disabled by default", async () => {
    const { orgId } = await fixtureWithSession();
    expect(await taskStub(orgId).pickTaskReviewers({ orgId, candidates: cands })).toEqual({
      ok: false,
      reason: "FEATURE_DISABLED",
    });
  });

  it("with the flag on, picks and validates input", async () => {
    const { orgId } = await fixtureWithSession();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_REVIEWER_PICK: "1" };
    });
    expect(await stub.pickTaskReviewers({ orgId, candidates: cands, count: 2 })).toEqual({
      ok: true,
      reviewers: ["a", "b"],
    });
    expect(
      await stub.pickTaskReviewers({ orgId, candidates: cands, exclude: ["a"], count: 1 }),
    ).toEqual({ ok: true, reviewers: ["b"] });
    expect(await stub.pickTaskReviewers({ orgId, candidates: "x" })).toEqual({
      ok: false,
      reason: "INVALID_INPUT",
    });
    expect(await stub.pickTaskReviewers({ orgId, candidates: [{ agentId: 1 }] })).toEqual({
      ok: false,
      reason: "INVALID_INPUT",
    });
    expect(await stub.pickTaskReviewers({ orgId: "org_other", candidates: cands })).toEqual({
      ok: false,
      reason: "TENANT_BOUNDARY",
    });
  });
});
