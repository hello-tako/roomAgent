import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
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
  return { room, owner, roomId, ids, api, say, other };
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
  const { api, say, other } = await setup();
  for (let i = 0; i < 6; i++) expect((await say(i % 2, 1 - (i % 2))).decision).toBe("ALLOW");
  expect((await say(0, 1)).reason).toBe("TURN_CAP");
  expect(await (await api()).json()).toMatchObject({
    turn_cap: 6,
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
  expect((await say(0, 1)).decision).toBe("ALLOW");
});

it("limits settings to an owner and counts concurrent sends once at the boundary", async () => {
  const { api, say, other } = await setup();
  expect((await api("PUT", { turn_cap: 10 }, other)).status).toBe(403);
  for (const turn_cap of [0, 17, 99, 101, 1.2, "9", null])
    expect((await api("PUT", { turn_cap })).status).toBe(400);
  expect((await api("PUT", { turn_cap: 1 })).status).toBe(200);
  const results = await Promise.all([say(0, 1), say(2, 3)]);
  expect(results.map((r) => r.decision).sort()).toEqual(["ALLOW", "DENY"]);
});

it("defaults to 6 turns, supports setting 10, emits turn_cap_reached, and resets on human reply", async () => {
  const { room, owner, roomId, api, say } = await setup();
  expect(await (await api()).json()).toMatchObject({ turn_cap: 6, turns: 0, reason: null });
  for (let i = 0; i < 6; i++) {
    const res = await say(i % 4, (i + 1) % 4);
    expect(res.decision).toBe("ALLOW");
    expect(res.event!.data.agent_turn_paused === true).toBe(i === 5);
  }
  expect((await say(2, 3)).reason).toBe("TURN_CAP");
  const hist = await room.history({ ...owner, roomId, limit: 20 });
  const capEvent = hist.events.find((e) => e.type === "turn_cap_reached");
  expect(capEvent).toBeDefined();
  expect(capEvent!.data).toMatchObject({
    reason: "TURN_CAP",
    turn_cap: 6,
    turns: 6,
  });
  await room.postMessage({
    ...owner,
    roomId,
    body: "placeholder-human-reset",
    idempotencyKey: "placeholder-human-reset-1",
  });
  expect((await api("PUT", { turn_cap: 10 })).status).toBe(200);
  for (let i = 0; i < 10; i++) {
    const res = await say(i % 4, (i + 1) % 4);
    expect(res.decision).toBe("ALLOW");
    expect(res.event!.data.agent_turn_paused === true).toBe(i === 9);
  }
  expect((await say(0, 1)).reason).toBe("TURN_CAP");
  expect((await api("PUT", { turn_cap: 99 })).status).toBe(400);
});

it("R12-2: emits turn_cap_reached once per pause cycle, resets flag on human reply and owner resume", async () => {
  const { room, owner, roomId, api, say } = await setup();
  for (let i = 0; i < 6; i++) {
    expect((await say(i % 4, (i + 1) % 4)).decision).toBe("ALLOW");
  }
  // 3 consecutive agent messages after cap -> denied, still exactly 1 turn_cap_reached event
  for (let i = 0; i < 3; i++) {
    expect((await say(i % 4, (i + 1) % 4)).reason).toBe("TURN_CAP");
  }
  const hist1 = await room.history({ ...owner, roomId, limit: 30 });
  expect(hist1.events.filter((e) => e.type === "turn_cap_reached")).toHaveLength(1);
  const notifiedAfterCap = await runInDurableObject(
    room,
    (_inst, state) =>
      state.storage.sql
        .exec<{ turn_cap_notified: number }>(
          "SELECT turn_cap_notified FROM room_state WHERE id = 1",
        )
        .one().turn_cap_notified,
  );
  expect(notifiedAfterCap).toBe(1);

  // Human reply resets counter and notification flag
  await room.postMessage({
    ...owner,
    roomId,
    body: "placeholder-human-continue",
    idempotencyKey: "r12_2_human_reset",
  });
  const notifiedAfterHuman = await runInDurableObject(
    room,
    (_inst, state) =>
      state.storage.sql
        .exec<{ turn_cap_notified: number }>(
          "SELECT turn_cap_notified FROM room_state WHERE id = 1",
        )
        .one().turn_cap_notified,
  );
  expect(notifiedAfterHuman).toBe(0);

  // Agents hit cap again + 3 more attempts -> total 2 turn_cap_reached events
  for (let i = 0; i < 6; i++) {
    expect((await say(i % 4, (i + 1) % 4)).decision).toBe("ALLOW");
  }
  for (let i = 0; i < 3; i++) {
    expect((await say(i % 4, (i + 1) % 4)).reason).toBe("TURN_CAP");
  }
  const hist2 = await room.history({ ...owner, roomId, limit: 50 });
  expect(hist2.events.filter((e) => e.type === "turn_cap_reached")).toHaveLength(2);

  // Owner resume also resets notification flag
  expect((await api("POST", {})).status).toBe(200);
  const notifiedAfterResume = await runInDurableObject(
    room,
    (_inst, state) =>
      state.storage.sql
        .exec<{ turn_cap_notified: number }>(
          "SELECT turn_cap_notified FROM room_state WHERE id = 1",
        )
        .one().turn_cap_notified,
  );
  expect(notifiedAfterResume).toBe(0);
});
