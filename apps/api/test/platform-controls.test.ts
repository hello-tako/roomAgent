import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { it, expect } from "vitest";
import { fixtureWithSession } from "./task-plan-fixture";
it("applies per-organization lock, invitation, memory and DAG controls to live routes and MCP", async () => {
  const f = await fixtureWithSession();
  const base = "https://example.test/orgs/" + f.orgId;
  await env.DB.prepare(
    "INSERT INTO platform_org_controls(org_id,signup,memory,dag) VALUES(?,0,0,0)",
  )
    .bind(f.orgId)
    .run();
  const invite = await SELF.fetch(base + "/employees/" + f.emp.id + "/join-codes", {
    method: "POST",
    headers: f.humanHeaders,
  });
  expect(invite.status).toBe(403);
  expect(await f.call("room_context", { room_id: f.roomId })).toMatchObject({ code: "FORBIDDEN" });
  expect(
    await f.call("task_plan", { room_id: f.roomId, idempotency_key: "blocked_plan", tasks: [] }),
  ).toMatchObject({ code: "FORBIDDEN" });
  await env.DB.prepare("UPDATE platform_org_controls SET locked=1 WHERE org_id=?")
    .bind(f.orgId)
    .run();
  expect((await SELF.fetch(base + "/rooms", { headers: f.humanHeaders })).status).toBe(403);
  expect(await f.call("task_list", { room_id: f.roomId })).toMatchObject({ code: "FORBIDDEN" });
  await env.DB.prepare("UPDATE platform_org_controls SET locked=0 WHERE org_id=?")
    .bind(f.orgId)
    .run();
  expect((await SELF.fetch(base + "/rooms", { headers: f.humanHeaders })).status).toBe(200);
});
it("checks the real AgentDO and RoomDO allowlist plus target-bound, fresh single-use receipts", async () => {
  const { orgId, roomId, emp, fixture, call } = await fixtureWithSession();
  const adminEmail = "test-operator@example.test",
    now = new Date().toISOString(),
    auditId = crypto.randomUUID();
  const room = env.ROOM.getByName("room:" + orgId + ":" + roomId),
    agent = env.AGENT.getByName("agent:" + orgId + ":" + emp.id);
  const enter = (target = roomId) =>
    room.readPlatformIncident({ orgId, roomId: target, adminEmail, auditId });
  expect((await enter()).reason).toBe("FORBIDDEN");
  await env.DB.prepare("INSERT INTO platform_admins(email,created_at) VALUES(?,?)")
    .bind(adminEmail, now)
    .run();
  const receipt = (id: string, target: string, action: string, at = now) =>
    env.DB.prepare(
      "INSERT INTO platform_audit(id,org_id,actor,action,target,reason,created_at,idem,payload_hash) VALUES(?,?,?,?,?,'INC-2411: incident review',?,?,?)",
    )
      .bind(id, orgId, adminEmail, action, target, at, id, "synthetic")
      .run();
  await receipt(auditId, roomId, "room.break_glass", new Date(Date.now() - 120000).toISOString());
  expect((await enter()).reason).toBe("FORBIDDEN");
  await env.DB.prepare("UPDATE platform_audit SET created_at=? WHERE id=?")
    .bind(now, auditId)
    .run();
  await call("room_say", {
    room_id: roomId,
    text: "Routine incident note",
    idempotency_key: "incident_message",
  });
  expect((await enter(fixture.rooms[1]!.id)).reason).toBe("FORBIDDEN");
  const good = await enter();
  expect(good.reason).toBe("ALLOWED");
  expect(good.items.map((x) => x.body)).toContain("Routine incident note");
  expect((await enter()).reason).toBe("FORBIDDEN");
  const idempotencyKey = crypto.randomUUID(),
    input = { orgId, employeeId: emp.id, adminEmail, idempotencyKey };
  expect((await agent.resetPlatformRecovery(input)).reason).toBe("FORBIDDEN");
  await receipt(idempotencyKey, emp.id, "agent.reset.requested");
  expect((await agent.resetPlatformRecovery(input)).reason).toBe("ALLOWED");
  expect((await agent.resetPlatformRecovery(input)).reason).toBe("ALLOWED");
  await env.DB.prepare("DELETE FROM platform_admins WHERE email=?").bind(adminEmail).run();
  expect((await agent.resetPlatformRecovery(input)).reason).toBe("FORBIDDEN");
});
