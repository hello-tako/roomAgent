import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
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

const VALID_KEYS = {
  // 65-byte uncompressed P-256 point (0x04 + 64 bytes -> 87 base64url chars) & 16-byte auth (22 chars)
  p256dh: "B" + "A".repeat(86),
  auth: "A".repeat(22),
};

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
      vapidConfigured: true,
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
});
