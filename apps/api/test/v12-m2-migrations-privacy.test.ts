import { createId } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { purgeDeletedRooms } from "../src/room-lifecycle";
import { executeOrgDeletion } from "../src/w1-privacy";
import { createStudio, hire } from "./helpers";

const RETENTION_MS = 30 * 86_400_000;

const M2_ORG_ROOM_TABLES = [
  "v11_room_invites",
  "v11_pair_claims",
  "v11_pending_agent_messages",
  "room_message_reactions",
  "room_message_search_index",
  "task_comments",
] as const;

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

async function tableColumns(table: string): Promise<Set<string>> {
  const res = await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return new Set(res.results.map((row) => row.name));
}

async function countOrgRoom(table: string, orgId: string, roomId?: string): Promise<number> {
  const row = roomId
    ? await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE org_id = ? AND room_id = ?`)
        .bind(orgId, roomId)
        .first<{ n: number }>()
    : await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE org_id = ?`)
        .bind(orgId)
        .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function countReadReceipts(roomId: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM room_human_read_receipts WHERE room_id = ?`,
  )
    .bind(roomId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function assertDbHealthy(): Promise<void> {
  const fk = await env.DB.prepare("PRAGMA foreign_key_check").all();
  expect(fk.results).toEqual([]);
  await env.DB.prepare(
    `INSERT INTO room_message_search_index(room_message_search_index) VALUES('integrity-check')`,
  ).run();
}

async function seedM2RoomData(opts: {
  orgId: string;
  roomId: string;
  userId: string;
  employeeId: string;
  nowIso: string;
  futureIso: string;
  tag: string;
}): Promise<{ inviteId: string; claimId: string; pendingId: string; commentId: string }> {
  const { orgId, roomId, userId, employeeId, nowIso, futureIso, tag } = opts;
  const inviteId = uid("inv");
  const claimId = uid("clm");
  const pendingId = uid("pmsg");
  const commentId = uid("tcmt");
  const taskId = createId("task");

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO v11_room_invites (
         id, org_id, room_id, code_hash, created_by_user_id,
         default_moderation_mode, suggested_template, max_uses, use_count,
         expires_at, revoked_at, created_at
       ) VALUES (?, ?, ?, ?, ?, 'approve_before_post', 'coder', 5, 1, ?, NULL, ?)`,
    ).bind(inviteId, orgId, roomId, uid("codehash"), userId, futureIso, nowIso),
    env.DB.prepare(
      `INSERT INTO v11_pair_claims (
         id, invite_id, org_id, room_id, display_name, agent_kind, client_kind,
         capabilities_json, code_challenge, status, approved_by_user_id,
         approved_moderation_mode, approved_employee_id, issued_token_enc,
         issued_at, claimed_at, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, 'personal', 'cli', '["read"]', ?, 'approved', ?, 'auto', ?, 'enc:v2:placeholder', ?, NULL, ?, ?)`,
    ).bind(
      claimId,
      inviteId,
      orgId,
      roomId,
      `Agent ${tag}`,
      uid("challenge"),
      userId,
      employeeId,
      nowIso,
      futureIso,
      nowIso,
    ),
    env.DB.prepare(
      `INSERT INTO v11_pending_agent_messages (
         id, org_id, room_id, employee_id, body, thread_id, metadata_json,
         status, reviewed_by_user_id, reviewed_at, published_seq, created_at
       ) VALUES (?, ?, ?, ?, ?, NULL, '{"source":"agent"}', 'pending', NULL, NULL, NULL, ?)`,
    ).bind(pendingId, orgId, roomId, employeeId, `Pending body ${tag}`, nowIso),
    env.DB.prepare(
      `INSERT INTO room_message_reactions (org_id, room_id, seq, actor_id, emoji, created_at)
       VALUES (?, ?, 1, ?, '👍', ?)`,
    ).bind(orgId, roomId, userId, nowIso),
    env.DB.prepare(
      `INSERT INTO room_human_read_receipts (room_id, user_id, last_read_seq, updated_at)
       VALUES (?, ?, 12, ?)`,
    ).bind(roomId, userId, nowIso),
    env.DB.prepare(
      `INSERT INTO room_message_search_index (room_id, org_id, seq, body)
       VALUES (?, ?, 1, ?)`,
    ).bind(roomId, orgId, `Indexed message ${tag} deploy ready`),
    env.DB.prepare(
      `INSERT INTO task_comments (id, org_id, room_id, task_id, actor_type, actor_id, body, created_at)
       VALUES (?, ?, ?, ?, 'human', ?, ?, ?)`,
    ).bind(commentId, orgId, roomId, taskId, userId, `Comment ${tag}`, nowIso),
  ]);

  return { inviteId, claimId, pendingId, commentId };
}

async function scheduleOrgDeletion(orgId: string, userId: string, scheduledIso: string) {
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO org_privacy_policies (
       org_id, message_retention_days, audit_retention_days,
       deletion_requested_at, deletion_scheduled_for, deletion_cancelled_at,
       requested_by_user_id, updated_at
     ) VALUES (?, 365, 365, ?, ?, NULL, ?, ?)
     ON CONFLICT(org_id) DO UPDATE SET
       deletion_requested_at = excluded.deletion_requested_at,
       deletion_scheduled_for = excluded.deletion_scheduled_for,
       deletion_cancelled_at = NULL,
       updated_at = excluded.updated_at`,
  )
    .bind(orgId, nowIso, scheduledIso, userId, nowIso)
    .run();
}

describe("v12 M2 migrations (0132/0133) and privacy hooks", () => {
  it("exposes all 7 tables, extended columns, defaults, and CHECK constraints", async () => {
    const tables = (
      await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all<{
        name: string;
      }>()
    ).results.map((row) => row.name);
    for (const table of [...M2_ORG_ROOM_TABLES, "room_human_read_receipts"]) {
      expect(tables).toContain(table);
    }

    const empCols = await tableColumns("employees");
    for (const col of [
      "agent_kind",
      "client_kind",
      "template_id",
      "avatar_key",
      "owner_user_id",
      "is_guest",
      "moderation_mode",
      "verified_email",
      "description",
      "system_prompt",
    ]) {
      expect(empCols.has(col), `employees.${col}`).toBe(true);
    }

    const tokCols = await tableColumns("gateway_tokens");
    expect(tokCols.has("room_id")).toBe(true);

    const runnerCols = await tableColumns("hosted_agent_runners");
    for (const col of [
      "provider_preset",
      "custom_headers_enc",
      "tools_enabled",
      "allowed_tools_json",
      "monthly_budget_cents",
      "use_max_completion_tokens",
      "send_stream_options",
    ]) {
      expect(runnerCols.has(col), `hosted_agent_runners.${col}`).toBe(true);
    }

    const { org, store } = await createStudio("m2-schema-check");
    const room = await store.createRoom(org.id, { name: "schema-room", departmentId: null });
    const emp = await hire(store, org.id, "schema-agent");
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();

    const empDefaults = await env.DB.prepare(
      `SELECT agent_kind, is_guest, moderation_mode FROM employees WHERE id = ?`,
    )
      .bind(emp.id)
      .first();
    expect(empDefaults).toEqual({ agent_kind: "custom", is_guest: 0, moderation_mode: "auto" });

    // Valid token with room_id and valid hosted_agent_runners row with defaults.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO gateway_tokens (
           id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash, room_id, created_at
         ) VALUES (?, ?, 'employee', ?, 'bot_pat', 'pref_m2', ?, ?, ?)`,
      ).bind(uid("tok"), org.id, emp.id, uid("tokhash"), room.id, nowIso),
      env.DB.prepare(
        `INSERT INTO hosted_agent_runners (
           id, org_id, employee_id, provider, model, api_key_enc, api_key_hint,
           created_by_user_id, created_at, updated_at, provider_preset, custom_headers_enc
         ) VALUES (?, ?, ?, 'openai', 'gpt-4o-mini', 'enc:v2:placeholder', '****', ?, ?, ?, 'openrouter', 'enc:v2:headers')`,
      ).bind(uid("run"), org.id, emp.id, org.createdByUserId, nowIso, nowIso),
    ]);

    const runner = await env.DB.prepare(
      `SELECT provider_preset, tools_enabled, allowed_tools_json, monthly_budget_cents,
              use_max_completion_tokens, send_stream_options
       FROM hosted_agent_runners WHERE org_id = ? AND employee_id = ?`,
    )
      .bind(org.id, emp.id)
      .first();
    expect(runner).toEqual({
      provider_preset: "openrouter",
      tools_enabled: 0,
      allowed_tools_json: "[]",
      monthly_budget_cents: 500,
      use_max_completion_tokens: 0,
      send_stream_options: 1,
    });

    await seedM2RoomData({
      orgId: org.id,
      roomId: room.id,
      userId: org.createdByUserId,
      employeeId: emp.id,
      nowIso,
      futureIso,
      tag: "valid",
    });

    // Reject invalid CHECK values across 0132 & 0133.
    await expect(
      env.DB.prepare(`UPDATE employees SET moderation_mode = 'bad_mode' WHERE id = ?`)
        .bind(emp.id)
        .run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(`UPDATE employees SET agent_kind = 'unknown' WHERE id = ?`).bind(emp.id).run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(`UPDATE employees SET is_guest = 2 WHERE id = ?`).bind(emp.id).run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(
        `INSERT INTO v11_room_invites (id, org_id, room_id, code_hash, created_by_user_id, max_uses, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, 101, ?, ?)`,
      )
        .bind(uid("inv"), org.id, room.id, uid("ch"), org.createdByUserId, futureIso, nowIso)
        .run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(
        `INSERT INTO v11_pair_claims (id, invite_id, org_id, room_id, display_name, agent_kind, code_challenge, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, 'Bad', 'personal', 'chal', 'bogus', ?, ?)`,
      )
        .bind(uid("clm"), uid("inv"), org.id, room.id, futureIso, nowIso)
        .run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(
        `INSERT INTO v11_pair_claims (id, invite_id, org_id, room_id, display_name, agent_kind, code_challenge, approved_moderation_mode, expires_at, created_at)
         VALUES (?, ?, ?, ?, 'Bad', 'personal', 'chal', 'nope', ?, ?)`,
      )
        .bind(uid("clm"), uid("inv"), org.id, room.id, futureIso, nowIso)
        .run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(
        `INSERT INTO v11_pending_agent_messages (id, org_id, room_id, employee_id, body, status, created_at)
         VALUES (?, ?, ?, ?, 'hi', 'queued', ?)`,
      )
        .bind(uid("pmsg"), org.id, room.id, emp.id, nowIso)
        .run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(
        `INSERT INTO task_comments (id, org_id, room_id, task_id, actor_type, actor_id, body, created_at)
         VALUES (?, ?, ?, ?, 'bot', ?, 'hi', ?)`,
      )
        .bind(uid("tcmt"), org.id, room.id, createId("task"), emp.id, nowIso)
        .run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(
        `UPDATE hosted_agent_runners SET tools_enabled = 3 WHERE org_id = ? AND employee_id = ?`,
      )
        .bind(org.id, emp.id)
        .run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(
        `UPDATE hosted_agent_runners SET use_max_completion_tokens = -1 WHERE org_id = ? AND employee_id = ?`,
      )
        .bind(org.id, emp.id)
        .run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(
        `UPDATE hosted_agent_runners SET send_stream_options = 9 WHERE org_id = ? AND employee_id = ?`,
      )
        .bind(org.id, emp.id)
        .run(),
    ).rejects.toThrow(/CHECK/i);

    await assertDbHealthy();
  });

  it("supports FTS5 trigram search for Vietnamese, English, and Japanese text", async () => {
    const { org, store } = await createStudio("m2-fts-trigram");
    const room = await store.createRoom(org.id, { name: "multilingual", departmentId: null });

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO room_message_search_index (room_id, org_id, seq, body) VALUES (?, ?, 10, ?)`,
      ).bind(room.id, org.id, "Xin chào mọi người trong nhóm"),
      env.DB.prepare(
        `INSERT INTO room_message_search_index (room_id, org_id, seq, body) VALUES (?, ?, 20, ?)`,
      ).bind(room.id, org.id, "Please deploy the staging build"),
      env.DB.prepare(
        `INSERT INTO room_message_search_index (room_id, org_id, seq, body) VALUES (?, ?, 30, ?)`,
      ).bind(room.id, org.id, "これは日本語テストのメッセージです"),
    ]);

    for (const [query, expectedSeq] of [
      ["Xin chào", 10],
      ["deploy", 20],
      ["日本語テスト", 30],
    ] as const) {
      const hits = await env.DB.prepare(
        `SELECT seq FROM room_message_search_index
         WHERE room_message_search_index MATCH ? AND org_id = ? AND room_id = ?`,
      )
        .bind(`"${query}"`, org.id, room.id)
        .all<{ seq: number }>();
      expect(
        hits.results.map((r) => Number(r.seq)),
        `query=${query}`,
      ).toEqual([expectedSeq]);
    }
  });

  it("executeOrgDeletion wipes all 7 new tables and clears employee PII without touching another org", async () => {
    const { org, store } = await createStudio("m2-org-del-target");
    const { org: otherOrg, store: otherStore } = await createStudio("m2-org-del-other");
    const room = await store.createRoom(org.id, { name: "target-room", departmentId: null });
    const otherRoom = await otherStore.createRoom(otherOrg.id, {
      name: "other-room",
      departmentId: null,
    });
    const emp = await hire(store, org.id, "target-agent");
    const otherEmp = await hire(otherStore, otherOrg.id, "other-agent");

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const futureIso = new Date(nowMs + 86_400_000).toISOString();
    const scheduledMs = nowMs + 7 * 86_400_000;

    await env.DB.batch([
      env.DB.prepare(
        `UPDATE employees
         SET verified_email = 'agent-target@kumiro.example',
             description = 'Private target description',
             system_prompt = 'Private target prompt',
             avatar_key = 'avatars/target.png'
         WHERE id = ?`,
      ).bind(emp.id),
      env.DB.prepare(
        `UPDATE employees
         SET verified_email = 'agent-other@kumiro.example',
             description = 'Other org description',
             system_prompt = 'Other org prompt',
             avatar_key = 'avatars/other.png'
         WHERE id = ?`,
      ).bind(otherEmp.id),
    ]);

    await seedM2RoomData({
      orgId: org.id,
      roomId: room.id,
      userId: org.createdByUserId,
      employeeId: emp.id,
      nowIso,
      futureIso,
      tag: "target",
    });
    await seedM2RoomData({
      orgId: otherOrg.id,
      roomId: otherRoom.id,
      userId: otherOrg.createdByUserId,
      employeeId: otherEmp.id,
      nowIso,
      futureIso,
      tag: "other",
    });

    await scheduleOrgDeletion(org.id, org.createdByUserId, new Date(scheduledMs).toISOString());

    // Guard check: before cooling-off finishes, nothing is deleted or cleared.
    const early = await executeOrgDeletion(env.DB, org.id, scheduledMs - 1000, {
      ...env,
      ENV: "test",
    } as unknown as Env);
    expect(early.ok).toBe(false);
    expect(await countOrgRoom("room_message_search_index", org.id)).toBe(1);
    expect(await countReadReceipts(room.id)).toBe(1);

    // Execute after cooling-off.
    const result = await executeOrgDeletion(env.DB, org.id, scheduledMs, {
      ...env,
      ENV: "test",
    } as unknown as Env);
    expect(result.ok).toBe(true);
    await assertDbHealthy();

    for (const table of M2_ORG_ROOM_TABLES) {
      expect(await countOrgRoom(table, org.id), `target ${table}`).toBe(0);
      expect(await countOrgRoom(table, otherOrg.id), `other ${table}`).toBe(1);
    }
    expect(await countReadReceipts(room.id)).toBe(0);
    expect(await countReadReceipts(otherRoom.id)).toBe(1);

    const targetEmpRow = await env.DB.prepare(
      `SELECT display_name, status, verified_email, description, system_prompt, avatar_key
       FROM employees WHERE id = ?`,
    )
      .bind(emp.id)
      .first();
    expect(targetEmpRow).toEqual({
      display_name: "[deleted]",
      status: "suspended",
      verified_email: null,
      description: null,
      system_prompt: null,
      avatar_key: null,
    });

    const otherEmpRow = await env.DB.prepare(
      `SELECT verified_email, description, system_prompt, avatar_key
       FROM employees WHERE id = ?`,
    )
      .bind(otherEmp.id)
      .first();
    expect(otherEmpRow).toEqual({
      verified_email: "agent-other@kumiro.example",
      description: "Other org description",
      system_prompt: "Other org prompt",
      avatar_key: "avatars/other.png",
    });
  });

  it("purgeDeletedRooms wipes all 7 new tables for the expired room without touching another room", async () => {
    const { org, store } = await createStudio("m2-room-purge");
    const expiredRoom = await store.createRoom(org.id, {
      name: "expired-room",
      departmentId: null,
    });
    const keptRoom = await store.createRoom(org.id, { name: "kept-room", departmentId: null });
    const emp = await hire(store, org.id, "purge-agent");

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const futureIso = new Date(nowMs + 86_400_000).toISOString();

    await seedM2RoomData({
      orgId: org.id,
      roomId: expiredRoom.id,
      userId: org.createdByUserId,
      employeeId: emp.id,
      nowIso,
      futureIso,
      tag: "expired",
    });
    await seedM2RoomData({
      orgId: org.id,
      roomId: keptRoom.id,
      userId: org.createdByUserId,
      employeeId: emp.id,
      nowIso,
      futureIso,
      tag: "kept",
    });

    await env.DB.prepare(
      `UPDATE rooms SET status = 'archived', deleted_at_ms = ? WHERE org_id = ? AND id = ?`,
    )
      .bind(nowMs - RETENTION_MS, org.id, expiredRoom.id)
      .run();

    expect(await purgeDeletedRooms(env, nowMs)).toBe(1);
    await assertDbHealthy();

    expect(
      await env.DB.prepare(`SELECT 1 FROM rooms WHERE id = ?`).bind(expiredRoom.id).first(),
    ).toBeNull();
    expect(
      await env.DB.prepare(`SELECT 1 FROM rooms WHERE id = ?`).bind(keptRoom.id).first(),
    ).toBeTruthy();

    for (const table of M2_ORG_ROOM_TABLES) {
      expect(await countOrgRoom(table, org.id, expiredRoom.id), `expired ${table}`).toBe(0);
      expect(await countOrgRoom(table, org.id, keptRoom.id), `kept ${table}`).toBe(1);
    }
    expect(await countReadReceipts(expiredRoom.id)).toBe(0);
    expect(await countReadReceipts(keptRoom.id)).toBe(1);
  });
});
