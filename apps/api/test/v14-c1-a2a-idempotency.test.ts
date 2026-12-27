import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  deriveIdempotentId,
  isEventIdempotencyEnabled,
  normalizeClientMessageId,
} from "../src/events/idempotency";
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

type SendResult = { result: { id: string; task_id: string | null; status: { state: string } } };

function sendA2A(
  testEnv: Env,
  ws: Awaited<ReturnType<typeof setupWorkspace>>,
  message: Record<string, unknown>,
) {
  return worker.fetch(
    new Request(`https://api.kumiro.test/orgs/${ws.org.id}/a2a`, {
      method: "POST",
      headers: { authorization: `Bearer ${ws.humanToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "req",
        method: "message/send",
        params: { employee_id: ws.employee.id, room_id: ws.room.id, message },
      }),
    }),
    testEnv,
  );
}

const withFlag = (value: string) =>
  Object.create(env, { KUMIRO_V14_EVENT_IDEMPOTENCY: { value, enumerable: true } }) as Env;

async function countA2ATasks(orgId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM a2a_tasks WHERE org_id = ?`)
    .bind(orgId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

describe("V14 C1 event idempotency helpers", () => {
  it("reads the flag as off by default", () => {
    expect(isEventIdempotencyEnabled({})).toBe(false);
    expect(isEventIdempotencyEnabled({ KUMIRO_V14_EVENT_IDEMPOTENCY: "0" })).toBe(false);
    expect(isEventIdempotencyEnabled({ KUMIRO_V14_EVENT_IDEMPOTENCY: "1" })).toBe(true);
    expect(isEventIdempotencyEnabled(undefined)).toBe(false);
  });

  it("only keys on safe client message ids", () => {
    expect(normalizeClientMessageId("msg-0001")).toBe("msg-0001");
    expect(normalizeClientMessageId("  msg-0001 ")).toBe("msg-0001");
    expect(normalizeClientMessageId("short")).toBeNull();
    expect(normalizeClientMessageId("has space in id")).toBeNull();
    expect(normalizeClientMessageId(42)).toBeNull();
    expect(normalizeClientMessageId("x".repeat(129))).toBeNull();
  });

  it("derives stable, separator-safe ids", async () => {
    const a = await deriveIdempotentId("a2a_", ["ab", "c"], 32);
    expect(a).toMatch(/^a2a_[0-9a-f]{32}$/);
    expect(await deriveIdempotentId("a2a_", ["ab", "c"], 32)).toBe(a);
    expect(await deriveIdempotentId("a2a_", ["a", "bc"], 32)).not.toBe(a);
  });
});

describe("V14 C1 A2A message/send retry dedupe", () => {
  it("flag on: a retry with the same messageId returns the same A2A task and linked task", async () => {
    const ws = await setupWorkspace("C1 Dedupe On");
    const e = withFlag("1");
    const message = { role: "user", messageId: "msg-retry-0001", parts: [{ text: "Draft notes" }] };

    const first = await sendA2A(e, ws, message);
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as SendResult;
    const second = await sendA2A(e, ws, message);
    expect(second.status).toBe(200);
    const secondJson = (await second.json()) as SendResult;

    expect(secondJson.result.id).toBe(firstJson.result.id);
    expect(secondJson.result.task_id).toBe(firstJson.result.task_id);
    expect(await countA2ATasks(ws.org.id)).toBe(1);

    const other = await sendA2A(e, ws, { ...message, messageId: "msg-retry-0002" });
    expect(((await other.json()) as SendResult).result.id).not.toBe(firstJson.result.id);
    expect(await countA2ATasks(ws.org.id)).toBe(2);
  });

  it("flag on: concurrent retries still produce one A2A task", async () => {
    const ws = await setupWorkspace("C1 Dedupe Race");
    const e = withFlag("1");
    const message = { role: "user", messageId: "msg-race-0001", parts: [{ text: "Race" }] };
    const [a, b] = await Promise.all([sendA2A(e, ws, message), sendA2A(e, ws, message)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const ida = ((await a.json()) as SendResult).result.id;
    const idb = ((await b.json()) as SendResult).result.id;
    expect(ida).toBe(idb);
    expect(await countA2ATasks(ws.org.id)).toBe(1);
  });

  it("flag off (default): behavior unchanged, each send creates a new A2A task", async () => {
    const ws = await setupWorkspace("C1 Dedupe Off");
    const e = withFlag("0");
    const message = { role: "user", messageId: "msg-retry-0001", parts: [{ text: "Draft notes" }] };
    const first = (await (await sendA2A(e, ws, message)).json()) as SendResult;
    const second = (await (await sendA2A(e, ws, message)).json()) as SendResult;
    expect(second.result.id).not.toBe(first.result.id);
    expect(await countA2ATasks(ws.org.id)).toBe(2);
  });
});
