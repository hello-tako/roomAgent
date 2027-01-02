import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "../src/index";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

async function setup() {
  const { org, store } = await createStudio("placeholder-turns");
  const orgId = org.id;
  const roomId = (await store.createRoom(orgId, { name: "placeholder-room", departmentId: null }))
    .id;
  const owner = { orgId, actorId: org.createdByUserId, actorType: "human" as const };
  const od = organizationStub(orgId);
  const room = roomStub(orgId, roomId);
  const ids: string[] = [];
  const roleId = (await store.getRoleByCode(orgId, "employee"))!.id;
  for (let i = 0; i < 4; i++) {
    const employeeId = (await hire(store, orgId, `placeholder-agent${i}`)).id;
    await od.adoptEmployee({ ...owner, employeeId });
    await od.assignRole({ ...owner, employeeId, roleId });
    await room.join({ ...owner, roomId, employeeId });
    ids.push(employeeId);
  }
  const user = await store.createHumanUser({ displayName: "placeholder-member" });
  await od.upsertHumanMember({ ...owner, targetUserId: user.id, role: "member" });
  const token = async (actorId: string) =>
    (await od.issueHumanSession({ ...owner, actorId, ttlSeconds: 600 })).token!;
  const auth = await token(owner.actorId),
    other = await token(user.id);
  const api = (method = "GET", body?: unknown, bearer = auth) =>
    worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgId}/rooms/${roomId}/ops/turns${method === "POST" ? "/resume" : ""}`,
        {
          method,
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      ),
      env,
    );
  const wakeApi = (bearer = auth) =>
    worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${orgId}/rooms/${roomId}/ops/wake/breaker-reset`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: "{}",
        },
      ),
      env,
    );
  let index = 0;
  const say = (i: number, to: number) =>
    room.postMessage({
      orgId,
      roomId,
      actorId: ids[i]!,
      actorType: "employee",
      body: `@placeholder-agent${to} placeholder-message`,
      mentionsJson: JSON.stringify([ids[to]]),
      idempotencyKey: `placeholder-turn-${++index}`,
    });
  return { room, owner, roomId, ids, api, wakeApi, say, other };
}

it("delivers a four-agent chain beyond depth two and stops on the configured turn", async () => {
  const { room, owner, roomId, ids, api, say } = await setup();
  expect((await api("PUT", { turn_cap: 9 })).status).toBe(200);
  for (let i = 0; i < 9; i++) {
    const target = (i + 1) % 4;
    const message = await say(i % 4, target);
    expect(message.decision).toBe("ALLOW");
    expect(message.event!.data.agent_turn_paused === true).toBe(i === 8);
    const rows = await room.listDeliveries({ ...owner, roomId, seq: message.event!.seq });
    expect(rows.deliveries.map((d) => d.employeeId)).toEqual(i === 8 ? [] : [ids[target]]);
  }
  expect((await say(1, 2)).reason).toBe("TURN_CAP");
  expect(await (await api()).json()).toMatchObject({
    turn_cap: 9,
    turns: 9,
    reason: "TURN_CAP",
    cooldown_until: expect.any(String),
  });
  await room.postMessage({
    ...owner,
    roomId,
    body: "placeholder-continue",
    idempotencyKey: "placeholder-reset",
  });
  expect((await say(1, 2)).decision).toBe("ALLOW");
});

it("blocks alternating agents independently of the cap and allows only owner resume", async () => {
  const { api, say, other, wakeApi } = await setup();
  for (let i = 0; i < 6; i++) expect((await say(i % 2, 1 - (i % 2))).decision).toBe("ALLOW");
  expect((await say(0, 1)).reason).toBe("TURN_CAP");
  expect(await (await api()).json()).toMatchObject({
    turn_cap: 16,
    reason: "AGENT_LOOP",
    cooldown_until: expect.any(String),
  });
  expect((await api("POST", {}, other)).status).toBe(403);
  expect((await say(2, 3)).reason).toBe("TURN_CAP");
  expect(await (await api("POST", {})).json()).toMatchObject({
    turns: 0,
    reason: null,
    cooldown_until: null,
  });
  const wakeReset = await wakeApi();
  expect(wakeReset.status).toBe(200);
  expect((await say(0, 1)).decision).toBe("ALLOW");
});

it("limits settings to an owner and counts concurrent sends once at the boundary", async () => {
  const { api, say, other } = await setup();
  expect((await api("PUT", { turn_cap: 10 }, other)).status).toBe(403);
  for (const turn_cap of [0, 101, 1.2, "9", null])
    expect((await api("PUT", { turn_cap })).status).toBe(400);
  expect((await api("PUT", { turn_cap: 1 })).status).toBe(200);
  const results = await Promise.all([say(0, 1), say(2, 3)]);
  expect(results.map((r) => r.decision).sort()).toEqual(["ALLOW", "DENY"]);
});

it("emits breaker.reset when an owner resets the wake breaker", async () => {
  const { room, owner, roomId } = await setup();
  const res = await room.configureLimits({ ...owner, roomId, resetWakeBreaker: true });
  expect(res.decision).toBe("ALLOW");
  const log = await room.eventsSince({ ...owner, roomId, afterSeq: 0 });
  expect(log.decision).toBe("ALLOW");
  expect(log.events.map((event) => event.type)).toContain("breaker.reset");
});
