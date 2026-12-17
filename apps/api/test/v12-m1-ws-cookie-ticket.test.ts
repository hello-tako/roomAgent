import type { RoomEnvelope } from "@ai-company/room";
import { sha256Hex } from "@ai-company/domain";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { COOKIE_SESSION_NAME, CSRF_COOKIE_NAME } from "../src/http-principal";
import { createStudio } from "./helpers";

const ORIGIN = "https://console.kumiro.dev";
const SYNTH_COOKIE_RAW = ["cses", "11".repeat(24)].join("_");
const SYNTH_PENDING_RAW = ["cses", "pending", "22".repeat(24)].join("_");
const SYNTH_CSRF_RAW = ["placeholder", "ws", "csrf", "00112233"].join("-");

function makeEnv(): Env {
  return {
    ...env,
    ENV: "test",
    W1_SECURITY_HARDENING_ENABLED: "1",
    WEB_ORIGIN: ORIGIN,
  } as unknown as Env;
}

function makeExecCtx(): ExecutionContext {
  return {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
}

async function seedCookieSession(
  orgId: string,
  userId: string,
  rawCookie: string,
): Promise<string> {
  const sessionHash = await sha256Hex(rawCookie);
  const csrfHash = await sha256Hex(SYNTH_CSRF_RAW);
  await env.DB.prepare(
    `INSERT INTO human_cookie_sessions (
       session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at, family_id
     ) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?)`,
  )
    .bind(sessionHash, orgId, userId, csrfHash, new Date().toISOString(), `fam_${orgId.slice(4)}`)
    .run();
  return sessionHash;
}

async function requestTicket(
  orgId: string,
  roomId: string,
  headers: Record<string, string>,
): Promise<Response> {
  return worker.fetch(
    new Request(`https://api-staging.kumiro.dev/orgs/${orgId}/rooms/${roomId}/socket-ticket`, {
      method: "POST",
      headers,
    }),
    makeEnv(),
    makeExecCtx(),
  );
}

async function openSocket(orgId: string, roomId: string): Promise<WebSocket> {
  const res = await exports.default.fetch(
    `https://company.local/orgs/${orgId}/rooms/${roomId}/socket`,
    { headers: { Upgrade: "websocket" } },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) throw new Error("Missing WebSocket");
  ws.accept();
  return ws;
}

function collect(ws: WebSocket): RoomEnvelope[] {
  const items: RoomEnvelope[] = [];
  ws.addEventListener("message", (ev) => {
    items.push(JSON.parse(String(ev.data)) as RoomEnvelope);
  });
  return items;
}

async function until(
  items: RoomEnvelope[],
  pred: (items: RoomEnvelope[]) => boolean,
  label: string,
): Promise<void> {
  try {
    await vi.waitFor(() => {
      expect(pred(items)).toBe(true);
    });
  } catch (err) {
    throw new Error(`${label} timed out; received: ${JSON.stringify(items)} (${String(err)})`, {
      cause: err,
    });
  }
}

describe("RoomDO cookie-mode WebSocket ticket (M1)", () => {
  it("enforces cookie+CSRF+TOTP on socket-ticket, burns ticket on read, and revokes on logout", async () => {
    const { store, org } = await createStudio("WS Ticket Org");
    const ownerId = org.createdByUserId;
    const room = await store.createRoom(org.id, { name: "General", departmentId: null });

    const cookieHash = await seedCookieSession(org.id, ownerId, SYNTH_COOKIE_RAW);
    await seedCookieSession(org.id, ownerId, SYNTH_PENDING_RAW);

    const cookieHeader = `${COOKIE_SESSION_NAME}=${SYNTH_COOKIE_RAW}; ${CSRF_COOKIE_NAME}=${SYNTH_CSRF_RAW}`;
    const pendingHeader = `${COOKIE_SESSION_NAME}=${SYNTH_PENDING_RAW}; ${CSRF_COOKIE_NAME}=${SYNTH_CSRF_RAW}`;

    // 1. Unauthenticated -> 401
    expect((await requestTicket(org.id, room.id, { origin: ORIGIN })).status).toBe(401);

    // 2. Missing CSRF -> 403 CSRF_INVALID
    const noCsrf = await requestTicket(org.id, room.id, { origin: ORIGIN, cookie: cookieHeader });
    expect(noCsrf.status).toBe(403);
    expect(((await noCsrf.json()) as { error: { code: string } }).error.code).toBe("CSRF_INVALID");

    // 3. Pending TOTP cookie -> 403 TOTP_REQUIRED
    const pending = await requestTicket(org.id, room.id, {
      origin: ORIGIN,
      cookie: pendingHeader,
      "x-csrf-token": SYNTH_CSRF_RAW,
    });
    expect(pending.status).toBe(403);
    expect(((await pending.json()) as { error: { code: string } }).error.code).toBe(
      "TOTP_REQUIRED",
    );

    // 4. Valid cookie + CSRF -> 200 wst_ ticket
    const ok = await requestTicket(org.id, room.id, {
      origin: ORIGIN,
      cookie: cookieHeader,
      "x-csrf-token": SYNTH_CSRF_RAW,
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const { ticket } = (await ok.json()) as { ticket: string; expires_at: string };
    expect(ticket).toMatch(/^wst_[0-9a-f]{48}$/);

    // 5. Present ticket over WS -> session.ready + message.send works
    const ws1 = await openSocket(org.id, room.id);
    const msgs1 = collect(ws1);
    ws1.send(
      JSON.stringify({
        v: 1,
        type: "session.hello",
        last_seen_seq: 0,
        data: { actor_type: "human", token: ticket },
      }),
    );
    await until(msgs1, (list) => list.some((m) => m.type === "session.ready"), "session.ready");
    ws1.send(
      JSON.stringify({
        v: 1,
        type: "message.send",
        data: { body: "hello via cookie ws", idempotency_key: "idem_ws_ticket_01" },
      }),
    );
    await until(msgs1, (list) => list.some((m) => m.type === "message.created"), "message.created");

    // 6. Replay same ticket -> SESSION_INVALID
    const wsReplay = await openSocket(org.id, room.id);
    const msgsReplay = collect(wsReplay);
    wsReplay.send(
      JSON.stringify({
        v: 1,
        type: "session.hello",
        last_seen_seq: 0,
        data: { actor_type: "human", token: ticket },
      }),
    );
    await until(
      msgsReplay,
      (list) => list.some((m) => m.type === "error" && m.data.code === "SESSION_INVALID"),
      "replay SESSION_INVALID",
    );
    wsReplay.close();

    // 7. Issue second ticket, revoke cookie session, then both replay and active ws1 fail
    const ok2 = await requestTicket(org.id, room.id, {
      origin: ORIGIN,
      cookie: cookieHeader,
      "x-csrf-token": SYNTH_CSRF_RAW,
    });
    expect(ok2.status).toBe(200);
    const { ticket: ticket2 } = (await ok2.json()) as { ticket: string };

    await env.DB.prepare(`UPDATE human_cookie_sessions SET revoked_at = ? WHERE session_id = ?`)
      .bind(new Date().toISOString(), cookieHash)
      .run();

    const ws2 = await openSocket(org.id, room.id);
    const msgs2 = collect(ws2);
    ws2.send(
      JSON.stringify({
        v: 1,
        type: "session.hello",
        last_seen_seq: 0,
        data: { actor_type: "human", token: ticket2 },
      }),
    );
    await until(
      msgs2,
      (list) => list.some((m) => m.type === "error" && m.data.code === "SESSION_INVALID"),
      "revoked ticket SESSION_INVALID",
    );
    ws2.close();

    ws1.send(
      JSON.stringify({
        v: 1,
        type: "message.send",
        data: { body: "after logout", idempotency_key: "idem_ws_ticket_02" },
      }),
    );
    await until(msgs1, (list) => list.some((m) => m.type === "session.revoked"), "session.revoked");
    ws1.close();
  });
});
