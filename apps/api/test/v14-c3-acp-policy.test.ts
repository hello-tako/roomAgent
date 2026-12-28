import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

async function setupWorkspace(name: string) {
  const { store, org } = await createStudio(name);
  const ownerStub = organizationStub(org.id);
  const human = await ownerStub.issueHumanSession({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    ttlSeconds: 3600,
  });
  if (human.decision !== "ALLOW" || !human.token) throw new Error(human.reason);
  const emp = await hire(store, org.id, `${name} Bot`);
  await ownerStub.adoptEmployee({
    orgId: org.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: emp.id,
  });
  const room = await store.createRoom(org.id, { name: `${name} General`, departmentId: null });
  await roomStub(org.id, room.id).join({
    orgId: org.id,
    roomId: room.id,
    actorType: "human",
    actorId: org.createdByUserId,
    employeeId: emp.id,
  });
  return { org, humanToken: human.token, employee: emp, room };
}

function sendAcp(testEnv: Env, ws: Awaited<ReturnType<typeof setupWorkspace>>, text: string) {
  return worker.fetch(
    new Request(`https://api.kumiro.test/orgs/${ws.org.id}/acp`, {
      method: "POST",
      headers: { authorization: `Bearer ${ws.humanToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/prompt",
        params: {
          room_id: ws.room.id,
          prompt: [{ type: "text", text }],
          idempotency_key: "c3-idem-key-0001",
        },
      }),
    }),
    testEnv,
  );
}

const withFlag = (value: string) =>
  Object.create(env, { KUMIRO_V14_UNIFIED_ADAPTERS: { value, enumerable: true } }) as Env;

describe("V14 C3 ACP inbound policy wiring", () => {
  it("flag on: normal prompt is accepted like flag off", async () => {
    const wsOn = await setupWorkspace("C3 Acp On");
    const on = await sendAcp(withFlag("1"), wsOn, "hello acp");
    const wsOff = await setupWorkspace("C3 Acp Off");
    const off = await sendAcp(withFlag("0"), wsOff, "hello acp");
    expect(on.status).toBe(off.status);
    expect(on.status).toBe(200);
  });

  it("flag on: ACP's own 2000-char cap still applies", async () => {
    const ws = await setupWorkspace("C3 Acp Cap");
    const res = await sendAcp(withFlag("1"), ws, "x".repeat(2001));
    expect(res.status).toBe(400);
  });
});
