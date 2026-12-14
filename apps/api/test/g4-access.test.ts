import { createId } from "@ai-company/domain";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "../src/index";
import { createStudio, hire, openBrowserSession, organizationStub, roomStub } from "./helpers";

export const opsRoutes = [
  ["GET", "board"],
  ["GET", "audit"],
  ["PUT", "board/placeholder-task"],
  ["GET", "notes?q=placeholder"],
  ["PUT", "roles/placeholder-agent"],
] as const;

it("isolates room operations before reading request bodies", async () => {
  const { org, store } = await createStudio("placeholder-org");
  const foreign = await createStudio("placeholder-foreign");
  const room = await store.createRoom(org.id, { name: "placeholder-room", departmentId: null });
  const other = await foreign.store.createRoom(foreign.org.id, {
    name: "placeholder-other",
    departmentId: null,
  });
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const stub = organizationStub(org.id);
  const token = (await stub.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;
  const emp = await hire(store, org.id, "placeholder-agent");
  const role = await store.getRoleByCode(org.id, "employee");
  await stub.adoptEmployee({ ...owner, employeeId: emp.id });
  await stub.assignRole({ ...owner, employeeId: emp.id, roleId: role!.id });
  const session = await openBrowserSession(org, emp.id, ["room.read", "task.read", "task.accept"]);
  const send = (
    method: string,
    path: string,
    roomId = room.id,
    bearer = token,
    enabled = "1",
    body?: unknown,
  ) =>
    worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${roomId}/ops/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          "x-employee-id": emp.id,
          "content-type": "application/json",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      Object.create(env, { V7_GATEWAY_ENABLED: { value: enabled } }),
      createExecutionContext(),
    );
  for (const [method, path] of opsRoutes) {
    expect((await send(method, path, room.id, token, "0")).status, path).toBe(404);
    expect((await send(method, path, other.id)).status, path).toBe(404);
    expect((await send(method, path, room.id, session.token)).status, path).toBe(403);
  }
  const deniedUpdate = async (roomId: string, bearer: string, status: number, enabled = "1") => {
    const req = new Request(
      `https://placeholder-api.test/orgs/${org.id}/rooms/${roomId}/ops/board/${createId("task")}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${bearer}`, "x-employee-id": emp.id },
        body: JSON.stringify({ status: "ACKNOWLEDGED" }),
      },
    );
    const res = await worker.fetch(
      req,
      Object.create(env, { V7_GATEWAY_ENABLED: { value: enabled } }),
      createExecutionContext(),
    );
    expect(res.status).toBe(status);
    expect(req.bodyUsed).toBe(false);
  };
  await deniedUpdate(room.id, token, 404, "0");
  await deniedUpdate(other.id, token, 404);
  await deniedUpdate(room.id, session.token, 403);
  const setRole = (role: string) => send("PUT", `roles/${emp.id}`, room.id, token, "1", { role });
  expect((await setRole("agent_readonly")).status).toBe(404);
  await roomStub(org.id, room.id).join({ ...owner, roomId: room.id, employeeId: emp.id });
  expect((await setRole("approver")).status).toBe(400);
  expect((await setRole("agent_readonly")).status).toBe(200);
  await deniedUpdate(room.id, session.token, 403);
  expect((await send("GET", "board", room.id, session.token)).status).toBe(200);
  expect((await setRole("member")).status).toBe(200);
  expect((await send("GET", "audit", room.id, session.token)).status).toBe(403);
  expect(await (await send("GET", "audit")).json()).toMatchObject({
    events: [
      { action: "role.member", subject: emp.id },
      { action: "role.agent_readonly", subject: emp.id },
    ],
  });
});
