import { sha256Hex } from "@ai-company/domain";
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
  const mk = async (
    e: Env,
    p: string,
    ch: string,
    bt: string,
    ws: string,
    extra: Record<string, unknown> = {},
  ) =>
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
          ...extra,
        },
      )
    ).json()) as { id: string; allow_agent_trigger?: boolean };
  const historyEvents = async () =>
    (await stub.history({ ...owner, roomId: room.id, limit: 25 })).events;
  const roomBodies = async () => (await historyEvents()).map((ev) => String(ev.data.body ?? ""));
  return { org, owner, emp, tok, room, stub, mk, historyEvents, roomBodies };
}

describe("G3: Server-side Chat App Bridges Hardening (Telegram, Slack, Discord, Zalo)", () => {
  it("gates chat-bridges CRUD & webhooks when V7_GATEWAY_ENABLED=0, requires encryption in ALL envs, and isolates orgs", async () => {
    const s = await seed("G3 Gate");
    const other = await seed("G3 OtherOrg");
    const h = { authorization: `Bearer ${s.tok}` };
    const hOther = { authorization: `Bearer ${other.tok}` };
    const base = `/orgs/${s.org.id}/rooms/${s.room.id}/chat-bridges`;

    expect((await api(withEnv({ V7_GATEWAY_ENABLED: "0" }), base, h)).status).toBe(404);
    expect(
      (
        await api(
          withEnv({ V7_GATEWAY_ENABLED: "0" }),
          "/v1/bridges/telegram/chb_any/webhook",
          {},
          "POST",
          "{}",
        )
      ).status,
    ).toBe(404);

    const botTokVal = ["mock", "secret", "tok"].join("-");
    const hookSecVal = ["mock", "hook", "12345678"].join("-");
    const req = {
      employee_id: s.emp.id,
      platform: "telegram",
      external_channel_id: "-10099",
      bot_token: botTokVal,
      webhook_secret: hookSecVal,
    };

    // Must reject unencrypted tokens when V7_GATEWAY_ENABLED=1 in BOTH staging AND non-hosted/local env
    expect(
      (await api(stagingEnv({ WEBHOOK_ENCRYPTION_KEY: "" }), base, h, "POST", req)).status,
    ).toBe(503);
    expect(
      (
        await api(
          withEnv({ V7_GATEWAY_ENABLED: "1", ENV: "local", WEBHOOK_ENCRYPTION_KEY: "" }),
          base,
          h,
          "POST",
          req,
        )
      ).status,
    ).toBe(503);

    const okEnv = stagingEnv();
    const cr = await api(okEnv, base, h, "POST", req);
    expect(cr.status).toBe(201);
    const created = (await cr.json()) as {
      id: string;
      webhook_url: string;
      bot_token_hint: string;
      allow_agent_trigger: boolean;
    };
    expect(created.bot_token_hint).toBe("...-tok");
    expect(created.allow_agent_trigger).toBe(false);
    expect(created.webhook_url).toContain(`/v1/bridges/telegram/${created.id}/webhook`);

    // Cross-org isolation: Org B cannot read Org A's org route (401/403) and cannot delete Org A's bridge from Org B's route (404)
    const crossList = await api(okEnv, base, hOther);
    expect([401, 403, 404]).toContain(crossList.status);
    expect(
      (
        await api(
          okEnv,
          `/orgs/${other.org.id}/rooms/${other.room.id}/chat-bridges/${created.id}`,
          hOther,
          "DELETE",
        )
      ).status,
    ).toBe(404);

    const lsText = await (await api(okEnv, base, h)).text();
    expect(lsText).not.toContain(botTokVal);
    expect(lsText).not.toContain(hookSecVal);
  });

  it("posts inbound messages as external_chat actor, ignores Telegram edited_message, requires message_id/id, and gates agent wakes", async () => {
    const s = await seed("G3 Inbound");
    const q: Array<{ body: unknown }> = [];
    const e = stagingEnv({
      AGENT_DELIVERY: { send: async (b: unknown) => void q.push({ body: b }) },
    });
    const hdr = (k: string, v: string) => ({ [k]: v });

    // Create a hosted runner on the agent to prove external_chat does NOT wake it unless allow_agent_trigger=true
    await env.DB.prepare(
      `INSERT INTO hosted_agent_runners (id, org_id, employee_id, provider, model, base_url, api_key_enc, api_key_hint, system_prompt, max_tokens, monthly_budget_cents, status, created_by_user_id, created_at, updated_at) VALUES (?, ?, ?, 'openai', 'gpt-4o-mini', NULL, 'enc:v1:stub', '...key', '', 500, 1000, 'active', ?, ?, ?)`,
    )
      .bind(
        "run_g3",
        s.org.id,
        s.emp.id,
        s.org.createdByUserId,
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z",
      )
      .run();

    const tg = await s.mk(e, "telegram", "777", "tg-tok-9999", "tg-secret-xyz");
    const tgUrl = `/v1/bridges/telegram/${tg.id}/webhook`;
    expect(
      (await api(e, tgUrl, hdr("x-telegram-bot-api-secret-token", "wrong"), "POST", "{}")).status,
    ).toBe(401);
    const tgHdr = hdr("x-telegram-bot-api-secret-token", "tg-secret-xyz");
    expect((await api(e, tgUrl, tgHdr, "POST", "x".repeat(70_000))).status).toBe(413);

    // Telegram edited_message must be ignored
    const edited = await api(e, tgUrl, tgHdr, "POST", {
      update_id: 1,
      edited_message: {
        message_id: 100,
        from: { is_bot: false, username: "alice" },
        chat: { id: 777 },
        text: "Edited spam",
      },
    });
    expect(await edited.json()).toEqual({ ok: true, ignored: true });

    // Telegram without message_id must be ignored (never random key)
    const noId = await api(e, tgUrl, tgHdr, "POST", {
      update_id: 2,
      message: {
        from: { is_bot: false, username: "alice" },
        chat: { id: 777 },
        text: "Missing msg id",
      },
    });
    expect(await noId.json()).toEqual({ ok: true, ignored: true });

    const tgPayload = {
      update_id: 3,
      message: {
        message_id: 201,
        from: { is_bot: false, username: "alice" },
        chat: { id: 777 },
        text: "Hello from Telegram",
      },
    };
    expect((await api(e, tgUrl, tgHdr, "POST", tgPayload)).status).toBe(200);
    // Retried / duplicate Telegram message_id is deduplicated
    expect(await (await api(e, tgUrl, tgHdr, "POST", tgPayload)).json()).toEqual({
      ok: true,
      duplicate: true,
    });

    const dc = await s.mk(e, "discord", "dc_ch_1", "dc-tok-9999", "dc-secret-xyz", {
      allow_agent_trigger: true,
    });
    // Even with allow_agent_trigger=true, unmentioned external_chat must NOT wake all agents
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
            content: `Hello Discord unmentioned @${s.emp.displayName}bot ${s.emp.id}2`,
          },
        )
      ).status,
    ).toBe(200);
    // Mentioned external_chat DOES wake only the mentioned agent
    expect(
      (
        await api(
          e,
          `/v1/bridges/discord/${dc.id}/webhook`,
          hdr("x-kumiro-bridge-secret", "dc-secret-xyz"),
          "POST",
          {
            id: "dm2",
            channel_id: "dc_ch_1",
            author: { bot: false, username: "bob" },
            content: `Hello @${s.emp.displayName} Discord trigger`,
          },
        )
      ).status,
    ).toBe(200);

    const events = await s.historyEvents();
    const tgEv = events.find((ev) => String(ev.data.body ?? "").includes("Hello from Telegram"));
    const dcUnmentionedEv = events.find((ev) =>
      String(ev.data.body ?? "").includes("Hello Discord unmentioned"),
    );
    const dcMentionedEv = events.find((ev) =>
      String(ev.data.body ?? "").includes("Discord trigger"),
    );
    expect(tgEv?.type).toBe("message.created");
    expect(tgEv?.data.actor_type).toBe("external_chat");
    expect(String(tgEv?.data.actor_id)).toBe(`bridge:telegram:${tg.id}`);
    expect(tgEv?.data.bridge_allow_agent_trigger).toBe(false);
    expect(dcMentionedEv?.data.actor_type).toBe("external_chat");
    expect(dcMentionedEv?.data.bridge_allow_agent_trigger).toBe(true);

    // Default bridge AND unmentioned opt-in bridge create 0 delivery wakes; mentioned opt-in DOES wake the mentioned agent
    const tgDeliv = await s.stub.listDeliveries({ ...s.owner, roomId: s.room.id, seq: tgEv!.seq });
    const dcUnmDeliv = await s.stub.listDeliveries({
      ...s.owner,
      roomId: s.room.id,
      seq: dcUnmentionedEv!.seq,
    });
    const dcMenDeliv = await s.stub.listDeliveries({
      ...s.owner,
      roomId: s.room.id,
      seq: dcMentionedEv!.seq,
    });
    expect(tgDeliv.deliveries).toHaveLength(0);
    expect(dcUnmDeliv.deliveries).toHaveLength(0);
    expect(dcMenDeliv.deliveries).toHaveLength(1);
    expect(dcMenDeliv.deliveries[0]!.employeeId).toBe(s.emp.id);
    expect(q).toHaveLength(0);

    // external_chat with allow_agent_trigger=false must NOT reset the agent loop turn cap!
    await s.stub.configureLimits({
      ...s.owner,
      roomId: s.room.id,
      turnCap: 2,
      agentRatePerMin: 20,
    });
    const agentActor = {
      orgId: s.org.id,
      roomId: s.room.id,
      actorType: "employee" as const,
      actorId: s.emp.id,
    };
    expect(
      (await s.stub.postMessage({ ...agentActor, body: "A1", idempotencyKey: "loop_a1_01" }))
        .decision,
    ).toBe("ALLOW");
    expect(
      (await s.stub.postMessage({ ...agentActor, body: "A2", idempotencyKey: "loop_a2_01" }))
        .decision,
    ).toBe("ALLOW");
    expect(
      (await s.stub.postMessage({ ...agentActor, body: "A3", idempotencyKey: "loop_a3_01" }))
        .reason,
    ).toBe("TURN_CAP");

    // Telegram (allow_agent_trigger=false) must NOT clear TURN_CAP
    expect(
      (
        await api(e, tgUrl, tgHdr, "POST", {
          update_id: 4,
          message: {
            message_id: 202,
            from: { is_bot: false, username: "alice" },
            chat: { id: 777 },
            text: "Still disabled trigger",
          },
        })
      ).status,
    ).toBe(200);
    expect(
      (await s.stub.postMessage({ ...agentActor, body: "A4", idempotencyKey: "loop_a4_01" }))
        .reason,
    ).toBe("TURN_CAP");

    // Inbound failure releases dedupe claim so platform retry succeeds once room accepts again
    await s.stub.leave({ ...s.owner, roomId: s.room.id, employeeId: s.emp.id });
    const retryPayload = {
      update_id: 5,
      message: {
        message_id: 203,
        from: { is_bot: false, username: "alice" },
        chat: { id: 777 },
        text: "Retry after room leave/rejoin",
      },
    };
    expect((await api(e, tgUrl, tgHdr, "POST", retryPayload)).status).toBe(400);
    await s.stub.join({ ...s.owner, roomId: s.room.id, employeeId: s.emp.id });
    const retryOk = await api(e, tgUrl, tgHdr, "POST", retryPayload);
    expect(retryOk.status).toBe(200);
    expect(await retryOk.json()).toMatchObject({ ok: true });

    const bodies = (await s.historyEvents()).map((ev) => String(ev.data.body ?? ""));
    expect(bodies.filter((b) => b.includes("Hello from Telegram"))).toHaveLength(1);
    expect(bodies.some((b) => b.includes("Edited spam"))).toBe(false);
    expect(bodies.some((b) => b.includes("Discord trigger"))).toBe(true);
    expect(bodies.some((b) => b.includes("Retry after room leave/rejoin"))).toBe(true);
  });

  it("verifies Slack HMAC & old-timestamp/dedupe and Zalo fresh timestamp + strict signature", async () => {
    const s = await seed("G3 SlackZalo");
    const e = stagingEnv();
    const sl = await s.mk(e, "slack", "C123", "xoxb-1111", "slack-signing-sec");
    const nowSec = Math.floor(Date.now() / 1000);
    const signSlack = async (b: string, t = nowSec) => ({
      "x-slack-request-timestamp": String(t),
      "x-slack-signature": `v0=${await hmacSha256Hex("slack-signing-sec", `v0:${t}:${b}`)}`,
    });
    const slUrl = `/v1/bridges/slack/${sl.id}/webhook`;
    const ch = JSON.stringify({ type: "url_verification", challenge: "chal_99" });
    expect(await (await api(e, slUrl, await signSlack(ch), "POST", ch)).json()).toEqual({
      challenge: "chal_99",
    });

    // Stale Slack timestamp (>300s) rejected 401
    const oldTs = nowSec - 600;
    const evMsg = JSON.stringify({
      type: "event_callback",
      event_id: "Ev_msg_1",
      event: {
        type: "message",
        ts: "1734000000.000100",
        user: "U42",
        channel: "C123",
        text: "Ping Slack",
      },
    });
    expect((await api(e, slUrl, await signSlack(evMsg, oldTs), "POST", evMsg)).status).toBe(401);

    // Valid Slack message + app_mention sharing same `ts` must deduplicate cleanly
    expect((await api(e, slUrl, await signSlack(evMsg), "POST", evMsg)).status).toBe(200);
    const evMention = JSON.stringify({
      type: "event_callback",
      event_id: "Ev_mention_1",
      event: {
        type: "app_mention",
        ts: "1734000000.000100",
        user: "U42",
        channel: "C123",
        text: "Ping Slack",
      },
    });
    const mentionRes = await api(e, slUrl, await signSlack(evMention), "POST", evMention);
    expect(await mentionRes.json()).toEqual({ ok: true, duplicate: true });

    // Zalo: requires fresh timestamp AND strict x-zevent-signature (rejects stale TS & invalid sig)
    const zl = await s.mk(e, "zalo", "zalo_u1", "zl-tok-2222", "zl-sec-987654");
    const zlUrl = `/v1/bridges/zalo/${zl.id}/webhook`;
    const signZalo = async (pl: Record<string, unknown>) => {
      const raw = JSON.stringify(pl);
      const mac = await sha256Hex(
        `${String(pl.app_id ?? "")}${raw}${String(pl.timestamp ?? "")}zl-sec-987654`,
      );
      return {
        raw,
        headers: { "x-zevent-signature": `mac=${mac}`, "content-type": "application/json" },
      };
    };

    const staleZalo = await signZalo({
      app_id: "z_app",
      timestamp: (nowSec - 600) * 1000,
      event_name: "user_send_text",
      sender: { id: "zalo_u1" },
      message: { msg_id: "zm_old", text: "Stale Zalo" },
    });
    expect((await api(e, zlUrl, staleZalo.headers, "POST", staleZalo.raw)).status).toBe(401);

    const freshZalo = await signZalo({
      app_id: "z_app",
      timestamp: Date.now(),
      event_name: "user_send_text",
      sender: { id: "zalo_u1" },
      message: { msg_id: "zm1", text: "Hi Zalo" },
    });
    expect(
      (
        await api(
          e,
          zlUrl,
          { "x-zevent-signature": "mac=deadbeef", "content-type": "application/json" },
          "POST",
          freshZalo.raw,
        )
      ).status,
    ).toBe(401);
    expect((await api(e, zlUrl, freshZalo.headers, "POST", freshZalo.raw)).status).toBe(200);

    // Missing msg_id is ignored (never synthesizes random key)
    const missingMsgIdZalo = await signZalo({
      app_id: "z_app",
      timestamp: Date.now(),
      event_name: "user_send_text",
      sender: { id: "zalo_u1" },
      message: { text: "No msg_id" },
    });
    expect(
      await (await api(e, zlUrl, missingMsgIdZalo.headers, "POST", missingMsgIdZalo.raw)).json(),
    ).toEqual({ ok: true, ignored: true });

    const hist = await s.roomBodies();
    expect(hist.filter((b) => b.includes("[slack/U42]: Ping Slack"))).toHaveLength(1);
    expect(hist.some((b) => b.includes("[zalo/zalo_u1]: Hi Zalo"))).toBe(true);
    expect(hist.some((b) => b.includes("No msg_id"))).toBe(false);
  });

  it("delivers outbound Queue jobs, retries transient errors, strips message body in dead letters, and skips self-echo", async () => {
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
    const secretRoomMsg = "CONFIDENTIAL_CUSTOMER_MSG_XYZ";
    const msg = await s.stub.postMessage({
      ...s.owner,
      roomId: s.room.id,
      body: secretRoomMsg,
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
      body: secretRoomMsg,
      attempt: 1,
    };
    expect((await executeChatBridgeJob(e, job, okFetch, 1000)).outcome).toBe("delivered");
    expect(sentUrl).toContain("api.telegram.org/bot");
    expect(sentText).toContain(secretRoomMsg);

    // Outbound message > 1800 chars carries explicit [truncated] notice
    const longJob = { ...job, seq: job.seq + 1, body: "L".repeat(1900) };
    expect((await executeChatBridgeJob(e, longJob, okFetch, 1000)).outcome).toBe("delivered");
    expect(sentText).toContain("… [truncated]");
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
    expect(
      (
        await executeChatBridgeJob(
          e,
          { ...job, actor_type: "external_chat", actor_id: `bridge:telegram:${tg.id}` },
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

    // Dead-letter row uses dedicated job_kind 'chat_bridge' and must NOT store room message body
    const dlRows = await env.DB.prepare(
      `SELECT id, job_kind, payload_json FROM push_delivery_dead_letters WHERE org_id = ?`,
    )
      .bind(s.org.id)
      .all<{ id: string; job_kind: string; payload_json: string }>();
    expect(dlRows.results?.length).toBeGreaterThanOrEqual(1);
    expect(dlRows.results![0]!.job_kind).toBe("chat_bridge");
    const dlPayloadText = dlRows.results![0]!.payload_json;
    expect(dlPayloadText).not.toContain(secretRoomMsg);
    expect(JSON.parse(dlPayloadText)).toMatchObject({ body_redacted: true });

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
