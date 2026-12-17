import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registerPlatformAdmin } from "../src/platform-admin";
import { registerW7TeamEnterpriseGrowthRoutes } from "../src/w7-team-enterprise-growth";
import { createStudio, hire } from "./helpers";

// Synthetic test-only Access fixture & non-secret placeholder materials.
const ISSUER = "https://kumiro-t023-test.cloudflareaccess.com";
const ADMIN_AUD = "d".repeat(64);
const CONSOLE_AUD = "c".repeat(64);
const ADMIN_EMAIL = "ops-t023@example.invalid";
const TEST_KMS_MATERIAL = "placeholder-t023-kms-test-material-only";
const TEST_TURNSTILE_MATERIAL = "placeholder-t023-turnstile-material";
const TEST_RATE_SALT = "placeholder-t023-rate-salt";

type Vars = { Bindings: Env; Variables: { requestId: string } };
const app = new Hono<Vars>();
app.use("*", async (c, next) => {
  c.set("requestId", `req_${crypto.randomUUID().replaceAll("-", "")}`);
  await next();
});
registerW7TeamEnterpriseGrowthRoutes(app);
registerPlatformAdmin(app);

let signingKey: CryptoKey;
let adminJwt: string;
let turnstileMode: "allow" | "deny" | "error" = "allow";

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function signJwt(audience: string, email: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const enc = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
  const msg = `${enc({ alg: "RS256", kid: "t023-kid" })}.${enc({
    iss: ISSUER,
    aud: [audience],
    sub: `sub-${email}`,
    email,
    exp: now + 600,
    iat: now,
    type: "app",
  })}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signingKey,
    new TextEncoder().encode(msg),
  );
  return `${msg}.${b64url(new Uint8Array(sig))}`;
}

function makeBindings(overrides: Record<string, unknown> = {}): Env {
  const base: Record<string, unknown> = {
    ...env,
    ENV: "test",
    ACCESS_TEAM_DOMAIN: ISSUER,
    ACCESS_AUD: CONSOLE_AUD,
    ADMIN_ACCESS_AUD: ADMIN_AUD,
    W7_ADMIN_OPS_ENABLED: "1",
    W7_ENTERPRISE_ENABLED: "0",
    KMS_MASTER_KEK: TEST_KMS_MATERIAL,
    WAITLIST_RATE_SALT: TEST_RATE_SALT,
    LANDING_ORIGIN: "https://kumiro.dev",
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete base[k];
    else base[k] = v;
  }
  return base as unknown as Env;
}

async function ensureAdmin(): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO platform_admins (email, created_at) VALUES (?, ?)")
    .bind(ADMIN_EMAIL, new Date().toISOString())
    .run();
}

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  signingKey = pair.privateKey;
  const pubJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${ISSUER}/cdn-cgi/access/certs`) {
      return Response.json({ keys: [{ ...pubJwk, kid: "t023-kid", alg: "RS256" }] });
    }
    if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      if (turnstileMode === "error") {
        return new Response("upstream failure", { status: 502 });
      }
      return Response.json({
        success: turnstileMode === "allow",
        hostname: "kumiro.dev",
        action: "contact_sales",
      });
    }
    throw new Error(`Unexpected outbound fetch: ${url}`);
  });
  adminJwt = await signJwt(ADMIN_AUD, ADMIN_EMAIL);
  await ensureAdmin();
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("T023: Public Contact Sales, Commercial Ops, Abuse Lock & Funnel", () => {
  it("POST /v1/public/contact-sales encrypts contact_email, never stores plaintext, and notifies owner via email transport", async () => {
    const emailSend = vi.fn<(msg: Record<string, unknown>) => Promise<{ messageId: string }>>(
      async () => ({ messageId: "msg_t023_1" }),
    );
    const leadEmail = "prospect-alpha@kumiro.example";
    const ownerEmail = "owner-notify@kumiro.example";
    const res = await app.request(
      "https://api.example.invalid/v1/public/contact-sales",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.10",
        },
        body: JSON.stringify({
          contact_email: leadEmail,
          contact_name: "Alice Prospect",
          company: "Alpha Systems",
          team_size: "10-50",
          message: "Interested in SSO and annual team seats.",
        }),
      },
      makeBindings({
        OWNER_NOTIFICATION_EMAIL: ownerEmail,
        EMAIL: { send: emailSend },
      }),
    );

    expect(res.status).toBe(201);
    const bodyText = await res.text();
    expect(bodyText).not.toContain(leadEmail);
    const body = JSON.parse(bodyText) as {
      ok: boolean;
      id: string;
      status: string;
      notified: boolean;
    };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("new");
    expect(body.notified).toBe(true);

    const row = await env.DB.prepare(
      `SELECT id, org_id, contact_email_hash, contact_email_enc, contact_name,
              company_name, requested_seats, notes, status
       FROM w7_enterprise_leads WHERE id = ?`,
    )
      .bind(body.id)
      .first<Record<string, unknown>>();

    expect(row).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(leadEmail);
    expect(String(row?.contact_email_enc)).toMatch(/^enc:v2:/);
    expect(row?.contact_name).toBe("Alice Prospect");
    expect(row?.company_name).toBe("Alpha Systems");
    expect(row?.requested_seats).toBe(50);
    expect(row?.status).toBe("new");

    expect(emailSend).toHaveBeenCalledTimes(1);
    const sent = emailSend.mock.calls[0]?.[0];
    expect(sent?.to).toBe(ownerEmail);
    expect(JSON.stringify(sent)).not.toContain(leadEmail);

    // Oversized body (> 8192 bytes) -> 413
    const bigRes = await app.request(
      "https://api.example.invalid/v1/public/contact-sales",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.11",
        },
        body: JSON.stringify({
          contact_email: leadEmail,
          contact_name: "Alice",
          message: "x".repeat(9_000),
        }),
      },
      makeBindings(),
    );
    expect(bigRes.status).toBe(413);
  });

  it("POST /v1/public/contact-sales fails closed 503 on deployed env without encryption key", async () => {
    const res = await app.request(
      "https://api.example.invalid/v1/public/contact-sales",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.12",
        },
        body: JSON.stringify({
          contact_email: "nokey@kumiro.example",
          contact_name: "No Key",
          message: "Hello without key.",
          turnstile_token: "placeholder-good-token",
        }),
      },
      makeBindings({
        ENV: "prod-kumiro",
        TURNSTILE_SECRET_KEY: TEST_TURNSTILE_MATERIAL,
        KMS_MASTER_KEK: undefined,
        WEBHOOK_ENCRYPTION_KEY: undefined,
      }),
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("ENCRYPTION_KEY_UNCONFIGURED");
  });

  it("POST /v1/public/contact-sales verifies Turnstile when configured and enforces per-IP rate limit", async () => {
    const tsBindings = makeBindings({ TURNSTILE_SECRET_KEY: TEST_TURNSTILE_MATERIAL });
    const missingToken = await app.request(
      "https://api.example.invalid/v1/public/contact-sales",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.20" },
        body: JSON.stringify({
          contact_email: "ts@kumiro.example",
          contact_name: "TS User",
          message: "Need Turnstile check.",
        }),
      },
      tsBindings,
    );
    expect(missingToken.status).toBe(403);

    turnstileMode = "deny";
    const denied = await app.request(
      "https://api.example.invalid/v1/public/contact-sales",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.21" },
        body: JSON.stringify({
          contact_email: "ts@kumiro.example",
          contact_name: "TS User",
          message: "Need Turnstile check.",
          turnstile_token: "placeholder-bad-token",
        }),
      },
      tsBindings,
    );
    expect(denied.status).toBe(403);

    turnstileMode = "allow";
    const allowed = await app.request(
      "https://api.example.invalid/v1/public/contact-sales",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.22" },
        body: JSON.stringify({
          contact_email: "ts@kumiro.example",
          contact_name: "TS User",
          message: "Need Turnstile check.",
          turnstile_token: "placeholder-good-token",
        }),
      },
      tsBindings,
    );
    expect(allowed.status).toBe(201);

    // Rate limit: 10 req/hour/IP -> 11th returns 429
    const rlIp = `198.51.100.${100 + Math.floor(Math.random() * 100)}`;
    const plainBindings = makeBindings();
    for (let i = 0; i < 10; i += 1) {
      const r = await app.request(
        "https://api.example.invalid/v1/public/contact-sales",
        {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": rlIp },
          body: JSON.stringify({
            contact_email: `rl${i}@kumiro.example`,
            contact_name: `User ${i}`,
            message: `Inquiry ${i}`,
          }),
        },
        plainBindings,
      );
      expect(r.status).toBe(201);
    }
    const eleventh = await app.request(
      "https://api.example.invalid/v1/public/contact-sales",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": rlIp },
        body: JSON.stringify({
          contact_email: "rl11@kumiro.example",
          contact_name: "User 11",
          message: "Inquiry 11",
        }),
      },
      plainBindings,
    );
    expect(eleventh.status).toBe(429);
    expect(Number(eleventh.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("GET /admin/commercial/orgs searches by name, slug, owner email, and ID, and filters by status", async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    const { org: activeOrg } = await createStudio(`Nebula Craft ${tag}`);
    const { org: trialOrg } = await createStudio(`Solar Forge ${tag}`);
    const { org: pastDueOrg } = await createStudio(`Lunar Labs ${tag}`);
    const { org: freeOrg } = await createStudio(`Orbit Free ${tag}`);
    const ownerEmail = `nebula-owner-${tag}@kumiro.example`;
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 20 * 86_400_000).toISOString();

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO oauth_identities (id, provider, provider_subject, user_id, email, profile_name, created_at, last_login_at)
         VALUES (?, 'github', ?, ?, ?, 'Nebula Owner', ?, ?)`,
      ).bind(`oi_${tag}`, `gh_${tag}`, activeOrg.createdByUserId, ownerEmail, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           current_period_end, created_at, updated_at, seats, seat_quantity, status, plan_tier,
           billing_interval, first_paid_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'active', ?, ?, ?, 1, 1, 'active', 'pro', 'monthly', ?)`,
      ).bind(
        `sub_act_${tag}`,
        activeOrg.createdByUserId,
        activeOrg.id,
        futureIso,
        nowIso,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           current_period_end, created_at, updated_at, seats, seat_quantity, status, plan_tier,
           billing_interval, trial_ends_at
         ) VALUES (?, ?, ?, 'team_monthly', 'trialing', 'active', ?, ?, ?, 3, 3, 'trialing', 'team', 'monthly', ?)`,
      ).bind(
        `sub_tri_${tag}`,
        trialOrg.createdByUserId,
        trialOrg.id,
        futureIso,
        nowIso,
        nowIso,
        futureIso,
      ),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           created_at, updated_at, seats, seat_quantity, status, plan_tier, billing_interval, grace_until
         ) VALUES (?, ?, ?, 'pro_monthly', 'on_hold', 'grace', ?, ?, 1, 1, 'past_due', 'pro', 'monthly', ?)`,
      ).bind(`sub_pd_${tag}`, pastDueOrg.createdByUserId, pastDueOrg.id, nowIso, nowIso, futureIso),
    ]);

    const bindings = makeBindings();
    const unauth = await app.request(
      "https://api.example.invalid/admin/commercial/orgs",
      {},
      bindings,
    );
    expect(unauth.status).toBe(403);

    const search = async (qs: string) => {
      const r = await app.request(
        `https://api.example.invalid/admin/commercial/orgs?${qs}`,
        { headers: { "cf-access-jwt-assertion": adminJwt } },
        bindings,
      );
      expect(r.status).toBe(200);
      return (await r.json()) as {
        items: Array<{ id: string; status: string; plan_tier: string; owner_email: string | null }>;
      };
    };

    expect(
      (await search(`q=${encodeURIComponent(`Nebula Craft ${tag}`)}`)).items.map((i) => i.id),
    ).toContain(activeOrg.id);
    expect(
      (await search(`q=${encodeURIComponent(`nebula-craft-${tag}`)}`)).items.map((i) => i.id),
    ).toContain(activeOrg.id);
    expect((await search(`q=${encodeURIComponent(ownerEmail)}`)).items.map((i) => i.id)).toContain(
      activeOrg.id,
    );
    expect((await search(`q=${encodeURIComponent(activeOrg.id)}`)).items.map((i) => i.id)).toEqual([
      activeOrg.id,
    ]);

    expect((await search(`q=${tag}&status=active`)).items.map((i) => i.id)).toEqual([activeOrg.id]);
    expect((await search(`q=${tag}&status=trialing`)).items.map((i) => i.id)).toEqual([
      trialOrg.id,
    ]);
    expect((await search(`q=${tag}&status=past_due`)).items.map((i) => i.id)).toEqual([
      pastDueOrg.id,
    ]);
    expect((await search(`q=${tag}&status=free`)).items.map((i) => i.id)).toEqual([freeOrg.id]);

    // Legacy GET /admin/w7/orgs/:orgId also reads unified billing_subscriptions
    const w7Res = await app.request(
      `https://api.example.invalid/admin/w7/orgs/${trialOrg.id}`,
      { headers: { "cf-access-jwt-assertion": adminJwt } },
      bindings,
    );
    expect(w7Res.status).toBe(200);
    const w7Data = (await w7Res.json()) as {
      subscription: { plan_code: string; status: string; seat_quantity: number };
    };
    expect(w7Data.subscription).toMatchObject({
      plan_code: "team",
      status: "trialing",
      seat_quantity: 3,
    });
  });

  it("grant-trial validates inputs, writes trialing row + immutable audit log; override-plan supersedes with audit", async () => {
    const { org } = await createStudio("Trial Override Co");
    const bindings = makeBindings();
    const headers = {
      "cf-access-jwt-assertion": adminJwt,
      "content-type": "application/json",
    };

    // days > 90 rejected
    expect(
      (
        await app.request(
          `https://api.example.invalid/admin/orgs/${org.id}/grant-trial`,
          { method: "POST", headers, body: JSON.stringify({ days: 91, reason: "Too long" }) },
          bindings,
        )
      ).status,
    ).toBe(400);

    // missing/short reason rejected
    expect(
      (
        await app.request(
          `https://api.example.invalid/admin/orgs/${org.id}/grant-trial`,
          { method: "POST", headers, body: JSON.stringify({ days: 14, reason: "abc" }) },
          bindings,
        )
      ).status,
    ).toBe(400);

    // valid grant-trial
    const grantRes = await app.request(
      `https://api.example.invalid/admin/orgs/${org.id}/grant-trial`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          days: 30,
          plan_tier: "pro",
          reason: "Customer onboarding extension",
        }),
      },
      bindings,
    );
    expect(grantRes.status).toBe(200);
    const grantData = (await grantRes.json()) as {
      ok: boolean;
      subscription: {
        status: string;
        entitlement_status: string;
        plan_tier: string;
        trial_ends_at: string;
      };
    };
    expect(grantData.ok).toBe(true);
    expect(grantData.subscription.status).toBe("trialing");
    expect(grantData.subscription.entitlement_status).toBe("active");
    expect(grantData.subscription.plan_tier).toBe("pro");
    expect(Date.parse(grantData.subscription.trial_ends_at)).toBeGreaterThan(
      Date.now() + 29 * 86_400_000,
    );

    const grantAudit = await env.DB.prepare(
      `SELECT actor, action, reason FROM platform_audit WHERE org_id = ? AND action = 'admin.trial_granted'`,
    )
      .bind(org.id)
      .first<{ actor: string; action: string; reason: string }>();
    expect(grantAudit).toEqual({
      actor: ADMIN_EMAIL,
      action: "admin.trial_granted",
      reason: "Customer onboarding extension",
    });

    const immGrant = await env.DB.prepare(
      `SELECT actor_id, action FROM org_immutable_audit_logs WHERE org_id = ? AND action = 'admin.trial_granted'`,
    )
      .bind(org.id)
      .first<{ actor_id: string; action: string }>();
    expect(immGrant).toEqual({ actor_id: ADMIN_EMAIL, action: "admin.trial_granted" });

    // override-plan supersedes trial
    const expiresAt = new Date(Date.now() + 60 * 86_400_000).toISOString();
    const ovRes = await app.request(
      `https://api.example.invalid/admin/orgs/${org.id}/override-plan`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          plan_tier: "team",
          seats: 7,
          reason: "Comped design partner workspace",
          expires_at: expiresAt,
        }),
      },
      bindings,
    );
    expect(ovRes.status).toBe(200);
    const ovData = (await ovRes.json()) as {
      subscription: {
        status: string;
        plan_tier: string;
        seats: number;
        current_period_end: string;
      };
    };
    expect(ovData.subscription).toMatchObject({
      status: "active",
      plan_tier: "team",
      seats: 7,
      current_period_end: expiresAt,
    });

    const oldTrial = await env.DB.prepare(
      `SELECT entitlement_status, status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(`admin_trial:${org.id}`)
      .first<{ entitlement_status: string; status: string }>();
    expect(oldTrial).toEqual({ entitlement_status: "revoked", status: "canceled" });

    const immOv = await env.DB.prepare(
      `SELECT action FROM org_immutable_audit_logs WHERE org_id = ? AND action = 'admin.plan_overridden'`,
    )
      .bind(org.id)
      .first<{ action: string }>();
    expect(immOv?.action).toBe("admin.plan_overridden");
  });

  it("leads list omits plaintext email; reveal decrypts + writes audit log; PATCH updates status", async () => {
    const bindings = makeBindings();
    const secretEmail = `buyer-${crypto.randomUUID().slice(0, 8)}@kumiro.example`;
    const createRes = await app.request(
      "https://api.example.invalid/v1/public/contact-sales",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.35" },
        body: JSON.stringify({
          contact_email: secretEmail,
          contact_name: "Bob Buyer",
          company: "Buyer Corp",
          team_size: 25,
          message: "Need enterprise quote.",
        }),
      },
      bindings,
    );
    expect(createRes.status).toBe(201);
    const { id: leadId } = (await createRes.json()) as { id: string };

    const listRes = await app.request(
      "https://api.example.invalid/admin/commercial/leads",
      { headers: { "cf-access-jwt-assertion": adminJwt } },
      bindings,
    );
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(secretEmail);
    expect(listText).not.toContain("enc:v2:");
    const listData = JSON.parse(listText) as {
      items: Array<{
        id: string;
        contact_name: string;
        has_encrypted_email: boolean;
        status: string;
      }>;
    };
    const match = listData.items.find((l) => l.id === leadId);
    expect(match).toMatchObject({
      id: leadId,
      contact_name: "Bob Buyer",
      has_encrypted_email: true,
      status: "new",
    });

    const revealRes = await app.request(
      `https://api.example.invalid/admin/commercial/leads/${leadId}/reveal`,
      {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({ reason: "Follow-up call scheduled" }),
      },
      bindings,
    );
    expect(revealRes.status).toBe(200);
    const revealed = (await revealRes.json()) as { id: string; contact_email: string };
    expect(revealed.id).toBe(leadId);
    expect(revealed.contact_email).toBe(secretEmail);

    const revealAudit = await env.DB.prepare(
      `SELECT actor, action, target, reason FROM platform_audit WHERE action = 'admin.lead_email_revealed' AND target = ?`,
    )
      .bind(leadId)
      .first<Record<string, unknown>>();
    expect(revealAudit).toEqual({
      actor: ADMIN_EMAIL,
      action: "admin.lead_email_revealed",
      target: leadId,
      reason: "Follow-up call scheduled",
    });
    expect(JSON.stringify(revealAudit)).not.toContain(secretEmail);

    const patchRes = await app.request(
      `https://api.example.invalid/admin/commercial/leads/${leadId}`,
      {
        method: "PATCH",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({ status: "qualified" }),
      },
      bindings,
    );
    expect(patchRes.status).toBe(200);
    const updatedLead = await env.DB.prepare("SELECT status FROM w7_enterprise_leads WHERE id = ?")
      .bind(leadId)
      .first<{ status: string }>();
    expect(updatedLead?.status).toBe("qualified");

    const badPatch = await app.request(
      `https://api.example.invalid/admin/commercial/leads/${leadId}`,
      {
        method: "PATCH",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({ status: "bogus" }),
      },
      bindings,
    );
    expect(badPatch.status).toBe(400);
  });

  it("retry-dodo-cancel enqueues v12_dodo_cancel_retry and writes audit log", async () => {
    const { org } = await createStudio("Cancel Retry Co");
    const subId = `sub_retry_${crypto.randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    const queueSend = vi.fn(async () => {});
    const bindings = makeBindings({ DOMAIN_EVENTS: { send: queueSend } });

    // No pending cancel -> 404
    const noneRes = await app.request(
      `https://api.example.invalid/admin/orgs/${org.id}/retry-dodo-cancel`,
      { method: "POST", headers: { "cf-access-jwt-assertion": adminJwt } },
      bindings,
    );
    expect(noneRes.status).toBe(404);

    await env.DB.prepare(
      `INSERT INTO billing_subscriptions (
         dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
         created_at, updated_at, seats, seat_quantity, status, plan_tier, billing_interval, dodo_cancel_pending
       ) VALUES (?, ?, ?, 'pro_monthly', 'refunded', 'revoked', ?, ?, 1, 1, 'refunded', 'pro', 'monthly', 1)`,
    )
      .bind(subId, org.createdByUserId, org.id, nowIso, nowIso)
      .run();

    const retryRes = await app.request(
      `https://api.example.invalid/admin/orgs/${org.id}/retry-dodo-cancel`,
      {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({ reason: "Upstream timeout cleared" }),
      },
      bindings,
    );
    expect(retryRes.status).toBe(200);
    expect(queueSend).toHaveBeenCalledWith({
      kind: "v12_dodo_cancel_retry",
      org_id: org.id,
      dodo_subscription_id: subId,
    });

    const audit = await env.DB.prepare(
      `SELECT action, target, reason FROM platform_audit WHERE org_id = ? AND action = 'admin.dodo_cancel_retry_requested'`,
    )
      .bind(org.id)
      .first<{ action: string; target: string; reason: string }>();
    expect(audit).toEqual({
      action: "admin.dodo_cancel_retry_requested",
      target: subId,
      reason: "Upstream timeout cleared",
    });
  });

  it("W7 abuse lock revokes active RoomDO and AgentDO WebSockets", async () => {
    const { store, org } = await createStudio("Abuse Socket Co");
    const room = await store.createRoom(org.id, { name: "Active Room", departmentId: null });
    const emp = await hire(store, org.id, "Active Agent");
    const revokedRooms: string[] = [];
    const revokedAgents: string[] = [];
    const invalidatedOrgs: string[] = [];

    const bindings = makeBindings({
      ORGANIZATION: {
        getByName: (name: string) => ({
          invalidateControlCache: async () => {
            invalidatedOrgs.push(name);
          },
        }),
      },
      ROOM: {
        getByName: (name: string) => ({
          revokeActorSockets: async () => {
            revokedRooms.push(name);
          },
        }),
      },
      AGENT: {
        getByName: (name: string) => ({
          revokeAllSockets: async () => {
            revokedAgents.push(name);
          },
        }),
      },
    });

    const res = await app.request(
      `https://api.example.invalid/admin/w7/orgs/${org.id}/abuse-lock`,
      {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({ locked: true, reason: "Abuse spike detected" }),
      },
      bindings,
    );
    expect(res.status).toBe(200);
    expect(invalidatedOrgs).toContain(`org:${org.id}`);
    expect(revokedRooms).toContain(`room:${org.id}:${room.id}`);
    expect(revokedAgents).toContain(`agent:${org.id}:${emp.id}`);
  });

  it("GET /admin/commercial/funnel returns real non-zero counts reflecting DB rows", async () => {
    const { store, org } = await createStudio("Funnel Co");
    await hire(store, org.id, "Funnel Agent");
    const nowIso = new Date().toISOString();
    const tag = crypto.randomUUID().slice(0, 8);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO billing_checkout_requests (
           user_id, org_id, idempotency_key, plan_code, status, created_at, updated_at, seats
         ) VALUES (?, ?, ?, 'pro_monthly', 'created', ?, ?, 1)`,
      ).bind(org.createdByUserId, org.id, `chk-${tag}-0001`, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           created_at, updated_at, seats, seat_quantity, status, plan_tier, billing_interval, first_paid_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'active', ?, ?, 1, 1, 'active', 'pro', 'monthly', ?)`,
      ).bind(`sub_fun_${tag}`, org.createdByUserId, org.id, nowIso, nowIso, nowIso),
    ]);

    const res = await app.request(
      "https://api.example.invalid/admin/commercial/funnel",
      { headers: { "cf-access-jwt-assertion": adminJwt } },
      makeBindings(),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      stages: Array<{ stage: string; count: number }>;
      counts_by_stage: Record<string, number>;
    };
    expect(data.stages.map((s) => s.stage)).toEqual([
      "signup",
      "workspace_created",
      "first_agent_connected",
      "checkout_started",
      "subscription_paid",
    ]);
    for (const stage of data.stages) {
      expect(stage.count).toBeGreaterThanOrEqual(1);
    }
  });
});
