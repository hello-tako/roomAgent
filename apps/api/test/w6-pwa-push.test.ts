import { notifyRoom } from "@ai-company/room";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { dispatchRoomNotifications } from "../src/room-notifications";
import { registerW6PwaPushRoutes, type AppEnv } from "../src/w6-pwa-push";
import { createStudio, organizationStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function createTestApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const header = c.req.header("x-request-id");
    const requestId =
      header && /^[A-Za-z0-9_-]{8,80}$/.test(header)
        ? header
        : `req_${crypto.randomUUID().replaceAll("-", "")}`;
    c.set("requestId", requestId);
    await next();
  });
  registerW6PwaPushRoutes(app);
  return app;
}

function w6Env(overrides: Record<string, string | undefined> = {}): Env {
  const base = {
    ...env,
    V7_GATEWAY_ENABLED: "0",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W6_PWA_PUSH_ENABLED: "1",
    WEBHOOK_ENCRYPTION_KEY: "placeholder-w6-encryption-key-32chars",
  } as Record<string, unknown>;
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

function encodeBase64Url(raw: Uint8Array): string {
  return btoa(String.fromCharCode(...raw))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function generateOnCurvePushMaterial(): Promise<{ p256dh: string; auth: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const rawPublic = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const rawAuth = crypto.getRandomValues(new Uint8Array(16));
  return {
    p256dh: encodeBase64Url(rawPublic),
    auth: encodeBase64Url(rawAuth),
  };
}

async function generateVapidFixture(): Promise<{
  privateJwkJson: string;
  publicBase64Url: string;
}> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const rawPublic = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  return {
    privateJwkJson: JSON.stringify(privateJwk),
    publicBase64Url: encodeBase64Url(rawPublic),
  };
}

// 65-byte uncompressed header (0x04 + 64 zero bytes -> 87 base64url chars), off the P-256 curve.
const OFF_CURVE_P256DH = "B" + "A".repeat(86);

let VALID_KEYS = {
  p256dh: "",
  auth: "A".repeat(22),
};

beforeAll(async () => {
  VALID_KEYS = await generateOnCurvePushMaterial();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Wave W6 PWA & Web Push API", () => {
  it("gates all routes behind W6_PWA_PUSH_ENABLED (404 FEATURE_DISABLED when OFF)", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W6 Flag Off Org");
    const room = await store.createRoom(org.id, { name: "Flag Off Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const offEnv = w6Env({ W6_PWA_PUSH_ENABLED: "0" });

    const requests = [
      new Request(`https://placeholder-api.test/orgs/${org.id}/pwa/status`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscriptions`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint: "https://fcm.googleapis.com/fcm/send/placeholder-sub-off",
          keys: VALID_KEYS,
        }),
      }),
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/unsubscribe`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/dispatch-preview`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            kind: "mention",
            title: "Ping",
            body: "Check room",
          }),
        },
      ),
    ];

    for (const req of requests) {
      const res = await app.fetch(req, offEnv, ctx);
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("FEATURE_DISABLED");
    }
  });

  it("fails closed with 503 WEBHOOK_ENCRYPTION_KEY_MISSING and inserts zero rows when key is missing or too short", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W6 Missing Key Org");
    const room = await store.createRoom(org.id, { name: "Fail Closed Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    for (const badKey of [undefined, "", "placeholder", "                "]) {
      const noKeyEnv = w6Env({ WEBHOOK_ENCRYPTION_KEY: badKey });
      const statusRes = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/pwa/status`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        }),
        noKeyEnv,
        ctx,
      );
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as {
        ok: boolean;
        enabled: boolean;
        vapidConfigured: boolean;
        vapidPublicKey: string | null;
        subscribed: boolean;
        pushCount: number;
      };
      expect(statusBody).toEqual({
        ok: true,
        enabled: true,
        vapidConfigured: false,
        vapidPublicKey: null,
        subscribed: false,
        pushCount: 0,
      });

      const subRes = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            endpoint: "https://fcm.googleapis.com/fcm/send/placeholder-fail-closed",
            keys: VALID_KEYS,
            triggers: ["mention"],
          }),
        }),
        noKeyEnv,
        ctx,
      );
      expect(subRes.status).toBe(503);
      const err = (await subRes.json()) as { error: { code: string } };
      expect(err.error.code).toBe("WEBHOOK_ENCRYPTION_KEY_MISSING");
    }

    const countRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM room_notification_preferences WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, room.id)
      .first<{ cnt: number }>();
    expect(Number(countRow?.cnt ?? 0)).toBe(0);
  });

  it("rejects non-allowlisted or non-HTTPS push endpoints with 400 INVALID_PUSH_ENDPOINT", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W6 Endpoint Allowlist Org");
    const room = await store.createRoom(org.id, { name: "Allowlist Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w6Env();

    const invalidEndpoints = [
      "https://evil.example/push",
      "http://fcm.googleapis.com/fcm/send/placeholder-http",
      "https://evil-fcm.googleapis.com/fcm/send/placeholder-prefix",
      "https://fcm.googleapis.com.evil.example/fcm/send/placeholder-suffix",
      "https://127.0.0.1/push/placeholder-loopback",
      "https://fcm.googleapis.com:8443/fcm/send/placeholder-port",
      ["https://user:pass", "fcm.googleapis.com/fcm/send/placeholder-creds"].join("@"),
    ];

    for (const endpoint of invalidEndpoints) {
      const res = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ endpoint, keys: VALID_KEYS }),
        }),
        activeEnv,
        ctx,
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("INVALID_PUSH_ENDPOINT");
    }

    const countRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM room_notification_preferences WHERE org_id = ? AND room_id = ?`,
    )
      .bind(org.id, room.id)
      .first<{ cnt: number }>();
    expect(Number(countRow?.cnt ?? 0)).toBe(0);
  });

  it("encrypts at rest with enc:v1:, never leaks p256dh/auth/endpoint, previews dispatch without network, and unsubscribes", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W6 Full Lifecycle Org");
    const room = await store.createRoom(org.id, { name: "Push Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w6Env({ V7_GATEWAY_ENABLED: "0" });

    const endpoint = "https://updates.push.services.mozilla.com/wpush/v2/placeholder-sub-alpha";
    const subRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint,
          keys: VALID_KEYS,
          triggers: ["mention", "approval"],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(subRes.status).toBe(200);
    const subText = await subRes.text();
    expect(subText).not.toContain(VALID_KEYS.p256dh);
    expect(subText).not.toContain(VALID_KEYS.auth);
    expect(subText).not.toContain("placeholder-sub-alpha");
    const subBody = JSON.parse(subText) as {
      ok: boolean;
      subscription: { id: string; host: string; triggers: string[]; updated_at: string };
    };
    expect(subBody.ok).toBe(true);
    expect(subBody.subscription.host).toBe("updates.push.services.mozilla.com");
    expect(subBody.subscription.triggers).toEqual(["mention", "approval"]);
    expect(subBody.subscription.id).toMatch(/^push_[a-f0-9]{24}$/);

    // Verify stored row in D1 is encrypted with enc:v1: and never stores plaintext secrets.
    const dbRow = await env.DB.prepare(
      `SELECT channel, target, target_hash
       FROM room_notification_preferences
       WHERE org_id = ? AND room_id = ? AND user_id = ? AND channel = 'web_push'`,
    )
      .bind(org.id, room.id, org.createdByUserId)
      .first<{ channel: string; target: string; target_hash: string }>();
    expect(dbRow).not.toBeNull();
    expect(dbRow!.target.startsWith("enc:v1:")).toBe(true);
    expect(dbRow!.target).not.toContain(VALID_KEYS.p256dh);
    expect(dbRow!.target).not.toContain(VALID_KEYS.auth);
    expect(dbRow!.target).not.toContain("placeholder-sub-alpha");
    expect(dbRow!.target_hash).toMatch(/^[a-f0-9]{64}$/);

    // Verify org PWA status reflects pushCount = 1 even with V7_GATEWAY_ENABLED = "0".
    const statusRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/pwa/status`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({
      ok: true,
      enabled: true,
      vapidConfigured: false,
      vapidPublicKey: null,
      subscribed: true,
      pushCount: 1,
    });

    // Verify GET /subscriptions returns redacted summary only.
    const listRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscriptions`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(VALID_KEYS.p256dh);
    expect(listText).not.toContain(VALID_KEYS.auth);
    expect(listText).not.toContain("placeholder-sub-alpha");
    const listBody = JSON.parse(listText) as {
      ok: boolean;
      subscriptions: Array<{ id: string; host: string; triggers: string[]; updated_at: string }>;
    };
    expect(listBody.ok).toBe(true);
    expect(listBody.subscriptions).toHaveLength(1);
    expect(listBody.subscriptions[0]?.host).toBe("updates.push.services.mozilla.com");
    expect(listBody.subscriptions[0]?.triggers).toEqual(["mention", "approval"]);

    // Verify dispatch-preview makes zero outbound fetch requests and filters by trigger kind.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const previewMatchRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/dispatch-preview`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            kind: "approval",
            title: "Approval requested",
            body: "Deploy ready for review",
          }),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(previewMatchRes.status).toBe(200);
    const previewText = await previewMatchRes.text();
    expect(previewText).not.toContain(VALID_KEYS.p256dh);
    expect(previewText).not.toContain(VALID_KEYS.auth);
    expect(previewText).not.toContain("placeholder-sub-alpha");
    const previewBody = JSON.parse(previewText) as {
      ok: boolean;
      delivered_preview_count: number;
      includes_self: boolean;
      hosts_summary: Record<string, number>;
    };
    expect(previewBody.delivered_preview_count).toBe(1);
    expect(previewBody.includes_self).toBe(true);
    expect(previewBody.hosts_summary).toEqual({ "updates.push.services.mozilla.com": 1 });

    const previewMissRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/dispatch-preview`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            kind: "sla_breach",
            title: "SLA Alert",
            body: "Task overdue",
          }),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(previewMissRes.status).toBe(200);
    const missBody = (await previewMissRes.json()) as {
      delivered_preview_count: number;
      hosts_summary: Record<string, number>;
    };
    expect(missBody.delivered_preview_count).toBe(0);
    expect(missBody.hosts_summary).toEqual({});
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    // Also allow Apple Web Push endpoint aligned with room-notifications.ts.
    const appleRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint: "https://web.push.apple.com/placeholder-apple-token",
          keys: VALID_KEYS,
          triggers: ["sla_breach"],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(appleRes.status).toBe(200);
    const appleBody = (await appleRes.json()) as {
      subscription: { host: string; triggers: string[] };
    };
    expect(appleBody.subscription.host).toBe("web.push.apple.com");
    expect(appleBody.subscription.triggers).toEqual(["sla_breach"]);

    // Unsubscribe and confirm deletion.
    const unsubRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/unsubscribe`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(unsubRes.status).toBe(200);
    expect(await unsubRes.json()).toEqual({ ok: true, removed: true });

    const afterListRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscriptions`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(afterListRes.status).toBe(200);
    expect(await afterListRes.json()).toEqual({ ok: true, subscriptions: [] });

    // Audit log recorded subscribe + unsubscribe.
    const auditRows = await env.DB.prepare(
      `SELECT action FROM org_immutable_audit_logs WHERE org_id = ? ORDER BY seq ASC`,
    )
      .bind(org.id)
      .all<{ action: string }>();
    const actions = (auditRows.results ?? []).map((r) => r.action);
    expect(actions).toContain("pwa.push.subscribe");
    expect(actions).toContain("pwa.push.unsubscribe");
  });

  it("enforces viewer vs member RBAC and room-in-org isolation", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W6 RBAC Org");
    const otherStudio = await createStudio("W6 Other Org");
    const room = await store.createRoom(org.id, { name: "RBAC Room", departmentId: null });
    const otherRoom = await otherStudio.store.createRoom(otherStudio.org.id, {
      name: "Other Org Room",
      departmentId: null,
    });

    const viewer = await store.createHumanUser({ displayName: "Placeholder Viewer" });
    const orgStub = organizationStub(org.id);
    const addedViewer = await orgStub.upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: viewer.id,
      role: "viewer",
    });
    expect(addedViewer.decision).toBe("ALLOW");
    await env.DB.prepare(
      `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
       VALUES (?, ?, 'human', ?, 'member')`,
    )
      .bind(org.id, room.id, viewer.id)
      .run();

    const viewerToken = await issueHumanToken(org.id, viewer.id);
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w6Env();

    // Viewer can read org PWA status and room push subscriptions.
    const viewerStatus = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/pwa/status`, {
        headers: { authorization: `Bearer ${viewerToken}` },
      }),
      activeEnv,
      ctx,
    );
    expect(viewerStatus.status).toBe(200);

    const viewerList = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscriptions`,
        {
          headers: { authorization: `Bearer ${viewerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(viewerList.status).toBe(200);

    // Viewer cannot mutate push subscriptions or dispatch-preview (MED-1).
    const viewerPreview = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/dispatch-preview`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${viewerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            kind: "approval",
            title: "Preview check",
            body: "Viewer should be denied",
          }),
        },
      ),
      activeEnv,
      ctx,
    );
    expect(viewerPreview.status).toBe(403);

    const viewerSub = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${viewerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint: "https://web.push.apple.com/placeholder-viewer-sub",
          keys: VALID_KEYS,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(viewerSub.status).toBe(403);

    // Reject malformed non-P256dh keys (MED-3 alignment).
    const badKeyRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint: "https://web.push.apple.com/placeholder-bad-key",
          keys: { p256dh: "too-short", auth: "short" },
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(badKeyRes.status).toBe(400);

    // Cross-org room returns 404.
    const crossOrgRes = await app.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${otherRoom.id}/push/subscriptions`,
        {
          headers: { authorization: `Bearer ${ownerToken}` },
        },
      ),
      activeEnv,
      ctx,
    );
    expect(crossOrgRes.status).toBe(404);
  });

  it("derives vapidPublicKey from VAPID_PRIVATE_JWK + VAPID_SUBJECT and reports vapidConfigured accurately", async () => {
    const app = createTestApp();
    const { org } = await createStudio("W6 VAPID Parity Org");
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const vapidFixture = await generateVapidFixture();

    // 1. WEBHOOK_ENCRYPTION_KEY present, neither VAPID_PRIVATE_JWK nor WEB_PUSH_PUBLIC_KEY set -> false / null
    const noVapidRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/pwa/status`, {
        headers: { authorization: `Bearer ${ownerAuth}` },
      }),
      w6Env({
        VAPID_PRIVATE_JWK: undefined,
        VAPID_SUBJECT: undefined,
        WEB_PUSH_PUBLIC_KEY: undefined,
      }),
      ctx,
    );
    expect(noVapidRes.status).toBe(200);
    expect(await noVapidRes.json()).toEqual({
      ok: true,
      enabled: true,
      vapidConfigured: false,
      vapidPublicKey: null,
      subscribed: false,
      pushCount: 0,
    });

    // 2. VAPID_PRIVATE_JWK + VAPID_SUBJECT + WEBHOOK_ENCRYPTION_KEY (WEB_PUSH_PUBLIC_KEY unset) -> derived 87-char key
    const derivedRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/pwa/status`, {
        headers: { authorization: `Bearer ${ownerAuth}` },
      }),
      w6Env({
        VAPID_PRIVATE_JWK: vapidFixture.privateJwkJson,
        VAPID_SUBJECT: "https://placeholder.example.test",
        WEB_PUSH_PUBLIC_KEY: undefined,
      }),
      ctx,
    );
    expect(derivedRes.status).toBe(200);
    expect(await derivedRes.json()).toEqual({
      ok: true,
      enabled: true,
      vapidConfigured: true,
      vapidPublicKey: vapidFixture.publicBase64Url,
      subscribed: false,
      pushCount: 0,
    });
    expect(vapidFixture.publicBase64Url).toHaveLength(87);

    // 3. Valid on-curve WEB_PUSH_PUBLIC_KEY fallback when VAPID_PRIVATE_JWK is unset
    const fallbackRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/pwa/status`, {
        headers: { authorization: `Bearer ${ownerAuth}` },
      }),
      w6Env({
        VAPID_PRIVATE_JWK: undefined,
        VAPID_SUBJECT: undefined,
        WEB_PUSH_PUBLIC_KEY: vapidFixture.publicBase64Url,
      }),
      ctx,
    );
    expect(fallbackRes.status).toBe(200);
    expect(await fallbackRes.json()).toEqual({
      ok: true,
      enabled: true,
      vapidConfigured: true,
      vapidPublicKey: vapidFixture.publicBase64Url,
      subscribed: false,
      pushCount: 0,
    });

    // 4. Off-curve or malformed WEB_PUSH_PUBLIC_KEY is rejected -> vapidConfigured: false, vapidPublicKey: null
    const badFallbackRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/pwa/status`, {
        headers: { authorization: `Bearer ${ownerAuth}` },
      }),
      w6Env({
        VAPID_PRIVATE_JWK: undefined,
        VAPID_SUBJECT: undefined,
        WEB_PUSH_PUBLIC_KEY: OFF_CURVE_P256DH,
      }),
      ctx,
    );
    expect(badFallbackRes.status).toBe(200);
    expect(await badFallbackRes.json()).toEqual({
      ok: true,
      enabled: true,
      vapidConfigured: false,
      vapidPublicKey: null,
      subscribed: false,
      pushCount: 0,
    });
  });

  it("rejects off-curve 65-byte 0x04 p256dh points and empty triggers: [] with 400 while defaulting omitted triggers", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W6 Curve & Triggers Validation Org");
    const room = await store.createRoom(org.id, { name: "Validation Room", departmentId: null });
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w6Env();

    // Off-curve 65-byte 0x04... key must fail with 400
    const offCurveRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAuth}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint: "https://fcm.googleapis.com/fcm/send/placeholder-off-curve",
          keys: {
            p256dh: OFF_CURVE_P256DH,
            auth: VALID_KEYS.auth,
          },
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(offCurveRes.status).toBe(400);
    const offCurveBody = (await offCurveRes.json()) as { error: { code: string } };
    expect(offCurveBody.error.code).toBe("INVALID_P256DH_KEY");

    // Empty triggers: [] must fail with 400
    const emptyTriggersRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAuth}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint: "https://fcm.googleapis.com/fcm/send/placeholder-empty-triggers",
          keys: VALID_KEYS,
          triggers: [],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(emptyTriggersRes.status).toBe(400);
    const emptyTriggersBody = (await emptyTriggersRes.json()) as { error: { code: string } };
    expect(emptyTriggersBody.error.code).toBe("INVALID_INPUT");

    // Omitted triggers defaults to ["mention", "approval", "sla_breach"]
    const defaultTriggersRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAuth}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint: "https://fcm.googleapis.com/fcm/send/placeholder-default-triggers",
          keys: VALID_KEYS,
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(defaultTriggersRes.status).toBe(200);
    const defaultTriggersBody = (await defaultTriggersRes.json()) as {
      subscription: { triggers: string[] };
    };
    expect(defaultTriggersBody.subscription.triggers).toEqual([
      "mention",
      "approval",
      "sla_breach",
    ]);
  });

  it("preserves revision on idempotent re-subscribe and updates revision when triggers or keys change", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W6 Revision Stability Org");
    const room = await store.createRoom(org.id, { name: "Revision Room", departmentId: null });
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const activeEnv = w6Env();
    const endpoint = "https://fcm.googleapis.com/fcm/send/placeholder-revision-sub";

    const readPrefRow = () =>
      env.DB.prepare(
        `SELECT target_hash, revision
         FROM room_notification_preferences
         WHERE org_id = ? AND room_id = ? AND user_id = ? AND channel = 'web_push'`,
      )
        .bind(org.id, room.id, org.createdByUserId)
        .first<{ target_hash: string; revision: string }>();

    // Initial subscribe
    const firstRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAuth}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint,
          keys: VALID_KEYS,
          triggers: ["mention", "approval"],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(firstRes.status).toBe(200);
    const firstRow = await readPrefRow();
    expect(firstRow).not.toBeNull();

    // Idempotent re-subscribe (identical endpoint, keys, and triggers)
    const secondRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAuth}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint,
          keys: VALID_KEYS,
          triggers: ["approval", "mention"],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(secondRes.status).toBe(200);
    const secondRow = await readPrefRow();
    expect(secondRow?.target_hash).toBe(firstRow?.target_hash);
    expect(secondRow?.revision).toBe(firstRow?.revision);

    // Changing triggers rotates target_hash and revision
    const thirdRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAuth}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint,
          keys: VALID_KEYS,
          triggers: ["sla_breach"],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(thirdRes.status).toBe(200);
    const thirdRow = await readPrefRow();
    expect(thirdRow?.target_hash).not.toBe(secondRow?.target_hash);
    expect(thirdRow?.revision).not.toBe(secondRow?.revision);

    // Changing keys on the same endpoint rotates target_hash and revision
    const rotatedMaterial = await generateOnCurvePushMaterial();
    const fourthRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerAuth}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          endpoint,
          keys: rotatedMaterial,
          triggers: ["sla_breach"],
        }),
      }),
      activeEnv,
      ctx,
    );
    expect(fourthRes.status).toBe(200);
    const fourthRow = await readPrefRow();
    expect(fourthRow?.target_hash).not.toBe(thirdRow?.target_hash);
    expect(fourthRow?.revision).not.toBe(thirdRow?.revision);
  });

  it("filters real Web Push delivery in room-notifications.ts against W6 stored triggers and preserves queued jobs on idempotent re-subscribe", async () => {
    const app = createTestApp();
    const { store, org } = await createStudio("W6 Delivery Trigger Filter Org");
    const room = await store.createRoom(org.id, {
      name: "Delivery Filter Room",
      departmentId: null,
    });
    const ownerAuth = await issueHumanToken(org.id, org.createdByUserId);
    const vapidFixture = await generateVapidFixture();
    const deliveryEnv = w6Env({
      V7_GATEWAY_ENABLED: "1",
      VAPID_PRIVATE_JWK: vapidFixture.privateJwkJson,
      VAPID_SUBJECT: "mailto:ops@placeholder.example.test",
    });
    const endpoint = "https://fcm.googleapis.com/fcm/send/placeholder-delivery-filter";

    const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () => new Response(null, { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      // 1. Subscribe with ["mention"] only -> "approval" and "sla" jobs should be skipped ("cancelled")
      const mentionOnlyRes = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerAuth}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            endpoint,
            keys: VALID_KEYS,
            triggers: ["mention"],
          }),
        }),
        deliveryEnv,
        ctx,
      );
      expect(mentionOnlyRes.status).toBe(200);

      const baseNow = Date.now();
      await notifyRoom(env.DB, org.id, room.id, "approval", "placeholder-approval-skip");
      await notifyRoom(env.DB, org.id, room.id, "sla", "placeholder-sla-skip");
      await dispatchRoomNotifications(deliveryEnv, baseNow);

      const skippedJobs = await env.DB.prepare(
        `SELECT event, status FROM room_notification_jobs WHERE org_id = ? AND room_id = ? ORDER BY id ASC`,
      )
        .bind(org.id, room.id)
        .all<{ event: string; status: string }>();
      expect(skippedJobs.results).toEqual([
        { event: "approval", status: "cancelled" },
        { event: "sla", status: "cancelled" },
      ]);
      expect(fetchMock).not.toHaveBeenCalled();

      // 2. Subscribe with ["sla_breach"], enqueue "sla" + "approval", re-subscribe identically before dispatch, and verify "sla" sends while "approval" cancels
      const slaSubBody = JSON.stringify({
        endpoint,
        keys: VALID_KEYS,
        triggers: ["sla_breach"],
      });
      const slaSubRes = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerAuth}`,
            "content-type": "application/json",
          },
          body: slaSubBody,
        }),
        deliveryEnv,
        ctx,
      );
      expect(slaSubRes.status).toBe(200);

      await notifyRoom(env.DB, org.id, room.id, "sla", "placeholder-sla-deliver");
      await notifyRoom(env.DB, org.id, room.id, "approval", "placeholder-approval-skip-2");

      // Re-subscribe with identical config while jobs are queued: revision must stay intact so "sla" job still delivers!
      const idempotentRes = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/push/subscribe`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerAuth}`,
            "content-type": "application/json",
          },
          body: slaSubBody,
        }),
        deliveryEnv,
        ctx,
      );
      expect(idempotentRes.status).toBe(200);

      await dispatchRoomNotifications(deliveryEnv, baseNow + 180_000);

      const allJobs = await env.DB.prepare(
        `SELECT event, status FROM room_notification_jobs WHERE org_id = ? AND room_id = ? ORDER BY id ASC`,
      )
        .bind(org.id, room.id)
        .all<{ event: string; status: string }>();
      expect(allJobs.results).toEqual([
        { event: "approval", status: "cancelled" },
        { event: "sla", status: "cancelled" },
        { event: "sla", status: "sent" },
        { event: "approval", status: "cancelled" },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(endpoint);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
