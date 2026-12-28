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

function sendA2A(testEnv: Env, ws: Awaited<ReturnType<typeof setupWorkspace>>, text: string) {
  return worker.fetch(
    new Request(`https://api.kumiro.test/orgs/${ws.org.id}/a2a`, {
      method: "POST",
      headers: { authorization: `Bearer ${ws.humanToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "req",
        method: "message/send",
        params: {
          employee_id: ws.employee.id,
          room_id: ws.room.id,
          message: { role: "user", messageId: `m-${text.length}-00001`, parts: [{ text }] },
        },
      }),
    }),
    testEnv,
  );
}

const withFlag = (value: string) =>
  Object.create(env, { KUMIRO_V14_UNIFIED_ADAPTERS: { value, enumerable: true } }) as Env;

describe("V14 C2 A2A inbound policy wiring", () => {
  it("flag on: oversized text is rejected with 400", async () => {
    const ws = await setupWorkspace("C2 Policy On");
    const res = await sendA2A(withFlag("1"), ws, "x".repeat(8001));
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("TEXT_TOO_LONG");
  });

  it("flag on: normal text still accepted", async () => {
    const ws = await setupWorkspace("C2 Policy Ok");
    const res = await sendA2A(withFlag("1"), ws, "hello");
    expect(res.status).toBe(200);
  });

  it("flag off (default): oversized text behaves as before", async () => {
    const ws = await setupWorkspace("C2 Policy Off");
    const res = await sendA2A(withFlag("0"), ws, "x".repeat(8001));
    expect(res.status).toBe(200);
  });
});
