import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { taskStub } from "./helpers";
import { fixtureWithSession } from "./task-plan-fixture";

describe("TaskDO agent match wiring (KUMIRO_V14_AGENT_MATCH)", () => {
  it("is disabled by default", async () => {
    const { orgId } = await fixtureWithSession();
    expect(await taskStub(orgId).rankAgentCandidates({ orgId, cards: [] })).toEqual({
      ok: false,
      reason: "FEATURE_DISABLED",
    });
  });

  it("with the flag on: ranks cards, rejects bad input and other tenants", async () => {
    const { orgId } = await fixtureWithSession();
    const stub = taskStub(orgId);
    await runInDurableObject(stub, async (instance) => {
      const holder = instance as unknown as { env: Record<string, unknown> };
      holder.env = { ...holder.env, KUMIRO_V14_AGENT_MATCH: "1" };
    });
    const cards = [
      { agentId: "a1", capabilities: ["ts"], activeTasks: 3 },
      { agentId: "a2", capabilities: ["ts"] },
      { agentId: "a3", capabilities: ["py"] },
    ];
    expect(
      await stub.rankAgentCandidates({
        orgId,
        cards,
        requirements: { requiredCapabilities: ["ts"] },
      }),
    ).toEqual({
      ok: true,
      ranking: [
        { agentId: "a2", score: 100 },
        { agentId: "a1", score: 85 },
      ],
    });
    expect(await stub.rankAgentCandidates({ orgId, cards: [{}] })).toEqual({
      ok: false,
      reason: "INVALID_CARDS",
    });
    expect(await stub.rankAgentCandidates({ orgId: "org_other", cards })).toEqual({
      ok: false,
      reason: "TENANT_BOUNDARY",
    });
  });
});
