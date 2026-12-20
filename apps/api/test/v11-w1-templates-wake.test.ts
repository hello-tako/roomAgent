import {
  BOT_TEMPLATES,
  buildQuickConnectBundle,
  getBotTemplate,
  sha256Hex,
} from "@ai-company/domain";
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished } from "vitest";
import { matchPlaybookStepEmployee, tokenizeMatchWords } from "../src/bots-playbooks-route";
import { executeHostedRunnerJob } from "../src/hosted-runner";
import worker from "../src/index";
import type { HostedRunnerQueueJob } from "../src/push-queue";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

function withEnv(overrides: Record<string, unknown> = {}): Env {
  const baseOverrides: Record<string, unknown> = {
    ENV: "test",
    V7_GATEWAY_ENABLED: "1",
    ...overrides,
  };
  const descriptors: PropertyDescriptorMap = {};
  for (const [key, value] of Object.entries(baseOverrides)) {
    descriptors[key] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

async function apiFetch(
  e: Env,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    json?: unknown;
  } = {},
): Promise<Response> {
  const { method = "GET", headers = {}, json } = options;
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://api.kumiro.test${path}`, {
      method,
      headers: {
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    }),
    e,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

async function seedCookieSession(orgId: string, userId: string, seed: string) {
  const rawSession = `sess_${(await sha256Hex(`session:${seed}:${orgId}`)).slice(0, 48)}`;
  const rawCsrf = `csrf_${(await sha256Hex(`csrf:${seed}:${orgId}`)).slice(0, 48)}`;
  await env.DB.prepare(
    `INSERT INTO human_cookie_sessions
       (session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, NULL)`,
  )
    .bind(
      await sha256Hex(rawSession),
      orgId,
      userId,
      await sha256Hex(rawCsrf),
      new Date().toISOString(),
    )
    .run();
  onTestFinished(async () => {
    await env.DB.prepare(`DELETE FROM human_cookie_sessions WHERE org_id = ?`).bind(orgId).run();
  });
  return {
    cookieHeader: `__Host-kumiro_session=${rawSession}; __Host-kumiro_csrf=${rawCsrf}`,
    csrfToken: rawCsrf,
  };
}

async function joinEmployee(
  store: Awaited<ReturnType<typeof createStudio>>["store"],
  orgId: string,
  ownerId: string,
  roomId: string,
  displayName: string,
  roleCode: "employee" | "qa" = "employee",
) {
  const orgDo = organizationStub(orgId);
  const owner = { orgId, actorType: "human" as const, actorId: ownerId };
  const emp = await hire(store, orgId, displayName);
  const role = await store.getRoleByCode(orgId, roleCode);
  if (!role) throw new Error(`Missing role ${roleCode}`);
  await orgDo.adoptEmployee({ ...owner, employeeId: emp.id });
  await orgDo.assignRole({ ...owner, employeeId: emp.id, roleId: role.id });
  await roomStub(orgId, roomId).join({ ...owner, roomId, employeeId: emp.id });
  return emp;
}

describe("V11 W1-C: Bot templates, quick-connect URLs/cookies, playbook assignment & @all/@here wake routing", () => {
  it("builds corrected REST and webhook quick-connect URLs and exposes 14 ordered templates", async () => {
    const orgId = `org_${"1".repeat(32)}`;
    const employeeId = `emp_${"2".repeat(32)}`;
    const sampleToken = `kmr_bot_${"3".repeat(64)}`;
    const expectedPushTarget = `https://api.kumiro.test/orgs/${orgId}/agents/${employeeId}/push-targets`;

    const restBundle = buildQuickConnectBundle({
      apiBase: "https://api.kumiro.test/",
      orgId,
      roomId: null,
      employeeId,
      displayName: "Hark",
      protocol: "rest",
      token: sampleToken,
    });
    expect(restBundle.endpoint).toBe("https://api.kumiro.test/v1/rooms");
    expect(restBundle.push_target_endpoint).toBe(expectedPushTarget);
    expect(restBundle.webhook_endpoint).toBe(expectedPushTarget);

    const webhookBundle = buildQuickConnectBundle({
      apiBase: "https://api.kumiro.test",
      orgId,
      roomId: null,
      employeeId,
      displayName: "Grokbot",
      protocol: "webhook",
      token: sampleToken,
    });
    expect(webhookBundle.endpoint).toBe("https://api.kumiro.test/v1/rooms");
    expect(webhookBundle.agent_api_endpoint).toBe("https://api.kumiro.test/v1/rooms");
    expect(webhookBundle.mcp_url).toBe("https://api.kumiro.test/mcp");
    expect(webhookBundle.rest_base_url).toBe("https://api.kumiro.test/v1");
    expect(webhookBundle.auth_header).toBe(`Bearer ${sampleToken}`);
    expect(webhookBundle.auth_header_usage).toContain("MCP");
    expect(webhookBundle.auth_header_usage).toContain("human manager session");
    expect(webhookBundle.push_target_endpoint).toBe(expectedPushTarget);
    expect(webhookBundle.webhook_endpoint).toBe(expectedPushTarget);
    expect(webhookBundle.push_targets_management).toEqual({
      endpoint: expectedPushTarget,
      auth_required: "human_manager_session",
      note: expect.stringContaining("/push-targets"),
    });
    expect(webhookBundle.push_targets_note).toContain("workspace manager session");

    expect(BOT_TEMPLATES).toHaveLength(14);
    const ids = BOT_TEMPLATES.map((t) => t.id);
    const expectedPersonalOrder = [
      "muse",
      "cue",
      "hark",
      "grokbot",
      "openai-dots",
      "claude-duet",
      "openclaw",
      "hermes",
      "poke",
    ];
    for (let i = 0; i < expectedPersonalOrder.length; i += 1) {
      const id = expectedPersonalOrder[i]!;
      expect(getBotTemplate(id)?.id).toBe(id);
      if (i > 0) {
        expect(ids.indexOf(id)).toBeGreaterThan(ids.indexOf(expectedPersonalOrder[i - 1]!));
      }
    }

    const listRes = await apiFetch(withEnv(), "/v1/bot-templates");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { templates: Array<{ id: string }> };
    expect(listBody.templates).toHaveLength(14);
    expect(listBody.templates.map((t) => t.id)).toEqual(ids);
  });

  it("accepts __Host-kumiro_session cookie + double-submit CSRF on quick-connect and returns fixed URLs", async () => {
    const { store, org } = await createStudio("V11 Cookie QuickConnect");
    const room = await store.createRoom(org.id, { name: "onboarding", departmentId: null });
    const { cookieHeader, csrfToken } = await seedCookieSession(org.id, org.createdByUserId, "qc");
    const e = withEnv({ W1_SECURITY_HARDENING_ENABLED: "1" });
    const path = `/v1/orgs/${org.id}/bots/quick-connect`;

    // Flag off rejects cookie session
    const flagOff = await apiFetch(withEnv({ W1_SECURITY_HARDENING_ENABLED: "0" }), path, {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
      json: { template_id: "hark", protocol: "rest", room_id: room.id },
    });
    expect(flagOff.status).toBe(401);

    // Missing CSRF rejected with 403 CSRF_INVALID
    const missingCsrf = await apiFetch(e, path, {
      method: "POST",
      headers: { cookie: cookieHeader },
      json: { template_id: "hark", protocol: "rest", room_id: room.id },
    });
    expect(missingCsrf.status).toBe(403);
    expect(await missingCsrf.json()).toMatchObject({ error: { code: "CSRF_INVALID" } });

    // Mismatched CSRF rejected with 403 CSRF_INVALID
    const badCsrf = await apiFetch(e, path, {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": `csrf_${"f".repeat(48)}` },
      json: { template_id: "hark", protocol: "rest", room_id: room.id },
    });
    expect(badCsrf.status).toBe(403);
    expect(await badCsrf.json()).toMatchObject({ error: { code: "CSRF_INVALID" } });

    // Invalid Authorization header must not fall back to a valid cookie session
    const badBearer = await apiFetch(e, path, {
      method: "POST",
      headers: {
        authorization: `Bearer kmr_bot_${"a".repeat(64)}`,
        cookie: cookieHeader,
        "x-csrf-token": csrfToken,
      },
      json: { template_id: "hark", protocol: "rest", room_id: room.id },
    });
    expect(badBearer.status).toBe(401);

    // Valid cookie + CSRF for REST returns /v1/rooms
    const restRes = await apiFetch(e, path, {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
      json: { template_id: "hark", display_name: "Hark", protocol: "rest", room_id: room.id },
    });
    expect(restRes.status).toBe(201);
    const restJson = (await restRes.json()) as {
      template_id: string;
      employee: { id: string };
      connection: { endpoint: string; push_target_endpoint: string };
    };
    expect(restJson.template_id).toBe("hark");
    expect(restJson.connection.endpoint).toBe("https://api.kumiro.test/v1/rooms");
    expect(restJson.connection.push_target_endpoint).toBe(
      `https://api.kumiro.test/orgs/${org.id}/agents/${restJson.employee.id}/push-targets`,
    );

    // Valid cookie + CSRF for webhook separates agent API endpoint from manager-only push-targets
    const webhookRes = await apiFetch(e, path, {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
      json: { template_id: "grokbot", protocol: "webhook", room_id: room.id },
    });
    expect(webhookRes.status).toBe(201);
    const webhookJson = (await webhookRes.json()) as {
      employee: { id: string };
      connection: {
        endpoint: string;
        agent_api_endpoint: string;
        mcp_url: string;
        rest_base_url: string;
        push_target_endpoint: string;
        webhook_endpoint: string;
        push_targets_management: { endpoint: string; auth_required: string; note: string };
      };
    };
    const expectedPush = `https://api.kumiro.test/orgs/${org.id}/agents/${webhookJson.employee.id}/push-targets`;
    expect(webhookJson.connection.endpoint).toBe("https://api.kumiro.test/v1/rooms");
    expect(webhookJson.connection.agent_api_endpoint).toBe("https://api.kumiro.test/v1/rooms");
    expect(webhookJson.connection.mcp_url).toBe("https://api.kumiro.test/mcp");
    expect(webhookJson.connection.rest_base_url).toBe("https://api.kumiro.test/v1");
    expect(webhookJson.connection.push_target_endpoint).toBe(expectedPush);
    expect(webhookJson.connection.webhook_endpoint).toBe(expectedPush);
    expect(webhookJson.connection.push_targets_management.endpoint).toBe(expectedPush);
    expect(webhookJson.connection.push_targets_management.auth_required).toBe(
      "human_manager_session",
    );
  });

  it("auto-assigns matching active in-room employees and @mentions them in playbook announcements, leaving null when none match or PAT lacks task.assign", async () => {
    const { store, org } = await createStudio("V11 Playbook Assign");
    const matchedRoom = await store.createRoom(org.id, { name: "research", departmentId: null });
    const unmatchedRoom = await store.createRoom(org.id, { name: "empty-ish", departmentId: null });

    const grok = await joinEmployee(
      store,
      org.id,
      org.createdByUserId,
      matchedRoom.id,
      "Grokbot",
      "qa",
    );
    const muse = await joinEmployee(
      store,
      org.id,
      org.createdByUserId,
      matchedRoom.id,
      "Muse Writer",
    );
    await joinEmployee(store, org.id, org.createdByUserId, unmatchedRoom.id, "Unrelated Helper");
    await joinEmployee(store, org.id, org.createdByUserId, unmatchedRoom.id, "Rescue");
    const leftCue = await joinEmployee(store, org.id, org.createdByUserId, unmatchedRoom.id, "Cue");
    await roomStub(org.id, unmatchedRoom.id).leave({
      orgId: org.id,
      roomId: unmatchedRoom.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: leftCue.id,
    });

    const { cookieHeader, csrfToken } = await seedCookieSession(org.id, org.createdByUserId, "pb");
    const e = withEnv({ W1_SECURITY_HARDENING_ENABLED: "1" });
    const matchedPath = `/v1/orgs/${org.id}/rooms/${matchedRoom.id}/playbooks/research-brief-pipeline/run`;

    // Missing CSRF on cookie playbook run fails closed
    const badRes = await apiFetch(e, matchedPath, {
      method: "POST",
      headers: { cookie: cookieHeader },
      json: { context: "Compare MCP transports" },
    });
    expect(badRes.status).toBe(403);
    expect(await badRes.json()).toMatchObject({ error: { code: "CSRF_INVALID" } });

    // Valid cookie + CSRF assigns matching employees and preserves BLOCKED state on dependent step
    const runRes = await apiFetch(e, matchedPath, {
      method: "POST",
      headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
      json: { context: "Compare MCP transports" },
    });
    expect(runRes.status).toBe(201);
    const runJson = (await runRes.json()) as {
      tasks: Array<{ key: string; task_id: string; state: string; assignee_id: string | null }>;
      announcement_seq: number | null;
    };
    expect(runJson.tasks).toEqual([
      expect.objectContaining({ key: "research", state: "QUEUED", assignee_id: grok.id }),
      expect.objectContaining({ key: "brief", state: "BLOCKED", assignee_id: muse.id }),
    ]);

    for (const task of runJson.tasks) {
      const row = await env.DB.prepare(`SELECT assignee_id FROM tasks WHERE org_id = ? AND id = ?`)
        .bind(org.id, task.task_id)
        .first<{ assignee_id: string | null }>();
      expect(row?.assignee_id).toBe(task.assignee_id);
    }

    const hist = await roomStub(org.id, matchedRoom.id).history({
      orgId: org.id,
      roomId: matchedRoom.id,
      actorType: "human",
      actorId: org.createdByUserId,
    });
    const announcement = hist.events.find((ev) => ev.seq === runJson.announcement_seq);
    expect(typeof announcement?.data.body).toBe("string");
    expect(String(announcement?.data.body)).toContain("@Grokbot");
    expect(String(announcement?.data.body)).toContain("@Muse Writer");
    const parsedMentions = JSON.parse(String(announcement?.data.mentions_json)) as string[];
    expect(parsedMentions.sort()).toEqual([grok.id, muse.id].sort());

    // Gateway PAT without task.assign scope creates tasks unassigned (no scope escalation)
    const rawPat = `kmr_at_${(await sha256Hex(`pb-no-assign:${org.id}`)).slice(0, 64)}`;
    await env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, name, created_at, created_by_user_id)
       VALUES (?, ?, 'human', ?, 'oauth_access', ?, ?, '["task.create","room.message.send"]', 'pb-limited', ?, ?)`,
    )
      .bind(
        `tok_${(await sha256Hex(`tok-pb:${org.id}`)).slice(0, 32)}`,
        org.id,
        org.createdByUserId,
        rawPat.slice(0, 12),
        await sha256Hex(rawPat),
        new Date().toISOString(),
        org.createdByUserId,
      )
      .run();
    const limitedRes = await apiFetch(e, matchedPath, {
      method: "POST",
      headers: { authorization: `Bearer ${rawPat}` },
      json: {},
    });
    expect(limitedRes.status).toBe(201);
    const limitedJson = (await limitedRes.json()) as {
      tasks: Array<{ assignee_id: string | null }>;
    };
    expect(limitedJson.tasks.every((t) => t.assignee_id === null)).toBe(true);

    // Room with no matching active employee keeps assignee_id null and emits no @mention
    const unmatchedRes = await apiFetch(
      e,
      `/v1/orgs/${org.id}/rooms/${unmatchedRoom.id}/playbooks/meeting-to-action-items/run`,
      {
        method: "POST",
        headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
        json: {},
      },
    );
    expect(unmatchedRes.status).toBe(201);
    const unmatchedJson = (await unmatchedRes.json()) as {
      tasks: Array<{ task_id: string; assignee_id: string | null; state: string }>;
      announcement_seq: number | null;
    };
    expect(unmatchedJson.tasks).toEqual([
      expect.objectContaining({ assignee_id: null, state: "CREATED" }),
    ]);
    const unmatchedRow = await env.DB.prepare(
      `SELECT assignee_id FROM tasks WHERE org_id = ? AND id = ?`,
    )
      .bind(org.id, unmatchedJson.tasks[0]!.task_id)
      .first<{ assignee_id: string | null }>();
    expect(unmatchedRow?.assignee_id).toBeNull();
    const unmatchedHist = await roomStub(org.id, unmatchedRoom.id).history({
      orgId: org.id,
      roomId: unmatchedRoom.id,
      actorType: "human",
      actorId: org.createdByUserId,
    });
    const unmatchedAnn = unmatchedHist.events.find(
      (ev) => ev.seq === unmatchedJson.announcement_seq,
    );
    expect(String(unmatchedAnn?.data.body)).not.toContain("@");
    expect(unmatchedAnn?.data.mentions_json).toBeUndefined();
  });

  it("wakes online/idle agents on @here, wakes all non-muted active agents on @all when V11_KNOCK_PAIR_ENABLED=1, and blocks employee broadcast loops", async () => {
    const { store, org } = await createStudio("V11 Wake Routing");
    const room = await store.createRoom(org.id, { name: "dispatch", departmentId: null });
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const base = { orgId: org.id, roomId: room.id };
    const stub = roomStub(org.id, room.id);

    const online = await joinEmployee(store, org.id, org.createdByUserId, room.id, "OnlineBot");
    const idle = await joinEmployee(store, org.id, org.createdByUserId, room.id, "IdleBot");
    const offline = await joinEmployee(store, org.id, org.createdByUserId, room.id, "OfflineBot");
    const muted = await joinEmployee(store, org.id, org.createdByUserId, room.id, "MutedOnlineBot");

    await stub.heartbeat({ ...base, actorType: "employee", actorId: online.id, state: "online" });
    await stub.heartbeat({ ...base, actorType: "employee", actorId: idle.id, state: "idle" });
    await stub.heartbeat({ ...base, actorType: "employee", actorId: muted.id, state: "online" });
    await stub.applyControl({ ...owner, ...base, action: "mute_agent", employeeId: muted.id });

    await env.DB.prepare(
      `INSERT INTO agent_push_targets
         (id, org_id, employee_id, kind, url, signing_secret, status, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'webhook', 'https://placeholder-agent.test/hook', 'placeholder-secret', 'active', ?, datetime('now'), datetime('now'))`,
    )
      .bind(crypto.randomUUID(), org.id, offline.id, org.createdByUserId)
      .run();

    const jobs: string[] = [];
    const streams: string[] = [];
    const setFlag = async (v11KnockPair: "0" | "1") => {
      await runInDurableObject(stub, (instance) => {
        const record = instance as unknown as { env: Env };
        const baseEnv = Object.getPrototypeOf(record.env)?.DB
          ? (Object.getPrototypeOf(record.env) as Env)
          : record.env;
        Object.defineProperty(instance, "env", {
          configurable: true,
          value: Object.create(baseEnv, {
            V7_GATEWAY_ENABLED: { value: "1", enumerable: true },
            V11_KNOCK_PAIR_ENABLED: { value: v11KnockPair, enumerable: true },
            AGENT_DELIVERY: {
              value: {
                send: async (job: { kind: string; employee_id: string }) => {
                  jobs.push(`${job.kind}:${job.employee_id}`);
                },
              },
            },
            AGENT: {
              value: {
                getByName: (name: string) => ({
                  snapshot: (input: { orgId: string; employeeId: string }) =>
                    baseEnv.AGENT.getByName(name).snapshot(input),
                  pushStreamEvent: async (frame: { type: string; employeeId: string }) => {
                    if (frame.type === "room.message") streams.push(frame.employeeId);
                  },
                }),
              },
            },
          }),
        });
      });
    };
    const recipients = async (seq: number) =>
      (await stub.listDeliveries({ ...owner, ...base, seq })).deliveries
        .map((d) => d.employeeId)
        .sort();
    const clearObserved = () => {
      jobs.length = 0;
      streams.length = 0;
    };

    // 1. Flag OFF: @here wakes online + idle (not offline/muted); @all stays empty for B1 compatibility
    await setFlag("0");
    clearObserved();
    const hereOff = await stub.postMessage({
      ...owner,
      ...base,
      body: "@here standup check",
      idempotencyKey: "v11-here-off",
    });
    expect(hereOff.decision).toBe("ALLOW");
    expect(hereOff.event?.data.mentions_json).toBe(JSON.stringify(["@here"]));
    expect(await recipients(hereOff.event!.seq)).toEqual([online.id, idle.id].sort());
    expect(streams.sort()).toEqual([online.id, idle.id].sort());
    expect(jobs).toEqual([]);

    clearObserved();
    const allOff = await stub.postMessage({
      ...owner,
      ...base,
      body: "@all check",
      idempotencyKey: "v11-all-off",
    });
    expect(allOff.decision).toBe("ALLOW");
    expect(allOff.event?.data.mentions_json).toBe(JSON.stringify(["@all"]));
    expect(await recipients(allOff.event!.seq)).toEqual([]);
    expect(streams).toEqual([]);
    expect(jobs).toEqual([]);

    // 2. Flag ON: @all wakes all non-muted active agents (including offline), @here still skips offline
    await setFlag("1");
    clearObserved();
    const allOn = await stub.postMessage({
      ...owner,
      ...base,
      body: "@all urgent review",
      idempotencyKey: "v11-all-on",
    });
    expect(allOn.decision).toBe("ALLOW");
    expect(allOn.event?.data.mentions_json).toBe(JSON.stringify(["@all"]));
    const allEligible = [online.id, idle.id, offline.id].sort();
    expect(await recipients(allOn.event!.seq)).toEqual(allEligible);
    expect(streams.sort()).toEqual(allEligible);
    expect(jobs).toEqual([`v7_push_delivery:${offline.id}`]);

    clearObserved();
    const herePlusDirect = await stub.postMessage({
      ...owner,
      ...base,
      body: "@here and @OfflineBot please check",
      idempotencyKey: "v11-here-plus-direct",
    });
    expect(herePlusDirect.decision).toBe("ALLOW");
    expect(await recipients(herePlusDirect.event!.seq)).toEqual(allEligible);

    // 3. Employee @all / @here must never broadcast to peers (prevents agent-to-agent loop)
    clearObserved();
    const empBroadcast = await stub.postMessage({
      ...base,
      actorType: "employee",
      actorId: online.id,
      body: "@all @here echoing everyone",
      idempotencyKey: "v11-emp-broadcast",
    });
    expect(empBroadcast.decision).toBe("ALLOW");
    expect(empBroadcast.event?.data.mentions_json).toBe(JSON.stringify(["@all", "@here"]));
    expect(await recipients(empBroadcast.event!.seq)).toEqual([]);
    expect(streams).toEqual([]);
    expect(jobs).toEqual([]);

    // 4. External bridge respects allowAgentTrigger for @all / @here
    clearObserved();
    const bridgeDenied = await stub.postExternalBridgeMessage({
      ...base,
      bridgeId: "br_v11",
      platform: "slack",
      externalSender: "human-ext",
      employeeId: online.id,
      allowAgentTrigger: false,
      body: "[slack/human-ext]: @all ping",
      idempotencyKey: "v11-bridge-off",
    });
    expect(bridgeDenied.decision).toBe("ALLOW");
    expect(await recipients(bridgeDenied.event!.seq)).toEqual([]);

    clearObserved();
    const bridgeHere = await stub.postExternalBridgeMessage({
      ...base,
      bridgeId: "br_v11",
      platform: "slack",
      externalSender: "human-ext",
      employeeId: online.id,
      allowAgentTrigger: true,
      body: "[slack/human-ext]: @here ping",
      idempotencyKey: "v11-bridge-here",
    });
    expect(bridgeHere.decision).toBe("ALLOW");
    expect(await recipients(bridgeHere.event!.seq)).toEqual([online.id, idle.id].sort());

    clearObserved();
    const bridgeAll = await stub.postExternalBridgeMessage({
      ...base,
      bridgeId: "br_v11",
      platform: "slack",
      externalSender: "human-ext",
      employeeId: online.id,
      allowAgentTrigger: true,
      body: "[slack/human-ext]: @all ping",
      idempotencyKey: "v11-bridge-all",
    });
    expect(bridgeAll.decision).toBe("ALLOW");
    expect(await recipients(bridgeAll.event!.seq)).toEqual(allEligible);
  });

  it("enforces playbook 403 on suspended agent/attenuated scope, strips @mention injection, and preserves duplicate-name IDs", async () => {
    const { store, org } = await createStudio("V11 Playbook Hardening");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const { cookieHeader, csrfToken } = await seedCookieSession(
      org.id,
      org.createdByUserId,
      "pb-hardening",
    );
    const e = withEnv({
      W1_SECURITY_HARDENING_ENABLED: "1",
      V11_KNOCK_PAIR_ENABLED: "1",
    });

    // 1. @mention injection inside display names cannot trigger @all / @here broadcast
    const injRoom = await store.createRoom(org.id, { name: "pb-inj", departmentId: null });
    const injGrok = await joinEmployee(
      store,
      org.id,
      org.createdByUserId,
      injRoom.id,
      "Grokbot @all",
      "qa",
    );
    const injMuse = await joinEmployee(
      store,
      org.id,
      org.createdByUserId,
      injRoom.id,
      "@here Muse",
    );
    const bystander = await joinEmployee(
      store,
      org.id,
      org.createdByUserId,
      injRoom.id,
      "BystanderBot",
    );
    const injRes = await apiFetch(
      e,
      `/v1/orgs/${org.id}/rooms/${injRoom.id}/playbooks/research-brief-pipeline/run`,
      {
        method: "POST",
        headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
        json: {},
      },
    );
    expect(injRes.status).toBe(201);
    const injJson = (await injRes.json()) as { announcement_seq: number | null };
    const injStub = roomStub(org.id, injRoom.id);
    const injHist = await injStub.history({ ...owner, roomId: injRoom.id });
    const injAnn = injHist.events.find((ev) => ev.seq === injJson.announcement_seq);
    const injBody = String(injAnn?.data.body ?? "");
    expect(injBody).not.toContain("@");
    expect(injBody).not.toContain("@all");
    expect(injBody).not.toContain("@here");
    const injMentions = JSON.parse(String(injAnn?.data.mentions_json ?? "[]")) as string[];
    expect(injMentions.sort()).toEqual([injGrok.id, injMuse.id].sort());
    const injDeliveries = (
      await injStub.listDeliveries({ ...owner, roomId: injRoom.id, seq: injJson.announcement_seq! })
    ).deliveries.map((d) => d.employeeId);
    expect(injDeliveries).not.toContain(bystander.id);
    expect(injDeliveries.sort()).toEqual([injGrok.id, injMuse.id].sort());

    // 2. Duplicate display names still preserve matched employee ID explicitly in mentions_json
    const dupRoom = await store.createRoom(org.id, { name: "pb-dup", departmentId: null });
    const cueA = await joinEmployee(store, org.id, org.createdByUserId, dupRoom.id, "Cue");
    const cueB = await joinEmployee(store, org.id, org.createdByUserId, dupRoom.id, "Cue");
    const dupRes = await apiFetch(
      e,
      `/v1/orgs/${org.id}/rooms/${dupRoom.id}/playbooks/meeting-to-action-items/run`,
      {
        method: "POST",
        headers: { cookie: cookieHeader, "x-csrf-token": csrfToken },
        json: {},
      },
    );
    expect(dupRes.status).toBe(201);
    const dupJson = (await dupRes.json()) as {
      tasks: Array<{ assignee_id: string | null }>;
      announcement_seq: number | null;
    };
    const assignedCue = dupJson.tasks[0]?.assignee_id;
    expect([cueA.id, cueB.id]).toContain(assignedCue);
    const dupHist = await roomStub(org.id, dupRoom.id).history({ ...owner, roomId: dupRoom.id });
    const dupAnn = dupHist.events.find((ev) => ev.seq === dupJson.announcement_seq);
    expect(JSON.parse(String(dupAnn?.data.mentions_json ?? "[]"))).toEqual([assignedCue]);

    // 3. Suspended agent PAT returns 403 SUSPENDED_AGENT_DENY (not 401)
    const suspEmp = await joinEmployee(
      store,
      org.id,
      org.createdByUserId,
      dupRoom.id,
      "SuspendedRunner",
    );
    const suspPat = `kmr_at_${(await sha256Hex(`pb-susp:${org.id}:${suspEmp.id}`)).slice(0, 64)}`;
    await env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
          scopes_json, name, created_at, created_by_user_id)
       VALUES (?, ?, 'employee', ?, 'oauth_access', ?, ?, '["task.create","room.message.send"]', 'pb-susp', ?, ?)`,
    )
      .bind(
        `tok_${(await sha256Hex(`tok-susp:${org.id}`)).slice(0, 32)}`,
        org.id,
        suspEmp.id,
        suspPat.slice(0, 12),
        await sha256Hex(suspPat),
        new Date().toISOString(),
        org.createdByUserId,
      )
      .run();
    await env.DB.prepare(`UPDATE employees SET status = 'suspended' WHERE org_id = ? AND id = ?`)
      .bind(org.id, suspEmp.id)
      .run();
    const suspRes = await apiFetch(
      e,
      `/v1/orgs/${org.id}/rooms/${dupRoom.id}/playbooks/meeting-to-action-items/run`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${suspPat}` },
        json: {},
      },
    );
    expect(suspRes.status).toBe(403);
    expect(await suspRes.json()).toMatchObject({ error: { code: "SUSPENDED_AGENT_DENY" } });

    // 4. DPoP-bound ephemeral task token with mismatched request is validated (401/403, not bypassed)
    const dpopToken = `kmr_dpop_${(await sha256Hex(`pb-dpop:${org.id}`)).slice(0, 48)}`;
    const dpopRes = await apiFetch(
      e,
      `/v1/orgs/${org.id}/rooms/${dupRoom.id}/playbooks/meeting-to-action-items/run`,
      {
        method: "POST",
        headers: { authorization: `DPoP ${dpopToken}` },
        json: {},
      },
    );
    expect([401, 403]).toContain(dpopRes.status);
  });

  it("allows hosted runner execution on authorized @here and flagged @all broadcasts, and rejects employee or unflagged broadcasts", async () => {
    const { store, org } = await createStudio("V11 Hosted Broadcast");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    const { cookieHeader, csrfToken } = await seedCookieSession(
      org.id,
      org.createdByUserId,
      "hr-bcast",
    );
    const encKey = `placeholder-enc-${(await sha256Hex(`hr-enc:${org.id}`)).slice(0, 32)}`;
    const makeRunnerEnv = (knockPair: "0" | "1") =>
      withEnv({
        V7_GATEWAY_ENABLED: "1",
        W1_SECURITY_HARDENING_ENABLED: "1",
        V11_KNOCK_PAIR_ENABLED: knockPair,
        ENV: "staging-kumiro",
        WEB_ORIGIN: "https://console.example.test",
        WEBHOOK_ENCRYPTION_KEY: encKey,
        BILLING_ENABLED: "0",
        AGENT_DELIVERY: { send: async () => {} },
        DEAD_LETTER: { send: async () => {} },
      });
    const envOff = makeRunnerEnv("0");
    const envOn = makeRunnerEnv("1");

    const roomHuman = await store.createRoom(org.id, { name: "hr-human", departmentId: null });
    const roomBridge = await store.createRoom(org.id, { name: "hr-bridge", departmentId: null });
    const runner = await joinEmployee(
      store,
      org.id,
      org.createdByUserId,
      roomHuman.id,
      "RunnerBot",
    );
    await roomStub(org.id, roomBridge.id).join({
      ...owner,
      roomId: roomBridge.id,
      employeeId: runner.id,
    });
    const peer = await joinEmployee(store, org.id, org.createdByUserId, roomHuman.id, "PeerBot");
    await roomStub(org.id, roomBridge.id).join({
      ...owner,
      roomId: roomBridge.id,
      employeeId: peer.id,
    });

    const putRes = await apiFetch(envOn, `/orgs/${org.id}/agents/${runner.id}/runner`, {
      method: "PUT",
      headers: {
        cookie: cookieHeader,
        "x-csrf-token": csrfToken,
        origin: "https://console.example.test",
      },
      json: {
        provider: "anthropic",
        model: "claude-3-5-haiku",
        api_key: `placeholder-runner-key-${(await sha256Hex(`hr-key:${org.id}`)).slice(0, 16)}`,
        monthly_budget_cents: 500,
      },
    });
    expect(putRes.status).toBe(200);

    const okLlm = (async () =>
      new Response(
        JSON.stringify({
          content: [{ text: "Acknowledged broadcast." }],
          usage: { input_tokens: 100, output_tokens: 50 },
        }),
        { status: 200 },
      )) as typeof fetch;

    const toJob = (
      roomId: string,
      ev: { seq: number; event_id: string },
      actorType: HostedRunnerQueueJob["actor_type"] | "external_chat",
      actorId: string,
      body: string,
    ): HostedRunnerQueueJob => ({
      kind: "v7_hosted_runner",
      org_id: org.id,
      room_id: roomId,
      employee_id: runner.id,
      trigger_seq: ev.seq,
      trigger_event_id: ev.event_id,
      // RoomDO enqueues "external_chat" at runtime; HostedRunnerQueueJob types only human/employee.
      actor_type: actorType as HostedRunnerQueueJob["actor_type"],
      actor_id: actorId,
      body,
      attempt: 1,
    });

    const humanStub = roomStub(org.id, roomHuman.id);
    const mHereOffline = await humanStub.postMessage({
      ...owner,
      roomId: roomHuman.id,
      body: "@here while offline",
      idempotencyKey: "hr-human-here-offline",
      mentionsJson: JSON.stringify(["@here"]),
    });
    expect(
      await executeHostedRunnerJob(
        envOff,
        toJob(
          roomHuman.id,
          mHereOffline.event!,
          "human",
          org.createdByUserId,
          "@here while offline",
        ),
        okLlm,
        2000,
      ),
    ).toEqual({ outcome: "skipped", reason: "NOT_ADDRESSED" });

    await humanStub.heartbeat({
      orgId: org.id,
      roomId: roomHuman.id,
      actorType: "employee",
      actorId: runner.id,
      state: "online",
    });
    const mHere = await humanStub.postMessage({
      ...owner,
      roomId: roomHuman.id,
      body: "@here status?",
      idempotencyKey: "hr-human-here",
      mentionsJson: JSON.stringify(["@here"]),
    });
    expect(
      (
        await executeHostedRunnerJob(
          envOff,
          toJob(roomHuman.id, mHere.event!, "human", org.createdByUserId, "@here status?"),
          okLlm,
          2000,
        )
      ).outcome,
    ).toBe("completed");

    const mAll = await humanStub.postMessage({
      ...owner,
      roomId: roomHuman.id,
      body: "@all report",
      idempotencyKey: "hr-human-all",
      mentionsJson: JSON.stringify(["@all"]),
    });
    expect(
      await executeHostedRunnerJob(
        envOff,
        toJob(roomHuman.id, mAll.event!, "human", org.createdByUserId, "@all report"),
        okLlm,
        2000,
      ),
    ).toEqual({ outcome: "skipped", reason: "NOT_ADDRESSED" });
    expect(
      (
        await executeHostedRunnerJob(
          envOn,
          toJob(roomHuman.id, mAll.event!, "human", org.createdByUserId, "@all report"),
          okLlm,
          2000,
        )
      ).outcome,
    ).toBe("completed");

    const mEmpAll = await humanStub.postMessage({
      orgId: org.id,
      roomId: roomHuman.id,
      actorType: "employee",
      actorId: peer.id,
      body: "@all @here loop attempt",
      idempotencyKey: "hr-emp-all",
      mentionsJson: JSON.stringify(["@all", "@here"]),
    });
    expect(
      await executeHostedRunnerJob(
        envOn,
        toJob(roomHuman.id, mEmpAll.event!, "employee", peer.id, "@all @here loop attempt"),
        okLlm,
        2000,
      ),
    ).toEqual({ outcome: "skipped", reason: "NOT_ADDRESSED" });

    const bridgeStub = roomStub(org.id, roomBridge.id);
    await bridgeStub.heartbeat({
      orgId: org.id,
      roomId: roomBridge.id,
      actorType: "employee",
      actorId: runner.id,
      state: "online",
    });
    const mBridgeDenied = await bridgeStub.postExternalBridgeMessage({
      orgId: org.id,
      roomId: roomBridge.id,
      bridgeId: "br_hr",
      platform: "slack",
      externalSender: "ext-user",
      employeeId: peer.id,
      allowAgentTrigger: false,
      body: "[slack/ext-user]: @all blocked",
      idempotencyKey: "hr-br-denied",
    });
    expect(
      await executeHostedRunnerJob(
        envOn,
        toJob(
          roomBridge.id,
          mBridgeDenied.event!,
          "external_chat",
          "bridge:slack:br_hr",
          "[slack/ext-user]: @all blocked",
        ),
        okLlm,
        2000,
      ),
    ).toEqual({ outcome: "skipped", reason: "NOT_ADDRESSED" });

    const mBridgeHere = await bridgeStub.postExternalBridgeMessage({
      orgId: org.id,
      roomId: roomBridge.id,
      bridgeId: "br_hr",
      platform: "slack",
      externalSender: "ext-user",
      employeeId: peer.id,
      allowAgentTrigger: true,
      body: "[slack/ext-user]: @here allowed",
      idempotencyKey: "hr-br-here",
    });
    expect(
      (
        await executeHostedRunnerJob(
          envOff,
          toJob(
            roomBridge.id,
            mBridgeHere.event!,
            "external_chat",
            "bridge:slack:br_hr",
            "[slack/ext-user]: @here allowed",
          ),
          okLlm,
          2000,
        )
      ).outcome,
    ).toBe("completed");

    const mBridgeAll = await bridgeStub.postExternalBridgeMessage({
      orgId: org.id,
      roomId: roomBridge.id,
      bridgeId: "br_hr",
      platform: "slack",
      externalSender: "ext-user",
      employeeId: peer.id,
      allowAgentTrigger: true,
      body: "[slack/ext-user]: @all allowed",
      idempotencyKey: "hr-br-all",
    });
    expect(
      (
        await executeHostedRunnerJob(
          envOn,
          toJob(
            roomBridge.id,
            mBridgeAll.event!,
            "external_chat",
            "bridge:slack:br_hr",
            "[slack/ext-user]: @all allowed",
          ),
          okLlm,
          2000,
        )
      ).outcome,
    ).toBe("completed");
  });

  it("Gate E M15: normalizes NFKC/NFC and splits CJK-Latin boundaries without splitting combining marks", async () => {
    expect(matchPlaybookStepEmployee(["cue"], [{ id: "emp_1", display_name: "担当Cue" }])?.id).toBe(
      "emp_1",
    );
    expect(matchPlaybookStepEmployee(["cue"], [{ id: "emp_2", display_name: "Cueさん" }])?.id).toBe(
      "emp_2",
    );
    expect(matchPlaybookStepEmployee(["cue"], [{ id: "emp_3", display_name: "Ｃｕｅ" }])?.id).toBe(
      "emp_3",
    );

    const geminiTokens = tokenizeMatchWords("Gem\u0130ni");
    expect(geminiTokens).toHaveLength(1);
    expect(geminiTokens).not.toContain("gemi");
    expect(
      matchPlaybookStepEmployee(["gemi"], [{ id: "emp_4", display_name: "Gem\u0130ni" }]),
    ).toBeNull();

    expect(
      matchPlaybookStepEmployee(["muse"], [{ id: "emp_5", display_name: "Muse\u0332" }]),
    ).toBeNull();

    // End-to-end playbook run verification
    const { store, org } = await createStudio("V11 GateE M15");
    const { cookieHeader, csrfToken } = await seedCookieSession(org.id, org.createdByUserId, "m15");
    const e = withEnv({ W1_SECURITY_HARDENING_ENABLED: "1" });
    for (const label of ["担当Cue", "Cueさん", "Ｃｕｅ"]) {
      const room = await store.createRoom(org.id, { name: `m15-${label}`, departmentId: null });
      const emp = await joinEmployee(store, org.id, org.createdByUserId, room.id, label);
      const res = await apiFetch(
        e,
        `/v1/orgs/${org.id}/rooms/${room.id}/playbooks/meeting-to-action-items/run`,
        { method: "POST", headers: { cookie: cookieHeader, "x-csrf-token": csrfToken }, json: {} },
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as { tasks: Array<{ assignee_id: string | null }> };
      expect(body.tasks[0]?.assignee_id).toBe(emp.id);
    }

    const markRoom = await store.createRoom(org.id, { name: "m15-mark", departmentId: null });
    await joinEmployee(store, org.id, org.createdByUserId, markRoom.id, "Muse\u0332");
    const markRes = await apiFetch(
      e,
      `/v1/orgs/${org.id}/rooms/${markRoom.id}/playbooks/research-brief-pipeline/run`,
      { method: "POST", headers: { cookie: cookieHeader, "x-csrf-token": csrfToken }, json: {} },
    );
    expect(markRes.status).toBe(201);
    const markBody = (await markRes.json()) as { tasks: Array<{ assignee_id: string | null }> };
    expect(markBody.tasks.every((t) => t.assignee_id === null)).toBe(true);
  });
});
