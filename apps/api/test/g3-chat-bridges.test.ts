import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { executeChatBridgeJob, type ChatBridgeQueueJob } from "../src/chat-bridges";
import { handleQueue } from "../src/events/consumer";
import worker from "../src/index";
import { hmacSha256Hex } from "../src/webhooks-route";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;
const ENC = "test-webhook-encryption-key-0123456789abcdef";

function withEnv(overrides: Record<string, unknown>): Env {
  const d: PropertyDescriptorMap = {};
  for (const [k, value] of Object.entries(overrides))
    d[k] = { value, enumerable: true, configurable: true };
  return Object.create(env, d) as Env;
}

const stagingEnv = (overrides: Record<string, unknown> = {}) =>
  withEnv({
    V7_GATEWAY_ENABLED: "1",
    ENV: "staging-kumiro",
    WEBHOOK_ENCRYPTION_KEY: ENC,
    ...overrides,
  });

const api = (
  e: Env,
  path: string,
  headers: Record<string, string>,
  method = "GET",
  body?: unknown,
) =>
  worker.fetch(
    new Request(`https://api.kumiro.test${path}`, {
      method,
      headers: {
        ...headers,
        ...(body !== undefined && typeof body !== "string"
          ? { "content-type": "application/json" }
          : {}),
      },
      ...(body !== undefined
        ? { body: typeof body === "string" ? body : JSON.stringify(body) }
        : {}),
    }),
    e,
    ctx,
  );

async function seed(title: string) {
  const { store, org } = await createStudio(title);
  const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
  const role = await store.getRoleByCode(org.id, "employee");
  const emp = await hire(store, org.id, `${title} Bot`);
  const orgDo = organizationStub(org.id);
  await orgDo.adoptEmployee({ ...owner, employeeId: emp.id });
  await orgDo.assignRole({ ...owner, employeeId: emp.id, roleId: role!.id });
  const tok = (await orgDo.issueHumanSession({ ...owner, ttlSeconds: 3600 })).token!;
  const room = await store.createRoom(org.id, { name: `${title} Room`, departmentId: null });
  const stub = roomStub(org.id, room.id);
  await stub.join({ ...owner, roomId: room.id, employeeId: emp.id });
  const mk = async (e: Env, p: string, ch: string, bt: string, ws: string) =>
    (await (
      await api(
        e,
        `/orgs/${org.id}/rooms/${room.id}/chat-bridges`,
        { authorization: `Bearer ${tok}` },
        "POST",
        {
          employee_id: emp.id,
          platform: p,
          external_channel_id: ch,
          bot_token: bt,
          webhook_secret: ws,
        },
      )
    ).json()) as { id: string };
  const roomBodies = async () =>
    (await stub.history({ ...owner, roomId: room.id, limit: 10 })).events.map((ev) =>
      String(ev.data.body ?? ""),
    );
  return { org, owner, emp, tok, room, stub, mk, roomBodies };
}

describe("G3: Server-side Chat App Bridges (Telegram, Slack, Discord, Zalo)", () => {
  it("gates chat-bridges routes, fails closed without encryption key, and redacts secrets", async () => {
    const s = await seed("G3 Gate");
    const h = { authorization: `Bearer ${s.tok}` };
    const base = `/orgs/${s.org.id}/rooms/${s.room.id}/chat-bridges`;
    expect((await api(withEnv({ V7_GATEWAY_ENABLED: "0" }), base, h)).status).toBe(404);

    const noKey = stagingEnv({ WEBHOOK_ENCRYPTION_KEY: "" });
    const botTokVal = ["mock", "secret", "tok"].join("-");
    const hookSecVal = ["mock", "hook", "12345678"].join("-");
    const req = {
      employee_id: s.emp.id,
      platform: "telegram",
      external_channel_id: "-10099",
      bot_token: botTokVal,
      webhook_secret: hookSecVal,
    };
    expect((await api(noKey, base, h, "POST", req)).status).toBe(503);

    const okEnv = stagingEnv();
    const cr = await api(okEnv, base, h, "POST", req);
    expect(cr.status).toBe(201);
    const created = (await cr.json()) as {
      id: string;
      webhook_url: string;
      bot_token_hint: string;
    };
    expect(created.bot_token_hint).toBe("...-tok");
    expect(created.webhook_url).toContain(`/v1/bridges/telegram/${created.id}/webhook`);
    const lsText = await (await api(okEnv, base, h)).text();
    expect(lsText).not.toContain(botTokVal);
    expect(lsText).not.toContain(hookSecVal);
  });

  it("verifies Telegram & Discord inbound webhooks, blocks bots, and posts into RoomDO", async () => {
    const s = await seed("G3 Inbound");
    const e = stagingEnv();
    const hdr = (k: string, v: string) => ({ [k]: v });
    const tg = await s.mk(e, "telegram", "777", "tg-tok-9999", "tg-secret-xyz");
    const tgUrl = `/v1/bridges/telegram/${tg.id}/webhook`;
    expect(
      (await api(e, tgUrl, hdr("x-telegram-bot-api-secret-token", "wrong"), "POST", "{}")).status,
    ).toBe(401);
    const tgHdr = hdr("x-telegram-bot-api-secret-token", "tg-secret-xyz");
    expect((await api(e, tgUrl, tgHdr, "POST", "x".repeat(70_000))).status).toBe(413);
    const echo = await api(e, tgUrl, tgHdr, "POST", {
      update_id: 1,
      message: { from: { is_bot: true }, chat: { id: 777 }, text: "loop" },
    });
    expect(await echo.json()).toEqual({ ok: true, ignored: true });
    expect(
      (
        await api(e, tgUrl, tgHdr, "POST", {
          update_id: 2,
          message: {
            from: { is_bot: false, username: "alice" },
            chat: { id: 777 },
            text: "Hello from Telegram",
          },
        })
      ).status,
    ).toBe(200);

    const dc = await s.mk(e, "discord", "dc_ch_1", "dc-tok-9999", "dc-secret-xyz");
    expect(
      (
        await api(
          e,
          `/v1/bridges/discord/${dc.id}/webhook`,
          hdr("x-kumiro-bridge-secret", "dc-secret-xyz"),
          "POST",
          {
            id: "dm1",
            channel_id: "dc_ch_1",
            author: { bot: false, username: "bob" },
            content: "Hello Discord",
          },
        )
      ).status,
    ).toBe(200);

    const bodies = await s.roomBodies();
    expect(bodies.some((b) => b.includes("[telegram/alice]: Hello from Telegram"))).toBe(true);
    expect(bodies.some((b) => b.includes("[discord/bob]: Hello Discord"))).toBe(true);
  });

  it("verifies Slack HMAC challenge/events and Zalo inbound webhooks", async () => {
    const s = await seed("G3 SlackZalo");
    const e = stagingEnv();
    const sl = await s.mk(e, "slack", "C123", "xoxb-1111", "slack-signing-sec");
    const ts = String(Math.floor(Date.now() / 1000));
    const sign = async (b: string) => ({
      "x-slack-request-timestamp": ts,
      "x-slack-signature": `v0=${await hmacSha256Hex("slack-signing-sec", `v0:${ts}:${b}`)}`,
    });
    const slUrl = `/v1/bridges/slack/${sl.id}/webhook`;
    const ch = JSON.stringify({ type: "url_verification", challenge: "chal_99" });
    expect(await (await api(e, slUrl, await sign(ch), "POST", ch)).json()).toEqual({
      challenge: "chal_99",
    });
    const ev = JSON.stringify({
      type: "event_callback",
      event_id: "Ev101",
      event: { type: "app_mention", user: "U42", channel: "C123", text: "Ping Slack" },
    });
    expect((await api(e, slUrl, await sign(ev), "POST", ev)).status).toBe(200);

    const zl = await s.mk(e, "zalo", "zalo_u1", "zl-tok-2222", "zl-sec-987654");
    const zlHdr = { ["x-kumiro-bridge-secret"]: "zl-sec-987654" };
    const zlPl = {
      event_name: "user_send_text",
      sender: { id: "zalo_u1" },
      message: { msg_id: "zm1", text: "Hi Zalo" },
    };
    expect((await api(e, `/v1/bridges/zalo/${zl.id}/webhook`, zlHdr, "POST", zlPl)).status).toBe(
      200,
    );

    const hist = await s.roomBodies();
    expect(hist.some((b) => b.includes("[slack/U42]: Ping Slack"))).toBe(true);
    expect(hist.some((b) => b.includes("[zalo/zalo_u1]: Hi Zalo"))).toBe(true);
  });

  it("delivers outbound Queue jobs, retries transient errors, dead-letters exhaustion, and skips self-echo", async () => {
    const s = await seed("G3 Outbound");
    const q: Array<{ body: unknown; delaySeconds?: number }> = [],
      dlq: unknown[] = [];
    const e = stagingEnv({
      AGENT_DELIVERY: {
        send: async (b: unknown, o?: { delaySeconds?: number }) =>
          void q.push({ body: b, delaySeconds: o?.delaySeconds }),
      },
      DEAD_LETTER: { send: async (b: unknown) => void dlq.push(b) },
    });
    const tg = await s.mk(e, "telegram", "-555", "tg-bot-token-77", "sec-abcdefgh");
    const msg = await s.stub.postMessage({
      ...s.owner,
      roomId: s.room.id,
      body: "Status check",
      idempotencyKey: "g3_outbound_1",
      mentionsJson: JSON.stringify([s.emp.id]),
    });
    let sentUrl = "",
      sentText = "";
    const okFetch = (async (u: unknown, i?: RequestInit) => {
      sentUrl = String(u);
      sentText = JSON.parse(String(i?.body ?? "{}")).text ?? "";
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;

    const job: ChatBridgeQueueJob = {
      kind: "v7_chat_bridge_outbound",
      org_id: s.org.id,
      room_id: s.room.id,
      bridge_id: tg.id,
      employee_id: s.emp.id,
      seq: msg.event!.seq,
      event_id: msg.event!.event_id,
      actor_type: "human",
      actor_id: s.org.createdByUserId,
      body: "Status check",
      attempt: 1,
    };
    expect((await executeChatBridgeJob(e, job, okFetch, 1000)).outcome).toBe("delivered");
    expect(sentUrl).toContain("api.telegram.org/bot");
    expect(sentText).toContain("Status check");
    expect(
      (
        await executeChatBridgeJob(
          e,
          { ...job, actor_type: "employee", actor_id: s.emp.id },
          okFetch,
          1000,
        )
      ).outcome,
    ).toBe("skipped");

    const fail502 = (async () => new Response("bad gw", { status: 502 })) as typeof fetch;
    expect((await executeChatBridgeJob(e, job, fail502, 1000)).outcome).toBe("retried");
    expect(q[0]?.delaySeconds).toBe(5);
    expect((await executeChatBridgeJob(e, { ...job, attempt: 5 }, fail502, 1000)).outcome).toBe(
      "dead_letter",
    );
    expect(dlq).toHaveLength(1);

    let ack = false;
    const msgObj = {
      id: "m1",
      timestamp: new Date(),
      attempts: 1,
      body: { ...job, actor_type: "employee", actor_id: s.emp.id },
      ack: () => void (ack = true),
      retry: () => {},
    };
    await handleQueue(
      {
        queue: "kumiro-staging-agent-delivery",
        messages: [msgObj],
      } as unknown as MessageBatch<unknown>,
      e,
    );
    expect(ack).toBe(true);
  });
});
