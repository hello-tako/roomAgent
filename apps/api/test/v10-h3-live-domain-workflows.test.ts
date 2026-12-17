import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import {
  exportCuesToFountain,
  formatCuesToSrt,
  formatCuesToVtt,
  hmacSha256Base64,
  parseFountainToCues,
  parseIcuMessageAst,
  validateLocalizationEntries,
  validateShopDomain,
  type ScreenplayTrack,
} from "../src/v10-live-domain-workflows";
import { hmacSha256Hex } from "../src/webhooks-route";
import { createStudio, hire, openBrowserSession, organizationStub, taskStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const TEST_MASTER_KEK = "placeholder-v10-h3-kms-master-kek-32chars";
const TEST_AUDIT_CHAIN_KEY = "placeholder-v10-h3-audit-chain-hmac-key32";

function v10Env(overrides: Record<string, unknown> = {}): Env {
  const base: Record<string, unknown> = {
    ...env,
    V7_GATEWAY_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W4_PACKS_ENGINE_ENABLED: "0",
    V10_LIVE_DOMAIN_WORKFLOWS_ENABLED: "1",
    KMS_MASTER_KEK: TEST_MASTER_KEK,
    AUDIT_CHAIN_KEY: TEST_AUDIT_CHAIN_KEY,
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete base[k];
    } else {
      base[k] = v;
    }
  }
  return base as unknown as Env;
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) throw new Error("Missing human session token");
  return issued.token;
}

async function setupRoomFixture(name: string) {
  const { store, org } = await createStudio(name);
  const ownerId = org.createdByUserId;

  const createdRoom = await store.createRoom(org.id, {
    name: `${name} Room`,
    departmentId: null,
  });
  const emp = await hire(store, org.id, `${name} Builder`);
  const reviewer = await hire(store, org.id, `${name} Reviewer`);
  const empRole = await store.getRoleByCode(org.id, "employee");
  if (!empRole) throw new Error("Missing built-in employee role");
  const approverRole = await store.createRole(org.id, {
    code: "pin_approver",
    name: "Pin Approver",
  });
  await store.assignPermission(org.id, approverRole.id, "artifact.approve");

  const ownerToken = await issueHumanToken(org.id, ownerId);
  const orgStub = organizationStub(org.id);
  const ownerActor = { orgId: org.id, actorType: "human" as const, actorId: ownerId };
  await orgStub.adoptEmployee({ ...ownerActor, employeeId: emp.id });
  await orgStub.adoptEmployee({ ...ownerActor, employeeId: reviewer.id });
  await orgStub.assignRole({ ...ownerActor, employeeId: emp.id, roleId: empRole.id });
  await orgStub.assignRole({ ...ownerActor, employeeId: reviewer.id, roleId: approverRole.id });

  await store.addRoomMember(org.id, createdRoom.id, emp.id);
  await store.addRoomMember(org.id, createdRoom.id, reviewer.id);

  const empSession = await openBrowserSession(org, emp.id, [
    "room.read",
    "room.message.send",
    "task.create",
    "task.assign",
    "task.accept",
    "workflow.approve",
  ]);

  return {
    store,
    org,
    room: createdRoom,
    ownerId,
    ownerToken,
    emp,
    reviewer,
    empToken: empSession.token,
  };
}

async function reqRaw(
  testEnv: Env,
  method: string,
  path: string,
  options: {
    token?: string;
    employeeId?: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  if (options.employeeId) {
    headers["x-employee-id"] = options.employeeId;
  }
  let payload: string | undefined;
  if (options.rawBody !== undefined) {
    if (!headers["content-type"]) {
      headers["content-type"] = "application/json";
    }
    payload = options.rawBody;
  } else if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(options.body);
  }
  const request = new Request(`https://api.kumiro.test${path}`, {
    method,
    headers,
    body: payload,
  });
  return worker.fetch(request, testEnv, ctx);
}

async function reqJson<T = Record<string, unknown>>(
  testEnv: Env,
  method: string,
  path: string,
  options: Parameters<typeof reqRaw>[3] = {},
): Promise<{ status: number; data: T; res: Response }> {
  const res = await reqRaw(testEnv, method, path, options);
  const data = (await res.json()) as T;
  return { status: res.status, data, res };
}

async function driveTaskToCompleted(
  orgId: string,
  roomId: string,
  ownerId: string,
  empId: string,
  reviewerId: string,
  taskId: string,
) {
  const stub = taskStub(orgId);
  const run = async (
    actorType: "human" | "employee",
    actorId: string,
    command: "assign" | "deliver" | "ack" | "start" | "submit" | "approve" | "complete",
    assigneeId: string | null = null,
  ) => {
    const res = await stub.execute({
      orgId,
      actorType,
      actorId,
      idempotencyKey: `v10_drv_${command}_${crypto.randomUUID().slice(0, 12)}`,
      command,
      taskId,
      assigneeId,
      title: null,
      objective: null,
      roomId,
      dependsOn: [],
      expectedRoomId: roomId,
    });
    if (res.decision !== "ALLOW") {
      throw new Error(`TaskDO command ${command} denied: ${res.reason}`);
    }
    return res;
  };

  // Check current state to see if already assigned (QUEUED) or CREATED
  const current = await env.DB.prepare(`SELECT state FROM tasks WHERE org_id = ? AND id = ?`)
    .bind(orgId, taskId)
    .first<{ state: string }>();
  if (current?.state === "CREATED") {
    await run("human", ownerId, "assign", empId);
  }
  await run("human", ownerId, "deliver");
  await run("employee", empId, "ack");
  await run("employee", empId, "start");
  await run("employee", empId, "submit");
  await run("employee", reviewerId, "approve");
  await run("human", ownerId, "complete");
}

describe("V10 H3 Live Domain Workflows", () => {
  it("gates all V10 live domain routes with 404 FEATURE_DISABLED when V10_LIVE_DOMAIN_WORKFLOWS_ENABLED is off", async () => {
    const { org, room, ownerToken } = await setupRoomFixture("H3 FlagOff");
    const offEnv = v10Env({ V10_LIVE_DOMAIN_WORKFLOWS_ENABLED: "0" });
    const base = `/orgs/${org.id}/rooms/${room.id}`;

    const checks: Array<[string, string, unknown?]> = [
      ["GET", `${base}/commerce/connectors`],
      ["POST", `${base}/commerce/connectors`, {}],
      ["POST", "/v1/commerce/webhooks/shopify/v10cc_00000000000000000000000000000000", {}],
      ["POST", `${base}/commerce/products/cpr_00000000000000000000000000000000/sync-live`, {}],
      ["POST", `${base}/creator/screenplay/import-fountain`, { fountain_text: "INT. LAB - DAY" }],
      ["GET", `${base}/creator/screenplay/export.fountain`],
      ["GET", `${base}/creator/screenplay/timeline.srt`],
      ["GET", `${base}/creator/screenplay/timeline.vtt`],
      ["GET", `${base}/pins/tasks`],
      ["POST", `${base}/pins/v9fp_00000000000000000000000000000000/create-task`, {}],
      ["POST", `${base}/pins/v9fp_00000000000000000000000000000000/sync-status`, {}],
      ["POST", `${base}/pack-ops/localization/icu-validate`, {}],
      [
        "POST",
        `${base}/pack-ops/localization/runs/v10loc_00000000000000000000000000000000/approve`,
        {},
      ],
      ["GET", `${base}/pack-ops/localization/runs/v10loc_00000000000000000000000000000000/export`],
    ];

    for (const [method, path, body] of checks) {
      const { status, data } = await reqJson<{ error: { code: string } }>(offEnv, method, path, {
        token: ownerToken,
        body,
      });
      expect(status, `${method} ${path}`).toBe(404);
      expect(data.error.code, `${method} ${path}`).toBe("FEATURE_DISABLED");
    }
  });

  describe("1. Native Multi-Channel Commerce Connectors, HMAC Webhooks & Human-Gated Live Sync", () => {
    it("strictly validates shop_domain, encrypts secrets with KMS v2 (failing closed if KEK unset), and never returns secrets", async () => {
      expect(validateShopDomain("https://acme-brand.myshopify.com").ok).toBe(true);
      expect(validateShopDomain("shop.acme-brand.com").ok).toBe(true);
      for (const bad of [
        "http://acme-brand.myshopify.com",
        "https://localhost",
        "https://sub.localhost",
        "https://127.0.0.1",
        "https://10.0.0.5",
        "https://169.254.169.254",
        "https://[::1]",
        "https://8.8.8.8",
        "https://store.local",
        "https://store.internal",
        "https://127.0.0.1.nip.io",
        ["https://user:pass", "acme.myshopify.com"].join("@"),
        "https://acme.myshopify.com/admin",
        "https://acme.myshopify.com:8443",
      ]) {
        expect(validateShopDomain(bad).ok, `expected reject for ${bad}`).toBe(false);
      }

      const { org, room, ownerToken } = await setupRoomFixture("H3 Commerce KMS");
      const base = `/orgs/${org.id}/rooms/${room.id}`;

      // Fail-closed when encryption key is unconfigured
      const noKekEnv = v10Env({ KMS_MASTER_KEK: undefined, WEBHOOK_ENCRYPTION_KEY: undefined });
      const failKms = await reqJson<{ error: { code: string } }>(
        noKekEnv,
        "POST",
        `${base}/commerce/connectors`,
        {
          token: ownerToken,
          body: {
            provider: "shopify",
            shop_domain: "https://acme-store.myshopify.com",
            signing_secret: ["shpss", "super_secret_key_1234"].join("_"),
            api_token: ["shpat", "live_token_5678"].join("_"),
          },
        },
      );
      expect(failKms.status).toBe(503);
      expect(failKms.data.error.code).toBe("KMS_KEK_UNCONFIGURED");

      // Invalid shop_domain rejected via API
      const onEnv = v10Env();
      const badDomain = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `${base}/commerce/connectors`,
        {
          token: ownerToken,
          body: {
            provider: "shopify",
            shop_domain: "https://127.0.0.1",
            signing_secret: ["shpss", "super_secret_key_1234"].join("_"),
          },
        },
      );
      expect(badDomain.status).toBe(400);
      expect(badDomain.data.error.code).toBe("INVALID_SHOP_DOMAIN");

      // Create connector with KMS v2 encryption
      const created = await reqJson<{ connector: Record<string, unknown> }>(
        onEnv,
        "POST",
        `${base}/commerce/connectors`,
        {
          token: ownerToken,
          body: {
            provider: "shopify",
            shop_domain: "https://acme-store.myshopify.com",
            signing_secret: ["shpss", "super_secret_key_1234"].join("_"),
            api_token: ["shpat", "live_token_5678"].join("_"),
          },
        },
      );
      expect(created.status).toBe(201);
      const connectorId = String(created.data.connector.id);
      expect(created.data.connector.shop_domain).toBe("https://acme-store.myshopify.com");
      expect(created.data.connector.has_signing_secret).toBe(true);
      expect(created.data.connector.has_api_token).toBe(true);
      expect(created.data.connector).not.toHaveProperty("signing_secret");
      expect(created.data.connector).not.toHaveProperty("signing_secret_enc");
      expect(created.data.connector).not.toHaveProperty("api_token");
      expect(created.data.connector).not.toHaveProperty("api_token_enc");

      // Verify encrypted envelope at rest in D1 (never plaintext)
      const dbRow = await env.DB.prepare(
        `SELECT signing_secret_enc, api_token_enc FROM v10_commerce_connectors WHERE id = ?`,
      )
        .bind(connectorId)
        .first<{ signing_secret_enc: string; api_token_enc: string }>();
      expect(dbRow?.signing_secret_enc.startsWith(`enc:v2:${org.id}:`)).toBe(true);
      expect(dbRow?.api_token_enc.startsWith(`enc:v2:${org.id}:`)).toBe(true);
      expect(dbRow?.signing_secret_enc).not.toContain("shpss_super_secret");

      // GET never returns plaintext or encrypted secrets
      const listed = await reqJson<{ connectors: Array<Record<string, unknown>> }>(
        onEnv,
        "GET",
        `${base}/commerce/connectors`,
        { token: ownerToken },
      );
      expect(listed.status).toBe(200);
      expect(listed.data.connectors).toHaveLength(1);
      expect(JSON.stringify(listed.data)).not.toContain("shpss_super_secret");
      expect(JSON.stringify(listed.data)).not.toContain("shpat_live_token");
      expect(JSON.stringify(listed.data)).not.toContain("enc:v2:");

      // DELETE removes connector
      const deleted = await reqJson<{ deleted: boolean }>(
        onEnv,
        "DELETE",
        `${base}/commerce/connectors/${connectorId}`,
        { token: ownerToken },
      );
      expect(deleted.status).toBe(200);
      expect(deleted.data.deleted).toBe(true);

      const afterDelete = await reqJson<{ connectors: unknown[] }>(
        onEnv,
        "GET",
        `${base}/commerce/connectors`,
        { token: ownerToken },
      );
      expect(afterDelete.data.connectors).toHaveLength(0);
    });

    it("verifies Shopify, TikTok Shop, and Stripe Commerce HMAC webhooks, rejects tampered/stale/paused/shredded/rate-limited requests, deduplicates replays, and spawns triage tasks", async () => {
      const { org, room, ownerToken } = await setupRoomFixture("H3 Commerce Webhooks");
      const onEnv = v10Env();
      const base = `/orgs/${org.id}/rooms/${room.id}`;

      const shopifySecret = ["shopify_wh", "secret_alpha_99"].join("_");
      const tiktokSecret = ["tiktok_wh", "secret_beta_88"].join("_");
      const stripeSecret = ["whsec", "stripe_gamma_77777"].join("_");

      const createConn = async (provider: string, shopDomain: string, secret: string) => {
        const res = await reqJson<{ connector: { id: string } }>(
          onEnv,
          "POST",
          `${base}/commerce/connectors`,
          {
            token: ownerToken,
            body: {
              provider,
              shop_domain: shopDomain,
              signing_secret: secret,
              auto_triage_tasks: true,
            },
          },
        );
        expect(res.status).toBe(201);
        return res.data.connector.id;
      };

      const shopifyId = await createConn(
        "shopify",
        "https://hyperion.myshopify.com",
        shopifySecret,
      );
      const tiktokId = await createConn(
        "tiktok_shop",
        "https://shop.hyperion-tiktok.com",
        tiktokSecret,
      );
      const stripeId = await createConn(
        "stripe_commerce",
        "https://billing.hyperion-shop.com",
        stripeSecret,
      );

      // 1) Shopify valid HMAC + orders/create -> spawns task
      const shopifyBody = JSON.stringify({
        id: "shp_order_1001",
        order_number: 1001,
        total_price: "149.00",
        currency: "USD",
      });
      const shopifySig = await hmacSha256Base64(shopifySecret, shopifyBody);
      const shopifyOk = await reqJson<{
        accepted: boolean;
        deduplicated: boolean;
        spawned_task_id: string | null;
      }>(onEnv, "POST", `/v1/commerce/webhooks/shopify/${shopifyId}`, {
        rawBody: shopifyBody,
        headers: {
          "x-shopify-hmac-sha256": shopifySig,
          "x-shopify-topic": "orders/create",
          "x-shopify-webhook-id": "wh_shp_001",
        },
      });
      expect(shopifyOk.status).toBe(200);
      expect(shopifyOk.data.accepted).toBe(true);
      expect(shopifyOk.data.deduplicated).toBe(false);
      expect(shopifyOk.data.spawned_task_id).toMatch(/^task_/);

      // Verify spawned task persisted in D1 tasks & room_board
      const spawnedTaskRow = await env.DB.prepare(
        `SELECT id, state, room_id FROM tasks WHERE org_id = ? AND id = ?`,
      )
        .bind(org.id, shopifyOk.data.spawned_task_id)
        .first<{ id: string; state: string; room_id: string }>();
      expect(spawnedTaskRow?.room_id).toBe(room.id);
      expect(spawnedTaskRow?.state).toBe("CREATED");

      // Replay exact same Shopify webhook -> deduplicated, no second task!
      const shopifyReplay = await reqJson<{
        accepted: boolean;
        deduplicated: boolean;
        spawned_task_id: string | null;
      }>(onEnv, "POST", `/v1/commerce/webhooks/shopify/${shopifyId}`, {
        rawBody: shopifyBody,
        headers: {
          "x-shopify-hmac-sha256": shopifySig,
          "x-shopify-topic": "orders/create",
          "x-shopify-webhook-id": "wh_shp_001",
        },
      });
      expect(shopifyReplay.status).toBe(200);
      expect(shopifyReplay.data.accepted).toBe(true);
      expect(shopifyReplay.data.deduplicated).toBe(true);
      expect(shopifyReplay.data.spawned_task_id).toBe(shopifyOk.data.spawned_task_id);

      // Tampered Shopify body -> 401 SIGNATURE_INVALID
      const shopifyTampered = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `/v1/commerce/webhooks/shopify/${shopifyId}`,
        {
          rawBody: shopifyBody.replace("149.00", "0.01"),
          headers: {
            "x-shopify-hmac-sha256": shopifySig,
            "x-shopify-topic": "orders/create",
          },
        },
      );
      expect(shopifyTampered.status).toBe(401);
      expect(shopifyTampered.data.error.code).toBe("SIGNATURE_INVALID");

      // 2) TikTok Shop valid HMAC + inventory_levels/update -> spawns task
      const nowSec = Math.floor(Date.now() / 1000);
      const tiktokBody = JSON.stringify({
        event_id: "tt_inv_2002",
        topic: "inventory_levels/update",
        sku: "SKU-NEON-01",
        available: 2,
      });
      const tiktokSig = await hmacSha256Hex(tiktokSecret, `${nowSec}.${tiktokBody}`);
      const tiktokOk = await reqJson<{
        accepted: boolean;
        deduplicated: boolean;
        spawned_task_id: string | null;
      }>(onEnv, "POST", `/v1/commerce/webhooks/tiktok_shop/${tiktokId}`, {
        rawBody: tiktokBody,
        headers: {
          "x-tiktok-timestamp": String(nowSec),
          "x-tiktok-signature": tiktokSig,
        },
      });
      expect(tiktokOk.status).toBe(200);
      expect(tiktokOk.data.accepted).toBe(true);
      expect(tiktokOk.data.deduplicated).toBe(false);
      expect(tiktokOk.data.spawned_task_id).toMatch(/^task_/);

      // TikTok Shop stale timestamp (> 300s) -> 401 TIMESTAMP_STALE
      const staleSec = nowSec - 450;
      const staleTiktokSig = await hmacSha256Hex(tiktokSecret, `${staleSec}.${tiktokBody}`);
      const tiktokStale = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `/v1/commerce/webhooks/tiktok_shop/${tiktokId}`,
        {
          rawBody: tiktokBody,
          headers: {
            "x-tiktok-timestamp": String(staleSec),
            "x-tiktok-signature": staleTiktokSig,
          },
        },
      );
      expect(tiktokStale.status).toBe(401);
      expect(tiktokStale.data.error.code).toBe("TIMESTAMP_STALE");

      // 3) Stripe Commerce valid Stripe-Signature + charge.dispute.created -> spawns task
      const stripeBody = JSON.stringify({
        id: "evt_dispute_3003",
        type: "charge.dispute.created",
        data: { object: { id: "dp_123", amount: 9900, currency: "usd" } },
      });
      const stripeSigHex = await hmacSha256Hex(stripeSecret, `${nowSec}.${stripeBody}`);
      const stripeOk = await reqJson<{
        accepted: boolean;
        deduplicated: boolean;
        spawned_task_id: string | null;
      }>(onEnv, "POST", `/v1/commerce/webhooks/stripe_commerce/${stripeId}`, {
        rawBody: stripeBody,
        headers: {
          "stripe-signature": `t=${nowSec},v1=${stripeSigHex}`,
        },
      });
      expect(stripeOk.status).toBe(200);
      expect(stripeOk.data.accepted).toBe(true);
      expect(stripeOk.data.deduplicated).toBe(false);
      expect(stripeOk.data.spawned_task_id).toMatch(/^task_/);

      // Stripe stale timestamp -> 401 TIMESTAMP_STALE
      const staleStripeHex = await hmacSha256Hex(stripeSecret, `${staleSec}.${stripeBody}`);
      const stripeStale = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `/v1/commerce/webhooks/stripe_commerce/${stripeId}`,
        {
          rawBody: stripeBody,
          headers: {
            "stripe-signature": `t=${staleSec},v1=${staleStripeHex}`,
          },
        },
      );
      expect(stripeStale.status).toBe(401);
      expect(stripeStale.data.error.code).toBe("TIMESTAMP_STALE");

      // 4) Paused connector fails closed (409 CONNECTOR_PAUSED)
      const pauseRes = await reqJson(onEnv, "PATCH", `${base}/commerce/connectors/${stripeId}`, {
        token: ownerToken,
        body: { status: "paused" },
      });
      expect(pauseRes.status).toBe(200);
      const pausedWh = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `/v1/commerce/webhooks/stripe_commerce/${stripeId}`,
        {
          rawBody: stripeBody,
          headers: { "stripe-signature": `t=${nowSec},v1=${stripeSigHex}` },
        },
      );
      expect(pausedWh.status).toBe(409);
      expect(pausedWh.data.error.code).toBe("CONNECTOR_PAUSED");

      // 5) Shredded secret fails closed (410 KMS_ORG_CRYPTO_SHREDDED)
      await env.DB.prepare(
        `UPDATE v10_commerce_connectors SET signing_secret_enc = 'shredded:v2' WHERE id = ?`,
      )
        .bind(tiktokId)
        .run();
      const shreddedWh = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `/v1/commerce/webhooks/tiktok_shop/${tiktokId}`,
        {
          rawBody: tiktokBody,
          headers: {
            "x-tiktok-timestamp": String(nowSec),
            "x-tiktok-signature": tiktokSig,
          },
        },
      );
      expect(shreddedWh.status).toBe(410);
      expect(shreddedWh.data.error.code).toBe("KMS_ORG_CRYPTO_SHREDDED");

      // 6) Rate limit (120/min via bumped) returns 429 RATE_LIMITED
      const minute = Math.floor(Date.now() / 60000);
      await env.DB.prepare(
        `INSERT INTO platform_rate_window (bucket, window, hits)
         VALUES (?, ?, 120)
         ON CONFLICT(bucket, window) DO UPDATE SET hits = 120`,
      )
        .bind(`v10_comm_wh:${shopifyId}`, minute)
        .run();
      const rateLimited = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `/v1/commerce/webhooks/shopify/${shopifyId}`,
        {
          rawBody: shopifyBody,
          headers: {
            "x-shopify-hmac-sha256": shopifySig,
            "x-shopify-topic": "orders/create",
          },
        },
      );
      expect(rateLimited.status).toBe(429);
      expect(rateLimited.data.error.code).toBe("RATE_LIMITED");
    });

    it("enforces human approval gate and speculative branch shadow mode on live catalog sync", async () => {
      const { store, org, room, ownerId, ownerToken } = await setupRoomFixture("H3 Commerce Sync");
      const onEnv = v10Env();
      const base = `/orgs/${org.id}/rooms/${room.id}`;

      // Create connector
      const connRes = await reqJson<{ connector: { id: string } }>(
        onEnv,
        "POST",
        `${base}/commerce/connectors`,
        {
          token: ownerToken,
          body: {
            provider: "shopify",
            shop_domain: "https://sync-brand.myshopify.com",
            signing_secret: ["shpss", "sync_secret_987654"].join("_"),
          },
        },
      );
      const connectorId = connRes.data.connector.id;

      // Seed draft w4_commerce_products row
      const prodId = "cpr_11112222333344445555666677778888";
      const nowIso = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO w4_commerce_products (
           id, org_id, room_id, sku, title, locale, description, price_cents, currency,
           image_url, publish_channel, publish_status, approved_by, approved_at, published_at,
           created_at, updated_at
         ) VALUES (?, ?, ?, 'SKU-HYPERION-1', 'Hyperion Desk Lamp', 'en', 'CNC aluminum lamp', 12900, 'USD',
                   NULL, 'shopify', 'draft', NULL, NULL, NULL, ?, ?)`,
      )
        .bind(prodId, org.id, room.id, nowIso, nowIso)
        .run();

      // Draft product MUST fail closed with 409 APPROVAL_REQUIRED
      const unapproved = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `${base}/commerce/products/${prodId}/sync-live`,
        { token: ownerToken, body: { connector_id: connectorId } },
      );
      expect(unapproved.status).toBe(409);
      expect(unapproved.data.error.code).toBe("APPROVAL_REQUIRED");

      // Approve product in DB
      await env.DB.prepare(
        `UPDATE w4_commerce_products
         SET publish_status = 'approved', approved_by = ?, approved_at = ?
         WHERE id = ?`,
      )
        .bind(ownerId, nowIso, prodId)
        .run();

      // Test speculative branch room shadow mode (zero external mutations!)
      const branchRoom = await store.createRoom(org.id, {
        name: "Speculative Commerce Branch",
        departmentId: null,
      });
      const checkpointId = "v10cp_11112222333344445555666677778888";
      const branchId = "v10rb_11112222333344445555666677778888";
      const branchProdId = "cpr_99998888777766665555444433332222";
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO v10_room_checkpoints (
             id, org_id, room_id, label, events_merkle_root, created_by, created_at
           ) VALUES (?, ?, ?, 'pre-sync', ?, ?, ?)`,
        ).bind(checkpointId, org.id, room.id, "a".repeat(64), ownerId, nowIso),
        env.DB.prepare(
          `INSERT INTO v10_room_branches (
             id, org_id, parent_room_id, branch_room_id, checkpoint_id, name,
             branch_mode, status, shadow_outbound_log_json, created_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'what-if-pricing', 'speculative', 'active', '[]', ?, ?, ?)`,
        ).bind(branchId, org.id, room.id, branchRoom.id, checkpointId, ownerId, nowIso, nowIso),
        env.DB.prepare(
          `INSERT INTO w4_commerce_products (
             id, org_id, room_id, sku, title, locale, description, price_cents, currency,
             image_url, publish_channel, publish_status, approved_by, approved_at, published_at,
             created_at, updated_at
           ) VALUES (?, ?, ?, 'SKU-SHADOW-1', 'Shadow Lamp', 'en', 'Test', 9900, 'USD',
                     NULL, 'shopify', 'approved', ?, ?, NULL, ?, ?)`,
        ).bind(branchProdId, org.id, branchRoom.id, ownerId, nowIso, nowIso, nowIso),
      ]);

      const shadowSync = await reqJson<{
        shadow_mode: boolean;
        external_mutated: boolean;
        sync_receipt_sha256: string;
        phases: { commit: { status: string } };
      }>(
        onEnv,
        "POST",
        `/orgs/${org.id}/rooms/${branchRoom.id}/commerce/products/${branchProdId}/sync-live`,
        { token: ownerToken, body: {} },
      );
      expect(shadowSync.status).toBe(200);
      expect(shadowSync.data.shadow_mode).toBe(true);
      expect(shadowSync.data.external_mutated).toBe(false);
      expect(shadowSync.data.sync_receipt_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(shadowSync.data.phases.commit.status).toBe("shadow_intercepted");

      // Shadow product MUST remain 'approved' (not mutated to 'published') and shadow log recorded
      const shadowProdRow = await env.DB.prepare(
        `SELECT publish_status FROM w4_commerce_products WHERE id = ?`,
      )
        .bind(branchProdId)
        .first<{ publish_status: string }>();
      expect(shadowProdRow?.publish_status).toBe("approved");

      const branchRow = await env.DB.prepare(
        `SELECT shadow_outbound_log_json FROM v10_room_branches WHERE id = ?`,
      )
        .bind(branchId)
        .first<{ shadow_outbound_log_json: string }>();
      expect(JSON.parse(branchRow!.shadow_outbound_log_json)).toHaveLength(1);

      // Live room sync succeeds with deterministic 2-phase receipt and commits published state
      const liveSync = await reqJson<{
        synced: boolean;
        shadow_mode: boolean;
        external_mutated: boolean;
        delivery_mode: string;
        sync_receipt_sha256: string;
        phases: { prepare: { status: string }; commit: { status: string } };
        product: { publish_status: string };
      }>(onEnv, "POST", `${base}/commerce/products/${prodId}/sync-live`, {
        token: ownerToken,
        body: { connector_id: connectorId },
      });
      expect(liveSync.status).toBe(200);
      expect(liveSync.data.synced).toBe(true);
      expect(liveSync.data.shadow_mode).toBe(false);
      expect(liveSync.data.external_mutated).toBe(false);
      expect(liveSync.data.delivery_mode).toBe("recorded_local");
      expect(liveSync.data.sync_receipt_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(liveSync.data.phases.prepare.status).toBe("verified");
      expect(liveSync.data.phases.commit.status).toBe("committed");
      expect(liveSync.data.product.publish_status).toBe("published");
    });
  });

  describe("2. Creator Live Stage v2 — Lossless Fountain Parser/Exporter & ms SRT/WebVTT", () => {
    it("imports .fountain, exports lossless round-trip .fountain, and renders frame-accurate ms SRT & WebVTT with track filters", async () => {
      const { org, room, ownerToken } = await setupRoomFixture("H3 Creator Fountain");
      const onEnv = v10Env();
      const base = `/orgs/${org.id}/rooms/${room.id}`;

      const sampleFountain = [
        "Title: Hyperion Launch Film",
        "Author: Studio Kumiro",
        "",
        "INT. HYPERION STUDIO - NIGHT",
        "",
        "[[t:0-1200]]",
        "Soft neon light sweeps across a glass console.",
        "",
        "[[t:1200-4500]]",
        "ALICE",
        "(whispering)",
        "Every agent is synchronized. Go live.",
        "",
        "[[broll: Wide drone shot over glowing skyline]] [[t:4500-7850]]",
        "",
        "[[sfx: Deep sub-bass drop]] [[t:7850-8425]]",
        "",
        "EXT. TOKYO SKYLINE - DAWN",
        "",
        "[[caption: Kumiro V10 — Autonomous Agentic OS]] [[t:8425-12000]]",
        "",
        "BOB (V.O.)",
        "Welcome to the future of room orchestration. [[t:12000-15375]]",
      ].join("\n");

      const imported = await reqJson<{
        cues_count: number;
        total_duration_ms: number;
        cues: Array<{
          cue_index: number;
          scene_heading: string;
          character_name: string;
          parenthetical: string;
          track: ScreenplayTrack;
          start_ms: number;
          end_ms: number;
          body_text: string;
        }>;
      }>(onEnv, "POST", `${base}/creator/screenplay/import-fountain`, {
        token: ownerToken,
        body: {
          title: "Hyperion Launch Film",
          fountain_text: sampleFountain,
        },
      });
      expect(imported.status).toBe(201);
      expect(imported.data.cues_count).toBe(6);
      expect(imported.data.total_duration_ms).toBe(15375);

      const tracks = imported.data.cues.map((q) => q.track);
      expect(tracks).toEqual(["action", "dialogue", "broll", "sfx", "caption", "dialogue"]);
      expect(imported.data.cues[1]).toMatchObject({
        scene_heading: "INT. HYPERION STUDIO - NIGHT",
        character_name: "ALICE",
        parenthetical: "(whispering)",
        start_ms: 1200,
        end_ms: 4500,
        body_text: "Every agent is synchronized. Go live.",
      });
      expect(imported.data.cues[5]).toMatchObject({
        scene_heading: "EXT. TOKYO SKYLINE - DAWN",
        character_name: "BOB (V.O.)",
        start_ms: 12000,
        end_ms: 15375,
      });

      // Export lossless .fountain
      const exportedRes = await reqRaw(onEnv, "GET", `${base}/creator/screenplay/export.fountain`, {
        token: ownerToken,
      });
      expect(exportedRes.status).toBe(200);
      expect(exportedRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      const exportedFountain = await exportedRes.text();
      expect(exportedFountain).toContain("INT. HYPERION STUDIO - NIGHT");
      expect(exportedFountain).toContain("[[t:1200-4500]]");
      expect(exportedFountain).toContain("[[broll: Wide drone shot over glowing skyline]]");
      expect(exportedFountain).toContain("[[sfx: Deep sub-bass drop]]");

      // Re-import exported .fountain and assert 100% lossless round-trip parity
      const roundtrip = await reqJson<{ cues: typeof imported.data.cues }>(
        onEnv,
        "POST",
        `${base}/creator/screenplay/import-fountain`,
        {
          token: ownerToken,
          body: {
            script_slug: "roundtrip",
            fountain_text: exportedFountain,
          },
        },
      );
      expect(roundtrip.status).toBe(201);
      const stripIds = (list: typeof imported.data.cues) =>
        list.map((q) => ({
          cue_index: q.cue_index,
          scene_heading: q.scene_heading,
          character_name: q.character_name,
          parenthetical: q.parenthetical,
          track: q.track,
          start_ms: q.start_ms,
          end_ms: q.end_ms,
          body_text: q.body_text,
        }));
      expect(stripIds(roundtrip.data.cues)).toEqual(stripIds(imported.data.cues));

      // Also verify pure parser/exporter round-trip deterministically
      const pureRe = parseFountainToCues(exportCuesToFountain(imported.data.cues));
      expect(pureRe.ok).toBe(true);
      if (pureRe.ok) {
        expect(pureRe.cues).toEqual(stripIds(imported.data.cues));
      }

      // Export millisecond SRT (all tracks)
      const srtRes = await reqRaw(onEnv, "GET", `${base}/creator/screenplay/timeline.srt`, {
        token: ownerToken,
      });
      expect(srtRes.status).toBe(200);
      const srtText = await srtRes.text();
      expect(srtText).toContain("00:00:01,200 --> 00:00:04,500");
      expect(srtText).toContain("ALICE: Every agent is synchronized. Go live.");
      expect(srtText).toContain("00:00:04,500 --> 00:00:07,850\n[BROLL] Wide drone shot");
      expect(srtText).toContain("00:00:07,850 --> 00:00:08,425\n[SFX] Deep sub-bass drop");
      expect(srtText).toContain("00:00:12,000 --> 00:00:15,375");

      // Export millisecond WebVTT with ?track=dialogue filter
      const vttDialogueRes = await reqRaw(
        onEnv,
        "GET",
        `${base}/creator/screenplay/timeline.vtt?track=dialogue`,
        { token: ownerToken },
      );
      expect(vttDialogueRes.status).toBe(200);
      expect(vttDialogueRes.headers.get("content-type")).toBe("text/vtt; charset=utf-8");
      const vttDialogue = await vttDialogueRes.text();
      expect(vttDialogue.startsWith("WEBVTT\n\n")).toBe(true);
      expect(vttDialogue).toContain("00:00:01.200 --> 00:00:04.500");
      expect(vttDialogue).toContain("00:00:12.000 --> 00:00:15.375");
      expect(vttDialogue).not.toContain("[BROLL]");
      expect(vttDialogue).not.toContain("[SFX]");

      // Export WebVTT with ?track=broll filter
      const vttBrollRes = await reqRaw(
        onEnv,
        "GET",
        `${base}/creator/screenplay/timeline.vtt?track=broll`,
        { token: ownerToken },
      );
      expect(vttBrollRes.status).toBe(200);
      const vttBroll = await vttBrollRes.text();
      expect(vttBroll).toContain("00:00:04.500 --> 00:00:07.850");
      expect(vttBroll).toContain("[BROLL] Wide drone shot");
      expect(vttBroll).not.toContain("ALICE:");

      // Reject inverted timing directive
      const badTiming = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `${base}/creator/screenplay/import-fountain`,
        {
          token: ownerToken,
          body: { fountain_text: "[[t:5000-2000]]\nBroken cue." },
        },
      );
      expect(badTiming.status).toBe(400);
      expect(badTiming.data.error.code).toBe("INVALID_FOUNTAIN");
    });
  });

  describe("3. Bidirectional Spatial Design Pin -> TaskDO Bridge", () => {
    it("creates real TaskDO tasks from Figma pins & artifact comments, validates coordinates/assignee, and auto-resolves pins on task completion", async () => {
      const { store, org, room, ownerId, ownerToken, emp, reviewer } =
        await setupRoomFixture("H3 Spatial Pins");
      const outsider = await hire(store, org.id, "Outsider Agent");
      const onEnv = v10Env();
      const base = `/orgs/${org.id}/rooms/${room.id}`;
      const nowIso = new Date().toISOString();

      // Seed Figma spatial pin
      const figmaPinId = "v9fp_aaaabbbbccccddddeeeeffff11112222";
      await env.DB.prepare(
        `INSERT INTO v9_figma_frame_pins (
           id, org_id, room_id, frame_name, figma_node_id, x_pct, y_pct,
           comment, assignee_agent, status, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'Checkout Hero', '12:48', 42.5, 68.25,
                   'Increase CTA button contrast to WCAG AAA', 'Claude Code', 'open', ?, ?, ?)`,
      )
        .bind(figmaPinId, org.id, room.id, ownerId, nowIso, nowIso)
        .run();

      // Reject out-of-range coordinates (x_pct > 100)
      const badCoords = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `${base}/pins/${figmaPinId}/create-task`,
        {
          token: ownerToken,
          body: { x_pct: 105, y_pct: 20 },
        },
      );
      expect(badCoords.status).toBe(400);
      expect(badCoords.data.error.code).toBe("INVALID_INPUT");

      // Reject non-room-member employee assignee
      const badAssignee = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `${base}/pins/${figmaPinId}/create-task`,
        {
          token: ownerToken,
          body: { assignee_employee_id: outsider.id },
        },
      );
      expect(badAssignee.status).toBe(404);

      // Create TaskDO task from Figma pin with valid active room employee assignee
      const createdFigmaTask = await reqJson<{
        task_id: string;
        task_state: string;
        pin_task: {
          id: string;
          pin_source: string;
          pin_id: string;
          x_pct: number;
          y_pct: number;
          width_pct: number;
          height_pct: number;
          assignee_employee_id: string;
          status: string;
        };
      }>(onEnv, "POST", `${base}/pins/${figmaPinId}/create-task`, {
        token: ownerToken,
        body: {
          title: "Fix Checkout Hero CTA contrast",
          width_pct: 12.5,
          height_pct: 6.0,
          timestamp_ms: 2400,
          assignee_employee_id: emp.id,
        },
      });
      expect(createdFigmaTask.status).toBe(201);
      expect(createdFigmaTask.data.task_id).toMatch(/^task_/);
      expect(createdFigmaTask.data.task_state).toBe("QUEUED");
      expect(createdFigmaTask.data.pin_task.pin_source).toBe("figma");
      expect(createdFigmaTask.data.pin_task.x_pct).toBe(42.5);
      expect(createdFigmaTask.data.pin_task.y_pct).toBe(68.25);
      expect(createdFigmaTask.data.pin_task.width_pct).toBe(12.5);
      expect(createdFigmaTask.data.pin_task.assignee_employee_id).toBe(emp.id);
      expect(createdFigmaTask.data.pin_task.status).toBe("open");

      // Duplicate create-task on same pin rejected (409)
      const dupPin = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `${base}/pins/${figmaPinId}/create-task`,
        { token: ownerToken, body: {} },
      );
      expect(dupPin.status).toBe(409);
      expect(dupPin.data.error.code).toBe("PIN_TASK_ALREADY_EXISTS");

      // Sync BEFORE task completion -> remains open
      const syncBefore = await reqJson<{ resolved: boolean; task_state: string }>(
        onEnv,
        "POST",
        `${base}/pins/${figmaPinId}/sync-status`,
        { token: ownerToken, body: {} },
      );
      expect(syncBefore.status).toBe(200);
      expect(syncBefore.data.resolved).toBe(false);
      expect(syncBefore.data.task_state).toBe("QUEUED");

      // Drive real TaskDO state machine to COMPLETED
      await driveTaskToCompleted(
        org.id,
        room.id,
        ownerId,
        emp.id,
        reviewer.id,
        createdFigmaTask.data.task_id,
      );

      // Sync AFTER task completion -> auto-resolves BOTH v10_spatial_pin_tasks AND v9_figma_frame_pins!
      const syncAfter = await reqJson<{
        resolved: boolean;
        task_state: string;
        pin_task: { status: string; resolved_at: string | null };
      }>(onEnv, "POST", `${base}/pins/${figmaPinId}/sync-status`, {
        token: ownerToken,
        body: {},
      });
      expect(syncAfter.status).toBe(200);
      expect(syncAfter.data.resolved).toBe(true);
      expect(syncAfter.data.task_state).toBe("COMPLETED");
      expect(syncAfter.data.pin_task.status).toBe("resolved");
      expect(syncAfter.data.pin_task.resolved_at).toBeTruthy();

      const figmaAfter = await env.DB.prepare(`SELECT status FROM v9_figma_frame_pins WHERE id = ?`)
        .bind(figmaPinId)
        .first<{ status: string }>();
      expect(figmaAfter?.status).toBe("resolved");

      // Also test w3_artifact_comments ('artifact' pin_source) auto-resolve!
      const richArtId = "rart_11112222333344445555666677778888";
      const commentPinId = "acmt_11112222333344445555666677778888";
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO w3_rich_artifacts (
             id, org_id, room_id, kind, title, content_json, mime_type,
             created_by_type, created_by_id, created_at, updated_at
           ) VALUES (?, ?, ?, 'canvas', 'Landing Mock', '{}', 'image/png', 'human', ?, ?, ?)`,
        ).bind(richArtId, org.id, room.id, ownerId, nowIso, nowIso),
        env.DB.prepare(
          `INSERT INTO w3_artifact_comments (
             id, artifact_id, org_id, room_id, anchor_kind, anchor_ref, body,
             resolved, author_type, author_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'pin', 'pin:18.5,77.2', 'Fix mobile spacing on hero card',
                     0, 'human', ?, ?, ?)`,
        ).bind(commentPinId, richArtId, org.id, room.id, ownerId, nowIso, nowIso),
      ]);

      const createdArtTask = await reqJson<{
        task_id: string;
        pin_task: { pin_source: string; x_pct: number; y_pct: number };
      }>(onEnv, "POST", `${base}/pins/${commentPinId}/create-task`, {
        token: ownerToken,
        body: {},
      });
      expect(createdArtTask.status).toBe(201);
      expect(createdArtTask.data.pin_task.pin_source).toBe("artifact");
      expect(createdArtTask.data.pin_task.x_pct).toBe(18.5);
      expect(createdArtTask.data.pin_task.y_pct).toBe(77.2);

      await driveTaskToCompleted(
        org.id,
        room.id,
        ownerId,
        emp.id,
        reviewer.id,
        createdArtTask.data.task_id,
      );
      const syncArt = await reqJson<{ resolved: boolean }>(
        onEnv,
        "POST",
        `${base}/pins/${commentPinId}/sync-status`,
        { token: ownerToken, body: {} },
      );
      expect(syncArt.status).toBe(200);
      expect(syncArt.data.resolved).toBe(true);

      const commentAfter = await env.DB.prepare(
        `SELECT resolved FROM w3_artifact_comments WHERE id = ?`,
      )
        .bind(commentPinId)
        .first<{ resolved: number }>();
      expect(commentAfter?.resolved).toBe(1);

      // GET /pins/tasks lists both resolved pin tasks
      const listRes = await reqJson<{ pin_tasks: Array<{ pin_id: string; status: string }> }>(
        onEnv,
        "GET",
        `${base}/pins/tasks?status=resolved`,
        { token: ownerToken },
      );
      expect(listRes.status).toBe(200);
      expect(listRes.data.pin_tasks).toHaveLength(2);
    });
  });

  describe("4. Localization Pack Ops — ICU MessageFormat AST Validator, KG Glossary & Human-Gated Export", () => {
    it("detects unbalanced braces, placeholder parity mismatches, missing plural/select other branches, char budget overflow, and KG glossary violations, and gates approval/export", async () => {
      // Quick unit checks on ICU AST parser (including English contractions vs escaped quotes)
      const contractionAst = parseIcuMessageAst(
        "It's {count, plural, one {# item} other {# items}} for {user}",
      );
      expect(contractionAst.issues).toEqual([]);
      expect([...contractionAst.variables].sort()).toEqual(["count", "user"]);

      const nestedAst = parseIcuMessageAst(
        "{gender, select, female {{count, plural, one {She owns # item} other {She owns # items}}} other {They own {count} items}}",
      );
      expect(nestedAst.issues).toEqual([]);
      expect([...nestedAst.variables].sort()).toEqual(["count", "gender"]);

      const { org, room, ownerId, ownerToken, emp, empToken } =
        await setupRoomFixture("H3 Localization ICU");
      // Notice W4_PACKS_ENGINE_ENABLED is "0" in v10Env() — proving Localization Pack Ops
      // works independently under V10_LIVE_DOMAIN_WORKFLOWS_ENABLED="1"!
      const onEnv = v10Env({ W4_PACKS_ENGINE_ENABLED: "0" });
      const base = `/orgs/${org.id}/rooms/${room.id}/pack-ops/localization`;
      const nowIso = new Date().toISOString();

      // Seed active KG glossary nodes (room + org scope)
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO v10_kg_nodes (
             id, org_id, room_id, scope_level, kind, key_slug, title, content,
             attributes_json, status, valid_from, created_by_type, created_by_id, created_at, updated_at
           ) VALUES (?, ?, ?, 'room', 'glossary', 'term-workspace', 'Workspace',
                     'Canonical UI term for Workspace', ?, 'active', ?, 'human', ?, ?, ?)`,
        ).bind(
          "v10kg_gloss_workspace",
          org.id,
          room.id,
          JSON.stringify({
            source_term: "Workspace",
            translations: { vi: "Không gian làm việc", ja: "ワークスペース" },
          }),
          nowIso,
          ownerId,
          nowIso,
          nowIso,
        ),
        env.DB.prepare(
          `INSERT INTO v10_kg_nodes (
             id, org_id, room_id, scope_level, kind, key_slug, title, content,
             attributes_json, status, valid_from, created_by_type, created_by_id, created_at, updated_at
           ) VALUES (?, ?, NULL, 'org', 'glossary', 'brand-kumiro', 'Kumiro',
                     'Brand name — do not translate', ?, 'active', ?, 'human', ?, ?, ?)`,
        ).bind(
          "v10kg_gloss_kumiro",
          org.id,
          JSON.stringify({ source_term: "Kumiro", do_not_translate: true }),
          nowIso,
          ownerId,
          nowIso,
          nowIso,
        ),
      ]);

      // 1) Invalid run exercising every single validator rule
      const invalidRes = await reqJson<{
        run_id: string;
        valid: boolean;
        glossary_hits: number;
        issues: Array<{ key: string; code: string; message: string }>;
      }>(onEnv, "POST", `${base}/icu-validate`, {
        token: ownerToken,
        body: {
          source_locale: "en",
          target_locale: "vi",
          entries: [
            {
              key: "unbalanced_open",
              source: "Hello {name}",
              translation: "Xin chào {name",
            },
            {
              key: "unbalanced_close",
              source: "Hello {name}",
              translation: "Xin chào {name}}",
            },
            {
              key: "placeholder_mismatch",
              source: "Hi {name}, {count} updates",
              translation: "Chào {name}, {total} cập nhật",
            },
            {
              key: "missing_plural_other",
              source: "{count, plural, one {# file} other {# files}}",
              translation: "{count, plural, one {# tệp}}",
            },
            {
              key: "missing_select_other",
              source: "{gender, select, male {He} female {She} other {They}}",
              translation: "{gender, select, male {Anh ấy} female {Cô ấy}}",
            },
            {
              key: "budget_overflow",
              source: "Save",
              translation: "Lưu tất cả thay đổi ngay lập tức",
              max_chars: 12,
            },
            {
              key: "glossary_violation",
              source: "Open your Kumiro Workspace",
              translation: "Mở Phòng làm việc Kumiro của bạn",
            },
          ],
        },
      });
      expect(invalidRes.status).toBe(200);
      expect(invalidRes.data.valid).toBe(false);
      // "Kumiro" matched while "Workspace" violated!
      expect(invalidRes.data.glossary_hits).toBe(1);

      const issueCodesByKey = new Map<string, string[]>();
      for (const issue of invalidRes.data.issues) {
        const list = issueCodesByKey.get(issue.key) ?? [];
        list.push(issue.code);
        issueCodesByKey.set(issue.key, list);
      }
      expect(issueCodesByKey.get("unbalanced_open")).toContain("UNBALANCED_BRACES");
      expect(issueCodesByKey.get("unbalanced_close")).toContain("UNBALANCED_BRACES");
      expect(issueCodesByKey.get("placeholder_mismatch")).toContain("MISSING_PLACEHOLDER");
      expect(issueCodesByKey.get("placeholder_mismatch")).toContain("UNEXPECTED_PLACEHOLDER");
      expect(issueCodesByKey.get("missing_plural_other")).toContain("MISSING_ICU_OTHER_BRANCH");
      expect(issueCodesByKey.get("missing_select_other")).toContain("MISSING_ICU_OTHER_BRANCH");
      expect(issueCodesByKey.get("budget_overflow")).toContain("CHAR_BUDGET_EXCEEDED");
      expect(issueCodesByKey.get("glossary_violation")).toContain("GLOSSARY_TERM_VIOLATION");

      // Approving an invalid run fails closed (409 INVALID_LOCALIZATION_RUN)
      const approveInvalid = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `${base}/runs/${invalidRes.data.run_id}/approve`,
        { token: ownerToken, body: {} },
      );
      expect(approveInvalid.status).toBe(409);
      expect(approveInvalid.data.error.code).toBe("INVALID_LOCALIZATION_RUN");

      // Exporting unapproved invalid run fails closed (409 APPROVAL_REQUIRED)
      const exportInvalid = await reqJson<{ error: { code: string } }>(
        onEnv,
        "GET",
        `${base}/runs/${invalidRes.data.run_id}/export`,
        { token: ownerToken },
      );
      expect(exportInvalid.status).toBe(409);
      expect(exportInvalid.data.error.code).toBe("APPROVAL_REQUIRED");

      // 2) Valid run with glossary hits, plural + select + char budget compliance
      const validRes = await reqJson<{
        run_id: string;
        valid: boolean;
        glossary_hits: number;
        issues: unknown[];
      }>(onEnv, "POST", `${base}/icu-validate`, {
        token: ownerToken,
        body: {
          source_locale: "en",
          target_locale: "vi",
          entries: [
            {
              key: "workspace_welcome",
              source: "Welcome to your Kumiro Workspace, {name}!",
              translation: "Chào mừng đến với Không gian làm việc Kumiro, {name}!",
              max_chars: 80,
            },
            {
              key: "items_count",
              source: "{count, plural, one {# task in Workspace} other {# tasks in Workspace}}",
              translation:
                "{count, plural, one {# tác vụ trong Không gian làm việc} other {# tác vụ trong Không gian làm việc}}",
            },
            {
              key: "actor_pronoun",
              source: "{gender, select, female {She approved} other {They approved}}",
              translation: "{gender, select, female {Cô ấy đã duyệt} other {Họ đã duyệt}}",
            },
          ],
        },
      });
      expect(validRes.status).toBe(200);
      expect(validRes.data.valid).toBe(true);
      expect(validRes.data.issues).toEqual([]);
      // Kumiro (1) + Workspace in welcome (1) + Workspace in items_count (1) = 3 glossary hits
      expect(validRes.data.glossary_hits).toBe(3);

      // Export BEFORE approval fails closed with 409 APPROVAL_REQUIRED
      const exportBeforeApprove = await reqJson<{ error: { code: string } }>(
        onEnv,
        "GET",
        `${base}/runs/${validRes.data.run_id}/export`,
        { token: ownerToken },
      );
      expect(exportBeforeApprove.status).toBe(409);
      expect(exportBeforeApprove.data.error.code).toBe("APPROVAL_REQUIRED");

      // Employee (non-human) CANNOT approve localization release (403 FORBIDDEN)
      const empApprove = await reqJson<{ error: { code: string } }>(
        onEnv,
        "POST",
        `${base}/runs/${validRes.data.run_id}/approve`,
        { token: empToken, employeeId: emp.id, body: {} },
      );
      expect(empApprove.status).toBe(403);
      expect(empApprove.data.error.code).toBe("FORBIDDEN");

      // Human owner approves localization run
      const humanApprove = await reqJson<{
        run: { approval_status: string; approved_by: string };
      }>(onEnv, "POST", `${base}/runs/${validRes.data.run_id}/approve`, {
        token: ownerToken,
        body: {},
      });
      expect(humanApprove.status).toBe(200);
      expect(humanApprove.data.run.approval_status).toBe("approved");
      expect(humanApprove.data.run.approved_by).toBe(ownerId);

      // Export AFTER approval returns clean key-value locale JSON with Content-Disposition: attachment
      const exportRes = await reqRaw(onEnv, "GET", `${base}/runs/${validRes.data.run_id}/export`, {
        token: ownerToken,
      });
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(exportRes.headers.get("content-disposition")).toContain("attachment; filename=");
      const exportedBundle = (await exportRes.json()) as Record<string, string>;
      expect(exportedBundle).toEqual({
        workspace_welcome: "Chào mừng đến với Không gian làm việc Kumiro, {name}!",
        items_count:
          "{count, plural, one {# tác vụ trong Không gian làm việc} other {# tác vụ trong Không gian làm việc}}",
        actor_pronoun: "{gender, select, female {Cô ấy đã duyệt} other {Họ đã duyệt}}",
      });
    });
  });

  describe("5. Cross-Org Tenant Isolation & Auto-Triage Controls", () => {
    it("respects auto_triage_tasks=false, non-triage topics, refunds/create triage, and isolates org tenants", async () => {
      const studioA = await setupRoomFixture("H3 Tenant A");
      const studioB = await setupRoomFixture("H3 Tenant B");
      const onEnv = v10Env();
      const baseA = `/orgs/${studioA.org.id}/rooms/${studioA.room.id}`;

      const secret = "shpss_refunds_and_triage_1234";
      const connRes = await reqJson<{ connector: { id: string } }>(
        onEnv,
        "POST",
        `${baseA}/commerce/connectors`,
        {
          token: studioA.ownerToken,
          body: {
            provider: "shopify",
            shop_domain: "https://tenant-a.myshopify.com",
            signing_secret: secret,
            auto_triage_tasks: true,
          },
        },
      );
      expect(connRes.status).toBe(201);
      const connId = connRes.data.connector.id;

      // refunds/create spawns a triage task
      const refundBody = JSON.stringify({ id: "ref_501", amount: "45.00", currency: "USD" });
      const refundSig = await hmacSha256Base64(secret, refundBody);
      const refundWh = await reqJson<{ accepted: boolean; spawned_task_id: string | null }>(
        onEnv,
        "POST",
        `/v1/commerce/webhooks/shopify/${connId}`,
        {
          rawBody: refundBody,
          headers: {
            "x-shopify-hmac-sha256": refundSig,
            "x-shopify-topic": "refunds/create",
          },
        },
      );
      expect(refundWh.status).toBe(200);
      expect(refundWh.data.accepted).toBe(true);
      expect(refundWh.data.spawned_task_id).toMatch(/^task_/);

      // Non-triage topic (products/update) accepted without spawning task
      const nonTriageBody = JSON.stringify({ id: "prod_update_9", title: "Updated Lamp" });
      const nonTriageSig = await hmacSha256Base64(secret, nonTriageBody);
      const nonTriageWh = await reqJson<{ accepted: boolean; spawned_task_id: string | null }>(
        onEnv,
        "POST",
        `/v1/commerce/webhooks/shopify/${connId}`,
        {
          rawBody: nonTriageBody,
          headers: {
            "x-shopify-hmac-sha256": nonTriageSig,
            "x-shopify-topic": "products/update",
          },
        },
      );
      expect(nonTriageWh.status).toBe(200);
      expect(nonTriageWh.data.accepted).toBe(true);
      expect(nonTriageWh.data.spawned_task_id).toBeNull();

      // Disable auto_triage_tasks -> even orders/create spawns no task
      await reqJson(onEnv, "PATCH", `${baseA}/commerce/connectors/${connId}`, {
        token: studioA.ownerToken,
        body: { auto_triage_tasks: false },
      });
      const quietOrderBody = JSON.stringify({ id: "ord_quiet_99", total_price: "25.00" });
      const quietOrderSig = await hmacSha256Base64(secret, quietOrderBody);
      const quietWh = await reqJson<{ accepted: boolean; spawned_task_id: string | null }>(
        onEnv,
        "POST",
        `/v1/commerce/webhooks/shopify/${connId}`,
        {
          rawBody: quietOrderBody,
          headers: {
            "x-shopify-hmac-sha256": quietOrderSig,
            "x-shopify-topic": "orders/create",
          },
        },
      );
      expect(quietWh.status).toBe(200);
      expect(quietWh.data.accepted).toBe(true);
      expect(quietWh.data.spawned_task_id).toBeNull();

      // Cross-org isolation: Org B owner cannot read Org A's connectors, screenplays, pins, or localization runs
      for (const path of [
        `${baseA}/commerce/connectors`,
        `${baseA}/creator/screenplay/export.fountain`,
        `${baseA}/pins/tasks`,
        `${baseA}/pack-ops/localization/runs`,
      ]) {
        const res = await reqRaw(onEnv, "GET", path, { token: studioB.ownerToken });
        expect([401, 403, 404], `cross-org GET ${path}`).toContain(res.status);
      }

      // Cross-tenant ID probing from Org B's own room cannot delete Org A's connector
      const crossDel = await reqRaw(
        onEnv,
        "DELETE",
        `/orgs/${studioB.org.id}/rooms/${studioB.room.id}/commerce/connectors/${connId}`,
        { token: studioB.ownerToken },
      );
      expect(crossDel.status).toBe(404);
    });
  });

  describe("6. R2 Audit Remediations (H3-A)", () => {
    it("[R2-HIGH-1] derives webhook dedupe keys solely from signed data and prefers signed payload topic over unsigned headers", async () => {
      const { org, room, ownerToken } = await setupRoomFixture("H3 R2-HIGH-1");
      const onEnv = v10Env();
      const base = `/orgs/${org.id}/rooms/${room.id}`;

      const shopifySecret = ["shopify_r2", "high1_secret_01"].join("_");
      const tiktokSecret = ["tiktok_r2", "high1_secret_02"].join("_");
      const stripeSecret = ["whsec", "r2_high1_secret_03"].join("_");

      const createConn = async (provider: string, shopDomain: string, secret: string) => {
        const res = await reqJson<{ connector: { id: string } }>(
          onEnv,
          "POST",
          `${base}/commerce/connectors`,
          {
            token: ownerToken,
            body: {
              provider,
              shop_domain: shopDomain,
              signing_secret: secret,
              auto_triage_tasks: true,
            },
          },
        );
        expect(res.status).toBe(201);
        return res.data.connector.id;
      };

      const shopifyId = await createConn(
        "shopify",
        "https://r2-high1.myshopify.com",
        shopifySecret,
      );
      const tiktokId = await createConn(
        "tiktok_shop",
        "https://tiktok-r2-high1.example.com",
        tiktokSecret,
      );
      const stripeId = await createConn(
        "stripe_commerce",
        "https://stripe-r2-high1.example.com",
        stripeSecret,
      );

      // 1) Shopify: rotating unsigned x-shopify-webhook-id / x-shopify-event-id MUST still deduplicate via sha256(rawBody)
      const shopifyOrderBody = JSON.stringify({
        id: "shp_rot_order_1",
        order_number: 5001,
        total_price: "89.00",
        currency: "USD",
      });
      const shopifyOrderSig = await hmacSha256Base64(shopifySecret, shopifyOrderBody);

      const shpFirst = await reqJson<{
        accepted: boolean;
        deduplicated: boolean;
        spawned_task_id: string | null;
      }>(onEnv, "POST", `/v1/commerce/webhooks/shopify/${shopifyId}`, {
        rawBody: shopifyOrderBody,
        headers: {
          "x-shopify-hmac-sha256": shopifyOrderSig,
          "x-shopify-topic": "orders/create",
          "x-shopify-webhook-id": "unsigned_wh_id_1",
        },
      });
      expect(shpFirst.status).toBe(200);
      expect(shpFirst.data.deduplicated).toBe(false);
      expect(shpFirst.data.spawned_task_id).toMatch(/^task_/);

      const shpRotatedReplay = await reqJson<{
        accepted: boolean;
        deduplicated: boolean;
        spawned_task_id: string | null;
      }>(onEnv, "POST", `/v1/commerce/webhooks/shopify/${shopifyId}`, {
        rawBody: shopifyOrderBody,
        headers: {
          "x-shopify-hmac-sha256": shopifyOrderSig,
          "x-shopify-topic": "orders/create",
          "x-shopify-webhook-id": "unsigned_wh_id_ROTATED_2",
          "x-shopify-event-id": "unsigned_ev_id_ROTATED_2",
        },
      });
      expect(shpRotatedReplay.status).toBe(200);
      expect(shpRotatedReplay.data.deduplicated).toBe(true);
      expect(shpRotatedReplay.data.spawned_task_id).toBe(shpFirst.data.spawned_task_id);

      const shpRow = await env.DB.prepare(
        `SELECT external_event_id FROM v10_commerce_webhook_events WHERE connector_id = ?`,
      )
        .bind(shopifyId)
        .all<{ external_event_id: string }>();
      expect(shpRow.results).toHaveLength(1);
      expect(shpRow.results[0]?.external_event_id).toMatch(/^sha256:[0-9a-f]{64}$/);

      // 2) Shopify: forged unsigned X-Shopify-Topic header cannot override signed payload.topic
      const shopifySignedTopicBody = JSON.stringify({
        id: "shp_prod_99",
        topic: "products/update",
        title: "Non-triage product edit",
      });
      const shopifySignedTopicSig = await hmacSha256Base64(shopifySecret, shopifySignedTopicBody);
      const shpForgedTopic = await reqJson<{
        accepted: boolean;
        topic: string;
        spawned_task_id: string | null;
      }>(onEnv, "POST", `/v1/commerce/webhooks/shopify/${shopifyId}`, {
        rawBody: shopifySignedTopicBody,
        headers: {
          "x-shopify-hmac-sha256": shopifySignedTopicSig,
          "x-shopify-topic": "orders/create",
        },
      });
      expect(shpForgedTopic.status).toBe(200);
      expect(shpForgedTopic.data.topic).toBe("products/update");
      expect(shpForgedTopic.data.spawned_task_id).toBeNull();

      // 3) TikTok Shop: forged X-TikTok-Topic cannot override signed payload.topic, and rotating X-TikTok-Event-Id deduplicates
      const nowSec = Math.floor(Date.now() / 1000);
      const tiktokSignedBody = JSON.stringify({
        tts_notification_id: "tt_signed_notif_77",
        topic: "products/update",
        sku: "SKU-TT-77",
      });
      const tiktokSig = await hmacSha256Hex(tiktokSecret, `${nowSec}.${tiktokSignedBody}`);
      const ttFirst = await reqJson<{
        deduplicated: boolean;
        topic: string;
        spawned_task_id: string | null;
      }>(onEnv, "POST", `/v1/commerce/webhooks/tiktok_shop/${tiktokId}`, {
        rawBody: tiktokSignedBody,
        headers: {
          "x-tiktok-timestamp": String(nowSec),
          "x-tiktok-signature": tiktokSig,
          "x-tiktok-topic": "orders/create",
          "x-tiktok-event-id": "unsigned_tt_1",
        },
      });
      expect(ttFirst.status).toBe(200);
      expect(ttFirst.data.deduplicated).toBe(false);
      expect(ttFirst.data.topic).toBe("products/update");
      expect(ttFirst.data.spawned_task_id).toBeNull();

      const ttRotated = await reqJson<{
        deduplicated: boolean;
        topic: string;
        spawned_task_id: string | null;
      }>(onEnv, "POST", `/v1/commerce/webhooks/tiktok_shop/${tiktokId}`, {
        rawBody: tiktokSignedBody,
        headers: {
          "x-tiktok-timestamp": String(nowSec),
          "x-tiktok-signature": tiktokSig,
          "x-tiktok-topic": "refunds/create",
          "x-tiktok-event-id": "unsigned_tt_ROTATED_99",
        },
      });
      expect(ttRotated.status).toBe(200);
      expect(ttRotated.data.deduplicated).toBe(true);
      expect(ttRotated.data.topic).toBe("products/update");
      expect(ttRotated.data.spawned_task_id).toBeNull();

      // 4) Stripe Commerce without payload.id: rotating unsigned x-stripe-event-id falls back to sha256(rawBody) and deduplicates
      const stripeNoIdBody = JSON.stringify({
        type: "charge.dispute.created",
        data: { object: { amount: 4200, currency: "usd" } },
      });
      const stripeSigHex = await hmacSha256Hex(stripeSecret, `${nowSec}.${stripeNoIdBody}`);
      const stripeFirst = await reqJson<{
        deduplicated: boolean;
        spawned_task_id: string | null;
      }>(onEnv, "POST", `/v1/commerce/webhooks/stripe_commerce/${stripeId}`, {
        rawBody: stripeNoIdBody,
        headers: {
          "stripe-signature": `t=${nowSec},v1=${stripeSigHex}`,
          "x-stripe-event-id": "unsigned_stripe_1",
        },
      });
      expect(stripeFirst.status).toBe(200);
      expect(stripeFirst.data.deduplicated).toBe(false);
      expect(stripeFirst.data.spawned_task_id).toMatch(/^task_/);

      const stripeRotated = await reqJson<{
        deduplicated: boolean;
        spawned_task_id: string | null;
      }>(onEnv, "POST", `/v1/commerce/webhooks/stripe_commerce/${stripeId}`, {
        rawBody: stripeNoIdBody,
        headers: {
          "stripe-signature": `t=${nowSec},v1=${stripeSigHex}`,
          "x-stripe-event-id": "unsigned_stripe_ROTATED_2",
        },
      });
      expect(stripeRotated.status).toBe(200);
      expect(stripeRotated.data.deduplicated).toBe(true);
      expect(stripeRotated.data.spawned_task_id).toBe(stripeFirst.data.spawned_task_id);
    });

    it("[R2-HIGH-2] parses adversarial track directive lines in linear O(N) time without ReDoS", () => {
      const pathologicalCases: Array<{ line: string; expectedOk: boolean }> = [
        { line: `[[broll:${" ".repeat(50_000)}`, expectedOk: true },
        { line: `[[sfx:${" ".repeat(50_000)}]`, expectedOk: true },
        { line: `[[caption:${" ".repeat(50_000)}]]`, expectedOk: false },
        { line: `[[${" ".repeat(50_000)}]]`, expectedOk: true },
      ];

      const started = performance.now();
      for (const tc of pathologicalCases) {
        const res = parseFountainToCues(tc.line);
        expect(res.ok).toBe(tc.expectedOk);
      }
      const elapsedMs = performance.now() - started;
      expect(elapsedMs).toBeLessThan(500);

      // Verify normal track directives still parse accurately with trimmed body text
      const valid = parseFountainToCues(
        [
          "[[  broll :   Drone reveal over neon bay   ]]",
          "",
          "[[SFX:   Thunder crack   ]]",
          "",
          "[[caption:   Chapter One   ]]",
        ].join("\n"),
      );
      expect(valid.ok).toBe(true);
      if (valid.ok) {
        expect(valid.cues.map((c) => ({ track: c.track, body: c.body_text }))).toEqual([
          { track: "broll", body: "Drone reveal over neon bay" },
          { track: "sfx", body: "Thunder crack" },
          { track: "caption", body: "Chapter One" },
        ]);
      }
    });

    it("[R2-HIGH-4] fails closed on sync-live when org DEKs or connector secrets are crypto-shredded and tombstones V10 tables on KMS shred", async () => {
      // Part A: Direct org DEK shred without connector tombstone still fails closed via decryptOrgEnvelopeV2
      const studioA = await setupRoomFixture("H3 R2-HIGH-4 Direct");
      const envA = v10Env({ V9_FINOPS_ROUTER_KMS_V2_ENABLED: "1" });
      const baseA = `/orgs/${studioA.org.id}/rooms/${studioA.room.id}`;
      const nowIso = new Date().toISOString();

      const connA = await reqJson<{ connector: { id: string } }>(
        envA,
        "POST",
        `${baseA}/commerce/connectors`,
        {
          token: studioA.ownerToken,
          body: {
            provider: "shopify",
            shop_domain: "https://shred-direct.myshopify.com",
            signing_secret: ["shpss", "direct_shred_secret_1"].join("_"),
            api_token: ["shpat", "direct_shred_token_1"].join("_"),
          },
        },
      );
      expect(connA.status).toBe(201);
      const connAId = connA.data.connector.id;

      const prodAId = "cpr_aaaa1111bbbb2222cccc3333dddd4444";
      await env.DB.prepare(
        `INSERT INTO w4_commerce_products (
           id, org_id, room_id, sku, title, locale, description, price_cents, currency,
           image_url, publish_channel, publish_status, approved_by, approved_at, published_at,
           created_at, updated_at
         ) VALUES (?, ?, ?, 'SKU-SHRED-A', 'Shred Guard Lamp', 'en', 'Test', 5900, 'USD',
                   NULL, 'shopify', 'approved', ?, ?, NULL, ?, ?)`,
      )
        .bind(prodAId, studioA.org.id, studioA.room.id, studioA.ownerId, nowIso, nowIso, nowIso)
        .run();

      // Shred ONLY v9_org_kms_deks while leaving v10_commerce_connectors row untouched (enc:v2:... & active)
      await env.DB.prepare(
        `UPDATE v9_org_kms_deks
         SET wrapped_dek_b64 = NULL, wrap_iv_b64 = NULL, status = 'shredded', shredded_at = ?
         WHERE org_id = ?`,
      )
        .bind(nowIso, studioA.org.id)
        .run();

      const syncDirectShred = await reqJson<{ error: { code: string } }>(
        envA,
        "POST",
        `${baseA}/commerce/products/${prodAId}/sync-live`,
        { token: studioA.ownerToken, body: { connector_id: connAId } },
      );
      expect(syncDirectShred.status).toBe(410);
      expect(syncDirectShred.data.error.code).toBe("KMS_ORG_CRYPTO_SHREDDED");

      const prodAAfter = await env.DB.prepare(
        `SELECT publish_status FROM w4_commerce_products WHERE id = ?`,
      )
        .bind(prodAId)
        .first<{ publish_status: string }>();
      expect(prodAAfter?.publish_status).toBe("approved");

      // Part B: End-to-end POST /orgs/:orgId/security/kms/shred tombstones BOTH v10_commerce_connectors & v10_siem_stream_sinks
      const studioB = await setupRoomFixture("H3 R2-HIGH-4 ShredRoute");
      const envB = v10Env({ V9_FINOPS_ROUTER_KMS_V2_ENABLED: "1" });
      const baseB = `/orgs/${studioB.org.id}/rooms/${studioB.room.id}`;

      const connB = await reqJson<{ connector: { id: string } }>(
        envB,
        "POST",
        `${baseB}/commerce/connectors`,
        {
          token: studioB.ownerToken,
          body: {
            provider: "shopify",
            shop_domain: "https://shred-route.myshopify.com",
            signing_secret: ["shpss", "route_shred_secret_2"].join("_"),
            api_token: ["shpat", "route_shred_token_2"].join("_"),
          },
        },
      );
      expect(connB.status).toBe(201);
      const connBId = connB.data.connector.id;

      const siemSinkId = "v10siem_11112222333344445555666677778888";
      const prodBId = "cpr_bbbb1111cccc2222dddd3333eeee4444";
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO v10_siem_stream_sinks (
             id, org_id, name, provider, endpoint_url, auth_header_name,
             auth_secret_enc, signing_secret_enc, status, created_by, created_at, updated_at
           ) VALUES (?, ?, 'Prod Datadog', 'datadog', 'https://siem.example.com/ingest', 'DD-API-KEY',
                     'enc:v2:placeholder:auth', 'enc:v2:placeholder:sign', 'active', ?, ?, ?)`,
        ).bind(siemSinkId, studioB.org.id, studioB.ownerId, nowIso, nowIso),
        env.DB.prepare(
          `INSERT INTO w4_commerce_products (
             id, org_id, room_id, sku, title, locale, description, price_cents, currency,
             image_url, publish_channel, publish_status, approved_by, approved_at, published_at,
             created_at, updated_at
           ) VALUES (?, ?, ?, 'SKU-SHRED-B', 'Shred Route Lamp', 'en', 'Test', 7900, 'USD',
                     NULL, 'shopify', 'approved', ?, ?, NULL, ?, ?)`,
        ).bind(prodBId, studioB.org.id, studioB.room.id, studioB.ownerId, nowIso, nowIso, nowIso),
      ]);

      const shredRes = await reqJson<{ ok: boolean; shredded: boolean }>(
        envB,
        "POST",
        `/orgs/${studioB.org.id}/security/kms/shred`,
        {
          token: studioB.ownerToken,
          body: {
            confirm_org_id: studioB.org.id,
            reason: "R2-HIGH-4 crypto-shredding verification",
          },
        },
      );
      expect(shredRes.status).toBe(200);
      expect(shredRes.data.shredded).toBe(true);

      const tombstonedConn = await env.DB.prepare(
        `SELECT signing_secret_enc, api_token_enc, status FROM v10_commerce_connectors WHERE id = ?`,
      )
        .bind(connBId)
        .first<{ signing_secret_enc: string; api_token_enc: string | null; status: string }>();
      expect(tombstonedConn).toEqual({
        signing_secret_enc: "shredded:v2",
        api_token_enc: null,
        status: "paused",
      });

      const tombstonedSiem = await env.DB.prepare(
        `SELECT signing_secret_enc, auth_secret_enc, status FROM v10_siem_stream_sinks WHERE id = ?`,
      )
        .bind(siemSinkId)
        .first<{ signing_secret_enc: string; auth_secret_enc: string | null; status: string }>();
      expect(tombstonedSiem).toEqual({
        signing_secret_enc: "shredded:v2",
        auth_secret_enc: null,
        status: "paused",
      });

      // sync-live MUST fail closed with 410 KMS_ORG_CRYPTO_SHREDDED both with and without connector_id
      const syncWithConn = await reqJson<{ error: { code: string } }>(
        envB,
        "POST",
        `${baseB}/commerce/products/${prodBId}/sync-live`,
        { token: studioB.ownerToken, body: { connector_id: connBId } },
      );
      expect(syncWithConn.status).toBe(410);
      expect(syncWithConn.data.error.code).toBe("KMS_ORG_CRYPTO_SHREDDED");

      const syncWithoutConn = await reqJson<{ error: { code: string } }>(
        envB,
        "POST",
        `${baseB}/commerce/products/${prodBId}/sync-live`,
        { token: studioB.ownerToken, body: {} },
      );
      expect(syncWithoutConn.status).toBe(410);
      expect(syncWithoutConn.data.error.code).toBe("KMS_ORG_CRYPTO_SHREDDED");
    });

    it("[R2-MED-1] bounds nested placeholder recursion in parseIcuMessageAst and caps localization issues at 200", () => {
      // Deeply nested malformed placeholder headers previously overflowed the JS call stack
      const deepRes = parseIcuMessageAst("{a".repeat(20_000));
      expect(deepRes.issues.some((issue) => issue.code === "INVALID_ICU_SYNTAX")).toBe(true);
      expect(deepRes.issues.length).toBeLessThanOrEqual(200);

      // Massive repeated stray closing braces capped inside parseIcuMessageAst
      const floodAst = parseIcuMessageAst("}".repeat(5_000));
      expect(floodAst.issues.length).toBe(200);

      // Multi-entry validation issue amplification capped at 200 in validateLocalizationEntries
      const floodEntries = Array.from({ length: 100 }, (_, idx) => ({
        key: `flood_${idx}`,
        source: "Hello {name}",
        translation: "}}}}}}}}}}",
      }));
      const validated = validateLocalizationEntries(floodEntries, "vi", []);
      expect(validated.valid).toBe(false);
      expect(validated.issues).toHaveLength(200);
    });

    it("[R2-LOW-2] strips consecutive and unicode whitespace-only lines in SRT and WebVTT subtitle exports", () => {
      const cues = [
        {
          track: "dialogue" as const,
          character_name: "ALICE",
          parenthetical: "",
          start_ms: 1000,
          end_ms: 4000,
          body_text: "  First line \r\n   \n\t\t\n\u00A0\n  Second line  \n  \nThird line  ",
        },
      ];

      const srt = formatCuesToSrt(cues);
      expect(srt).toBe(
        "1\n00:00:01,000 --> 00:00:04,000\nALICE: First line\nSecond line\nThird line\n",
      );
      expect(srt.trim().split("\n\n")).toHaveLength(1);

      const vtt = formatCuesToVtt(cues);
      expect(vtt).toBe(
        "WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\nALICE: First line\nSecond line\nThird line\n",
      );
      expect(vtt.trim().split("\n\n")).toHaveLength(2);
    });

    it("[R2-LOW-4] handles concurrent spatial pin create-task race idempotently without duplicate TaskDO tasks or 500 errors", async () => {
      const { org, room, ownerId, ownerToken, emp, empToken } =
        await setupRoomFixture("H3 R2-LOW-4 Race");
      const onEnv = v10Env();
      const base = `/orgs/${org.id}/rooms/${room.id}`;
      const nowIso = new Date().toISOString();

      const racePinId = "v9fp_race1111222233334444555566667777";
      await env.DB.prepare(
        `INSERT INTO v9_figma_frame_pins (
           id, org_id, room_id, frame_name, figma_node_id, x_pct, y_pct,
           comment, assignee_agent, status, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'Pricing Card', '24:99', 50.0, 50.0,
                   'Align badge baseline', 'Claude Code', 'open', ?, ?, ?)`,
      )
        .bind(racePinId, org.id, room.id, ownerId, nowIso, nowIso)
        .run();

      // 1) Same-actor concurrent race -> deterministic TaskDO idempotency key prevents duplicate TaskDO tasks
      const [res1, res2] = await Promise.all([
        reqJson<{ task_id?: string; error?: { code: string } }>(
          onEnv,
          "POST",
          `${base}/pins/${racePinId}/create-task`,
          {
            token: ownerToken,
            body: { title: "Align pricing badge", assignee_employee_id: emp.id },
          },
        ),
        reqJson<{ task_id?: string; error?: { code: string } }>(
          onEnv,
          "POST",
          `${base}/pins/${racePinId}/create-task`,
          {
            token: ownerToken,
            body: { title: "Align pricing badge", assignee_employee_id: emp.id },
          },
        ),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);

      const conflictRes = res1.status === 409 ? res1 : res2;
      expect(conflictRes.data.error?.code).toBe("PIN_TASK_ALREADY_EXISTS");

      const pinLinks = await env.DB.prepare(
        `SELECT id, task_id FROM v10_spatial_pin_tasks WHERE org_id = ? AND pin_id = ?`,
      )
        .bind(org.id, racePinId)
        .all<{ id: string; task_id: string }>();
      expect(pinLinks.results).toHaveLength(1);

      const roomTasks = await env.DB.prepare(
        `SELECT id FROM tasks WHERE org_id = ? AND room_id = ?`,
      )
        .bind(org.id, room.id)
        .all<{ id: string }>();
      expect(roomTasks.results).toHaveLength(1);

      // 2) Cross-actor concurrent race on a 72-char pin ID -> INSERT OR IGNORE enforces single link (201 + 409, no 500)
      const longRacePinId = `v9fp_${"a".repeat(67)}`;
      await env.DB.prepare(
        `INSERT INTO v9_figma_frame_pins (
           id, org_id, room_id, frame_name, figma_node_id, x_pct, y_pct,
           comment, assignee_agent, status, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'Footer Grid', '30:12', 12.0, 88.0,
                   'Fix responsive gap', 'Claude Code', 'open', ?, ?, ?)`,
      )
        .bind(longRacePinId, org.id, room.id, ownerId, nowIso, nowIso)
        .run();

      const [cross1, cross2] = await Promise.all([
        reqJson<{ task_id?: string; error?: { code: string } }>(
          onEnv,
          "POST",
          `${base}/pins/${longRacePinId}/create-task`,
          {
            token: ownerToken,
            body: { title: "Fix footer gap" },
          },
        ),
        reqJson<{ task_id?: string; error?: { code: string } }>(
          onEnv,
          "POST",
          `${base}/pins/${longRacePinId}/create-task`,
          {
            token: empToken,
            employeeId: emp.id,
            body: { title: "Fix footer gap" },
          },
        ),
      ]);

      const crossStatuses = [cross1.status, cross2.status].sort((a, b) => a - b);
      expect(crossStatuses).toEqual([201, 409]);
      const crossConflict = cross1.status === 409 ? cross1 : cross2;
      expect(crossConflict.data.error?.code).toBe("PIN_TASK_ALREADY_EXISTS");

      const longPinLinks = await env.DB.prepare(
        `SELECT id, task_id FROM v10_spatial_pin_tasks WHERE org_id = ? AND pin_id = ?`,
      )
        .bind(org.id, longRacePinId)
        .all<{ id: string; task_id: string }>();
      expect(longPinLinks.results).toHaveLength(1);
    });
  });
});
