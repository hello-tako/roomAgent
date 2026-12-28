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

function rpc(
  testEnv: Env,
  ws: Awaited<ReturnType<typeof setupWorkspace>>,
  method: string,
  params: Record<string, unknown>,
) {
  return worker.fetch(
    new Request(`https://api.kumiro.test/orgs/${ws.org.id}/a2a`, {
      method: "POST",
      headers: { authorization: `Bearer ${ws.humanToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "req", method, params }),
    }),
    testEnv,
  );
}

const withFlag = (value: string) =>
  Object.create(env, { KUMIRO_V14_EVENT_IDEMPOTENCY: { value, enumerable: true } }) as Env;

describe("V14 C2 A2A tasks/cancel retry", () => {
  it("flag on: a retried cancel replays the same decision", async () => {
    const ws = await setupWorkspace("C2 Cancel On");
    const e = withFlag("1");
    const sent = (await (
      await rpc(e, ws, "message/send", {
        employee_id: ws.employee.id,
        room_id: ws.room.id,
        message: { role: "user", messageId: "msg-cancel-0001", parts: [{ text: "Cancel me" }] },
      })
    ).json()) as { result: { id: string } };
    const first = await rpc(e, ws, "tasks/cancel", { id: sent.result.id });
    expect(first.status).toBe(200);
    const second = await rpc(e, ws, "tasks/cancel", { id: sent.result.id });
    expect(second.status).toBe(200);
    const json = (await second.json()) as { result: { status: { state: string } } };
    expect(json.result.status.state).toBe("canceled");
  });
});
