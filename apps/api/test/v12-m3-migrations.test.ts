import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { purgeDeletedRooms } from "../src/room-lifecycle";
import { executeOrgDeletion } from "../src/w1-privacy";
import { createStudio, hire } from "./helpers";

const RETENTION_MS = 30 * 86_400_000;

function uid(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

async function tableColumns(table: string): Promise<Set<string>> {
  const res = await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return new Set(res.results.map((row) => row.name));
}

async function countSubscriptions(orgId: string, roomId?: string): Promise<number> {
  const row = roomId
    ? await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM v11_mcp_event_subscriptions WHERE org_id = ? AND room_id = ?`,
      )
        .bind(orgId, roomId)
        .first<{ n: number }>()
    : await env.DB.prepare(`SELECT COUNT(*) AS n FROM v11_mcp_event_subscriptions WHERE org_id = ?`)
        .bind(orgId)
        .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function insertSubscription(opts: {
  orgId: string;
  roomId: string;
  employeeId: string;
  nowIso: string;
  futureIso: string;
  status?: string;
}): Promise<string> {
  const id = uid("mcpsub");
  await env.DB.prepare(
    `INSERT INTO v11_mcp_event_subscriptions (
       id, org_id, room_id, employee_id, client_id, callback_url, secret_enc,
       events_json, status, refresh_before, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 'https://client.kumiro.example', ?, 'enc:v2:placeholder',
               '["room.message.mentioned"]', ?, ?, ?, ?)`,
  )
    .bind(
      id,
      opts.orgId,
      opts.roomId,
      opts.employeeId,
      `https://hooks.kumiro.example/${id}`,
      opts.status ?? "active",
      opts.futureIso,
      opts.nowIso,
      opts.nowIso,
    )
    .run();
  return id;
}

async function insertGatewayToken(opts: {
  orgId: string;
  employeeId: string;
  roomId: string | null;
  nowIso: string;
  revokedAt?: string | null;
}): Promise<string> {
  const id = uid("tok");
  await env.DB.prepare(
    `INSERT INTO gateway_tokens (
       id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
       room_id, revoked_at, created_at
     ) VALUES (?, ?, 'employee', ?, 'bot_pat', 'pref_m3', ?, ?, ?, ?)`,
  )
    .bind(
      id,
      opts.orgId,
      opts.employeeId,
      uid("tokhash"),
      opts.roomId,
      opts.revokedAt ?? null,
      opts.nowIso,
    )
    .run();
  return id;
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

describe("v12 M3 migration (0134) and privacy hooks", () => {
  it("exposes rebuilt agent_push_targets columns, v11_mcp_event_subscriptions, indexes, and CHECK constraints", async () => {
    const pushCols = await tableColumns("agent_push_targets");
    for (const col of [
      "signature_format",
      "subscription_id",
      "events_json",
      "challenge_verified_at",
      "refresh_before",
    ]) {
      expect(pushCols.has(col), `agent_push_targets.${col}`).toBe(true);
    }

    const subCols = await tableColumns("v11_mcp_event_subscriptions");
    for (const col of [
      "id",
      "org_id",
      "room_id",
      "employee_id",
      "client_id",
      "callback_url",
      "secret_enc",
      "events_json",
      "status",
      "refresh_before",
      "created_at",
      "updated_at",
    ]) {
      expect(subCols.has(col), `v11_mcp_event_subscriptions.${col}`).toBe(true);
    }

    const indexes = (
      await env.DB.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
           'agent_push_targets_emp_idx',
           'idx_v11_mcp_event_subs_lookup',
           'idx_v11_mcp_event_subs_emp'
         )`,
      ).all<{ name: string }>()
    ).results.map((r) => r.name);
    expect(indexes.sort()).toEqual([
      "agent_push_targets_emp_idx",
      "idx_v11_mcp_event_subs_emp",
      "idx_v11_mcp_event_subs_lookup",
    ]);

    const { org, store } = await createStudio("m3-schema-check");
    const room = await store.createRoom(org.id, { name: "m3-room", departmentId: null });
    const emp = await hire(store, org.id, "m3-agent");
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();

    const swId = uid("apt");
    const swUrl = `https://hooks.kumiro.example/${swId}`;
    await env.DB.prepare(
      `INSERT INTO agent_push_targets (
         id, org_id, employee_id, kind, url, signing_secret, created_by_user_id, created_at, updated_at
       ) VALUES (?, ?, ?, 'standard_webhooks', ?, 'enc:v2:placeholder', ?, ?, ?)`,
    )
      .bind(swId, org.id, emp.id, swUrl, org.createdByUserId, nowIso, nowIso)
      .run();

    const swRow = await env.DB.prepare(
      `SELECT kind, signature_format, events_json, subscription_id, challenge_verified_at, refresh_before
       FROM agent_push_targets WHERE id = ?`,
    )
      .bind(swId)
      .first();
    expect(swRow).toEqual({
      kind: "standard_webhooks",
      signature_format: "kumiro_v1",
      events_json: '["message.mentioned","task.assigned"]',
      subscription_id: null,
      challenge_verified_at: null,
      refresh_before: null,
    });

    const subId = await insertSubscription({
      orgId: org.id,
      roomId: room.id,
      employeeId: emp.id,
      nowIso,
      futureIso,
    });

    await env.DB.prepare(
      `INSERT INTO agent_push_targets (
         id, org_id, employee_id, kind, url, signing_secret, created_by_user_id,
         created_at, updated_at, signature_format, subscription_id, challenge_verified_at, refresh_before
       ) VALUES (?, ?, ?, 'mcp_event', ?, 'enc:v2:placeholder', ?, ?, ?, 'standard_webhooks', ?, ?, ?)`,
    )
      .bind(
        uid("apt"),
        org.id,
        emp.id,
        `https://hooks.kumiro.example/${uid("mcp")}`,
        org.createdByUserId,
        nowIso,
        nowIso,
        subId,
        nowIso,
        futureIso,
      )
      .run();

    await expect(
      env.DB.prepare(
        `INSERT INTO agent_push_targets (
           id, org_id, employee_id, kind, url, signing_secret, created_by_user_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'webhook', ?, 'enc:v2:dup', ?, ?, ?)`,
      )
        .bind(uid("apt"), org.id, emp.id, swUrl, org.createdByUserId, nowIso, nowIso)
        .run(),
    ).rejects.toThrow(/UNIQUE/i);

    await expect(
      env.DB.prepare(`UPDATE agent_push_targets SET kind = 'bogus' WHERE id = ?`).bind(swId).run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(`UPDATE agent_push_targets SET signature_format = 'bogus' WHERE id = ?`)
        .bind(swId)
        .run(),
    ).rejects.toThrow(/CHECK/i);
    await expect(
      env.DB.prepare(`UPDATE v11_mcp_event_subscriptions SET status = 'bogus' WHERE id = ?`)
        .bind(subId)
        .run(),
    ).rejects.toThrow(/CHECK/i);
  });

  it("executeOrgDeletion removes target org v11_mcp_event_subscriptions after cooling-off without touching another org", async () => {
    const { org, store } = await createStudio("m3-org-del-target");
    const { org: otherOrg, store: otherStore } = await createStudio("m3-org-del-other");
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

    await insertSubscription({
      orgId: org.id,
      roomId: room.id,
      employeeId: emp.id,
      nowIso,
      futureIso,
    });
    await insertSubscription({
      orgId: otherOrg.id,
      roomId: otherRoom.id,
      employeeId: otherEmp.id,
      nowIso,
      futureIso,
    });
    await scheduleOrgDeletion(org.id, org.createdByUserId, new Date(scheduledMs).toISOString());

    const early = await executeOrgDeletion(env.DB, org.id, scheduledMs - 1000, {
      ...env,
      ENV: "test",
    } as unknown as Env);
    expect(early.ok).toBe(false);
    expect(await countSubscriptions(org.id)).toBe(1);

    const res = await executeOrgDeletion(env.DB, org.id, scheduledMs, {
      ...env,
      ENV: "test",
    } as unknown as Env);
    expect(res.ok).toBe(true);

    expect(await countSubscriptions(org.id)).toBe(0);
    expect(await countSubscriptions(otherOrg.id)).toBe(1);

    const fk = await env.DB.prepare("PRAGMA foreign_key_check").all();
    expect(fk.results).toEqual([]);
  });

  it("purgeDeletedRooms removes expired room v11_mcp_event_subscriptions and revokes only its room-scoped gateway_tokens", async () => {
    const { org, store } = await createStudio("m3-room-purge");
    const { org: otherOrg, store: otherStore } = await createStudio("m3-room-purge-other");
    const expiredRoom = await store.createRoom(org.id, {
      name: "expired-room",
      departmentId: null,
    });
    const keptRoom = await store.createRoom(org.id, { name: "kept-room", departmentId: null });
    const otherOrgRoom = await otherStore.createRoom(otherOrg.id, {
      name: "other-org-room",
      departmentId: null,
    });
    const emp = await hire(store, org.id, "purge-agent");
    const otherEmp = await hire(otherStore, otherOrg.id, "other-agent");

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const earlierIso = new Date(nowMs - 60_000).toISOString();
    const futureIso = new Date(nowMs + 86_400_000).toISOString();

    await insertSubscription({
      orgId: org.id,
      roomId: expiredRoom.id,
      employeeId: emp.id,
      nowIso,
      futureIso,
    });
    await insertSubscription({
      orgId: org.id,
      roomId: keptRoom.id,
      employeeId: emp.id,
      nowIso,
      futureIso,
    });
    await insertSubscription({
      orgId: otherOrg.id,
      roomId: otherOrgRoom.id,
      employeeId: otherEmp.id,
      nowIso,
      futureIso,
    });

    const expiredActiveTok = await insertGatewayToken({
      orgId: org.id,
      employeeId: emp.id,
      roomId: expiredRoom.id,
      nowIso,
    });
    const expiredAlreadyRevokedTok = await insertGatewayToken({
      orgId: org.id,
      employeeId: emp.id,
      roomId: expiredRoom.id,
      nowIso,
      revokedAt: earlierIso,
    });
    const orgWideTok = await insertGatewayToken({
      orgId: org.id,
      employeeId: emp.id,
      roomId: null,
      nowIso,
    });
    const keptRoomTok = await insertGatewayToken({
      orgId: org.id,
      employeeId: emp.id,
      roomId: keptRoom.id,
      nowIso,
    });
    const otherOrgTok = await insertGatewayToken({
      orgId: otherOrg.id,
      employeeId: otherEmp.id,
      roomId: otherOrgRoom.id,
      nowIso,
    });

    await env.DB.prepare(
      `UPDATE rooms SET status = 'archived', deleted_at_ms = ? WHERE org_id = ? AND id = ?`,
    )
      .bind(nowMs - RETENTION_MS, org.id, expiredRoom.id)
      .run();

    expect(await purgeDeletedRooms(env, nowMs)).toBe(1);

    expect(await countSubscriptions(org.id, expiredRoom.id)).toBe(0);
    expect(await countSubscriptions(org.id, keptRoom.id)).toBe(1);
    expect(await countSubscriptions(otherOrg.id, otherOrgRoom.id)).toBe(1);

    const tokenRows = (
      await env.DB.prepare(`SELECT id, revoked_at FROM gateway_tokens WHERE id IN (?, ?, ?, ?, ?)`)
        .bind(expiredActiveTok, expiredAlreadyRevokedTok, orgWideTok, keptRoomTok, otherOrgTok)
        .all<{ id: string; revoked_at: string | null }>()
    ).results;
    const revokedById = new Map(tokenRows.map((r) => [r.id, r.revoked_at]));

    expect(revokedById.get(expiredActiveTok)).toBe(nowIso);
    expect(revokedById.get(expiredAlreadyRevokedTok)).toBe(earlierIso);
    expect(revokedById.get(orgWideTok)).toBeNull();
    expect(revokedById.get(keptRoomTok)).toBeNull();
    expect(revokedById.get(otherOrgTok)).toBeNull();

    const fk = await env.DB.prepare("PRAGMA foreign_key_check").all();
    expect(fk.results).toEqual([]);
  });
});
