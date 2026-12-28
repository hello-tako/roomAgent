import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

async function fixture(flag: string | undefined) {
  const { store, org } = await createStudio("placeholder-breaker");
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const role = await store.getRoleByCode(org.id, "employee");
  const room = await store.createRoom(org.id, { name: "placeholder-breaker", departmentId: null });
  const stub = roomStub(org.id, room.id);
  const orgDo = organizationStub(org.id);
  const emp = await hire(store, org.id, "placeholder Breaker");
  await orgDo.adoptEmployee({ ...owner, employeeId: emp.id });
  await orgDo.assignRole({ ...owner, employeeId: emp.id, roleId: role!.id });
  await stub.join({ ...owner, roomId: room.id, employeeId: emp.id });
  await runInDurableObject(stub, (inst) => {
    const original = (inst as unknown as { env: object }).env;
    Object.defineProperty(inst, "env", {
      configurable: true,
      value: Object.create(original, {
        V7_GATEWAY_ENABLED: { value: "1" },
        KUMIRO_V14_AGENT_BREAKER: { value: flag },
        KUMIRO_V14_BREAKER_THRESHOLD: { value: "2" },
      }),
    });
  });
  const base = { orgId: org.id, roomId: room.id };
  let n = 0;
  const failTurn = async () => {
    n += 1;
    const ev = await stub.postMessage({
      ...owner,
      roomId: room.id,
      body: `ping ${n}`,
      idempotencyKey: `brk_wiring_${n}_001`,
      mentionsJson: JSON.stringify([emp.id]),
    });
    if (!ev.event) throw new Error(`post denied: ${ev.decision} ${ev.reason}`);
    const r = await stub.ackDelivery({
      ...base,
      actorType: "employee",
      actorId: emp.id,
      seq: ev.event!.seq,
      status: "failed",
    });
    return r;
  };
  const mutedEvents = async () =>
    (await stub.history({ ...base, ...owner, limit: 50 })).events.filter(
      (e) => e.type === "agent.muted",
    );
  return { failTurn, mutedEvents };
}

describe("V14 agent breaker wiring", () => {
  it("auto-mutes once after N consecutive failed turns when flag is 1", async () => {
    const f = await fixture("1");
    await f.failTurn();
    expect(await f.mutedEvents()).toHaveLength(0);
    await f.failTurn();
    const muted = await f.mutedEvents();
    expect(muted).toHaveLength(1);
    expect(JSON.stringify(muted[0])).toContain("circuit_breaker");
  });

  it("does nothing when flag is off", async () => {
    const f = await fixture(undefined);
    await f.failTurn();
    await f.failTurn();
    await f.failTurn();
    expect(await f.mutedEvents()).toHaveLength(0);
  });
});
