import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished } from "vitest";
import worker from "../src/index";
import { compactAgentMemories, createAgentMemory } from "../src/v14-agent-memory";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function withEnv(overrides: Record<string, unknown>): Env {
  const descriptors: PropertyDescriptorMap = {};
  for (const [key, value] of Object.entries(overrides)) {
    descriptors[key] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

async function api(e: Env, path: string, token: string) {
  return worker.fetch(
    new Request(`https://api.kumiro.test${path}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
    e,
    ctx,
  );
}

describe("V14 memory isolation and compaction regressions", () => {
  it("denies room-pinned memory reads for a never-member and a removed member", async () => {
    const { store, org } = await createStudio("memory-isolation");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const room = await store.createRoom(org.id, { name: "Memory room", departmentId: null });
    const otherRoom = await store.createRoom(org.id, { name: "Other room", departmentId: null });
    const agent = await hire(store, org.id, "Memory agent");
    const neverMember = await hire(store, org.id, "Never member");
    const od = organizationStub(org.id);
    const role = await store.getRoleByCode(org.id, "employee");
    await od.adoptEmployee({ ...owner, employeeId: agent.id });
    await od.adoptEmployee({ ...owner, employeeId: neverMember.id });
    await od.assignRole({ ...owner, employeeId: agent.id, roleId: role!.id });
    await od.assignRole({ ...owner, employeeId: neverMember.id, roleId: role!.id });
    const roomDo = roomStub(org.id, room.id);
    await roomDo.join({ ...owner, roomId: room.id, employeeId: agent.id });
    const ownerToken = (await od.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;
    const e = withEnv({ V7_GATEWAY_ENABLED: "1" });
    await createAgentMemory(env.DB, {
      orgId: org.id,
      employeeId: agent.id,
      roomId: room.id,
      title: "Private room lesson",
      contentMd: "Only visible while the agent is a member.",
    });

    const never = await api(
      e,
      `/orgs/${org.id}/agents/${neverMember.id}/memories?room_id=${room.id}`,
      ownerToken,
    );
    expect(never.status).toBe(403);

    const removed = await roomDo.leave({ ...owner, roomId: room.id, employeeId: agent.id });
    expect(removed.decision).toBe("ALLOW");
    const afterRemoval = await api(
      e,
      `/orgs/${org.id}/agents/${agent.id}/memories?room_id=${room.id}`,
      ownerToken,
    );
    expect(afterRemoval.status).toBe(403);

    // A member of a different room is not a substitute for membership in the requested room.
    await roomStub(org.id, otherRoom.id).join({
      ...owner,
      roomId: otherRoom.id,
      employeeId: agent.id,
    });
    const wrongRoom = await api(
      e,
      `/orgs/${org.id}/agents/${agent.id}/memories?room_id=${room.id}`,
      ownerToken,
    );
    expect(wrongRoom.status).toBe(403);

    onTestFinished(async () => {
      await env.DB.prepare("DELETE FROM agent_memories WHERE org_id = ?").bind(org.id).run();
    });
  });

  it("uses a deterministic checkpoint and does not duplicate it on retry", async () => {
    const { store, org } = await createStudio("memory-compaction");
    const employee = await hire(store, org.id, "Compactor");
    const room = await store.createRoom(org.id, { name: "Compaction room", departmentId: null });
    const now = new Date().toISOString();
    await env.DB.prepare("UPDATE employees SET status = 'active' WHERE org_id = ? AND id = ?")
      .bind(org.id, employee.id)
      .run();
    for (let i = 0; i < 8; i += 1) {
      await createAgentMemory(env.DB, {
        orgId: org.id,
        employeeId: employee.id,
        roomId: room.id,
        title: `Lesson ${i}`,
        contentMd: `Detail ${i}`,
        sourceSeq: i + 1,
      });
    }
    const first = await compactAgentMemories(env.DB, org.id, employee.id, 6);
    expect(first.compacted).toBeGreaterThan(0);
    expect(first.summaryId).toBeTruthy();
    const second = await compactAgentMemories(env.DB, org.id, employee.id, 6);
    expect(second.compacted).toBe(0);
    expect(second.summaryId).toBeNull();
    const summaries = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM agent_memories WHERE org_id = ? AND employee_id = ? AND id = ?",
    )
      .bind(org.id, employee.id, first.summaryId)
      .first<{ n: number }>();
    expect(summaries?.n).toBe(1);
    void now;
    onTestFinished(async () => {
      await env.DB.prepare("DELETE FROM agent_memories WHERE org_id = ?").bind(org.id).run();
    });
  });
});
