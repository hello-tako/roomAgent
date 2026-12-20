import { createId, sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { registerControlPlaneRoutes } from "../src/control-plane";
import { formatCurrencyMinorUnits, renderSystemEmailTemplate } from "../src/email-templates";
import { handleQueue } from "../src/events/consumer";
import { DOMAIN_EVENTS_QUEUE } from "../src/events/names";
import { registerPlatformAdmin } from "../src/platform-admin";
import { registerW7TeamEnterpriseGrowthRoutes } from "../src/w7-team-enterprise-growth";
import {
  processTransactionalEmailJob,
  registerW8StatusEmailRoutes,
  sweepDodoCancelPending,
  sweepExpiredGraceSubscriptions,
  sweepPaymentFailedDunningEmails,
  sweepPlanHistoryRetention,
  sweepTrialExpiringEmails,
  type ApiApp as W8ApiApp,
} from "../src/w8-status-emails";
import { createStudio, organizationStub } from "./helpers";

const ISSUER = "https://kumiro-gate-e-test.cloudflareaccess.com";
const ADMIN_AUD = "e".repeat(64);
const CONSOLE_AUD = "f".repeat(64);
const ADMIN_EMAIL = "ops-gate-e@example.invalid";
const TEST_KMS_MATERIAL = "placeholder-gate-e-kms-test-material-only";
const TEST_TURNSTILE_MATERIAL = "placeholder-gate-e-turnstile-material";
const TEST_RATE_SALT = "placeholder-gate-e-rate-salt";

type Vars = { Bindings: Env; Variables: { requestId: string } };
const app = new Hono<Vars>();
app.use("*", async (c, next) => {
  c.set("requestId", `req_${crypto.randomUUID().replaceAll("-", "")}`);
  await next();
});
registerControlPlaneRoutes(app);
registerW7TeamEnterpriseGrowthRoutes(app);
registerW8StatusEmailRoutes(app as unknown as W8ApiApp);
registerPlatformAdmin(app);

let signingKey: CryptoKey;
let adminJwt: string;
let siteverifyPayload: Record<string, unknown> = {
  success: true,
  hostname: "kumiro.dev",
  action: "contact_sales",
};
let dodoCancelStatus = 200;
let dodoCancelCalls = 0;

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function signJwt(audience: string, email: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const enc = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
  const msg = `${enc({ alg: "RS256", kid: "gate-e-kid" })}.${enc({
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
    W7_ENTERPRISE_ENABLED: "1",
    W8_SYSTEM_EMAILS_ENABLED: "1",
    KMS_MASTER_KEK: TEST_KMS_MATERIAL,
    WAITLIST_RATE_SALT: TEST_RATE_SALT,
    LANDING_ORIGIN: "https://kumiro.dev",
    WEB_ORIGIN: "https://console.kumiro.dev",
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete base[k];
    else base[k] = v;
  }
  return base as unknown as Env;
}

function makeQueueMessage(body: unknown) {
  let acked = 0;
  const retries: unknown[] = [];
  const message = {
    id: `msg_${crypto.randomUUID()}`,
    timestamp: new Date(),
    body,
    attempts: 1,
    ack() {
      acked += 1;
    },
    retry(opts?: unknown) {
      retries.push(opts ?? true);
    },
  } as unknown as Message<unknown>;
  return {
    message,
    get acked() {
      return acked;
    },
    retries,
  };
}

function makeBatch(messages: Message<unknown>[]): MessageBatch<unknown> {
  return {
    queue: DOMAIN_EVENTS_QUEUE,
    messages,
    ackAll() {},
    retryAll() {},
  } as unknown as MessageBatch<unknown>;
}

async function issueHumanToken(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (!issued.token) throw new Error(`Failed to issue session: ${issued.reason}`);
  return issued.token;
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
      return Response.json({ keys: [{ ...pubJwk, kid: "gate-e-kid", alg: "RS256" }] });
    }
    if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      return Response.json(siteverifyPayload);
    }
    if (url.startsWith("https://test.dodopayments.com/subscriptions/")) {
      dodoCancelCalls += 1;
      return new Response("", { status: dodoCancelStatus });
    }
    throw new Error(`Unexpected outbound fetch: ${url}`);
  });
  adminJwt = await signJwt(ADMIN_AUD, ADMIN_EMAIL);
  await env.DB.prepare("INSERT OR IGNORE INTO platform_admins (email, created_at) VALUES (?, ?)")
    .bind(ADMIN_EMAIL, new Date().toISOString())
    .run();
});

afterEach(() => {
  siteverifyPayload = { success: true, hostname: "kumiro.dev", action: "contact_sales" };
  dodoCancelStatus = 200;
  dodoCancelCalls = 0;
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("M1 Gate E: Backend Ops / Email / SCIM / ContactSales / History / Principal", () => {
  it("BE-H7 & BE-L3: override-plan enforces canonical seat bounds, rejects past expires_at, and queues cancel only for real Dodo subs", async () => {
    const { org } = await createStudio("Gate E Override Co");
    const tag = crypto.randomUUID().slice(0, 8);
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const realSubId = `sub_gatee_${tag}`;
    const trialSubId = `admin_trial:${org.id}`;
    const queued: unknown[] = [];
    const bindings = makeBindings({
      DOMAIN_EVENTS: {
        async send(msg: unknown) {
          queued.push(msg);
        },
      },
    });
    const headers = {
      "cf-access-jwt-assertion": adminJwt,
      "content-type": "application/json",
    };

    for (const badBody of [
      { plan_tier: "free", seats: 2, reason: "Out of bounds free seats" },
      { plan_tier: "pro", seats: 2, reason: "Out of bounds pro seats" },
      { plan_tier: "team", seats: 1, reason: "Below team min seats" },
      { plan_tier: "team", seats: 201, reason: "Above team max seats" },
      { plan_tier: "pro", expires_at: "not-a-timestamp", reason: "Bad expiry format" },
      {
        plan_tier: "pro",
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        reason: "Past expiry timestamp",
      },
    ]) {
      const res = await app.request(
        `https://api.example.invalid/admin/orgs/${org.id}/override-plan`,
        { method: "POST", headers, body: JSON.stringify(badBody) },
        bindings,
      );
      expect(res.status, JSON.stringify(badBody)).toBe(400);
      const data = (await res.json()) as { error?: { code?: string } };
      expect(data.error?.code).toBe("INVALID_INPUT");
    }

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           current_period_end, created_at, updated_at, seats, seat_quantity, status, plan_tier, billing_interval
         ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'active', ?, ?, ?, 1, 1, 'active', 'pro', 'monthly')`,
      ).bind(realSubId, org.createdByUserId, org.id, futureIso, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           current_period_end, created_at, updated_at, seats, seat_quantity, status, plan_tier, billing_interval, trial_ends_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'trialing', 'active', ?, ?, ?, 1, 1, 'trialing', 'pro', 'monthly', ?)`,
      ).bind(trialSubId, org.createdByUserId, org.id, futureIso, nowIso, nowIso, futureIso),
    ]);

    // Omit seats on team -> defaults to canonical minSeats (2)
    const okRes = await app.request(
      `https://api.example.invalid/admin/orgs/${org.id}/override-plan`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          plan_tier: "team",
          expires_at: futureIso,
          reason: "Comped partner upgrade",
        }),
      },
      bindings,
    );
    expect(okRes.status).toBe(200);
    const okData = (await okRes.json()) as {
      ok: boolean;
      queued_cancellations: number;
      subscription: { seats: number; plan_tier: string };
    };
    expect(okData.ok).toBe(true);
    expect(okData.queued_cancellations).toBe(1);
    expect(okData.subscription.seats).toBe(2);
    expect(okData.subscription.plan_tier).toBe("team");
    expect(queued).toEqual([
      { kind: "v12_dodo_cancel_retry", org_id: org.id, dodo_subscription_id: realSubId },
    ]);

    const realRow = await env.DB.prepare(
      `SELECT dodo_cancel_pending, status, entitlement_status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(realSubId)
      .first<Record<string, unknown>>();
    const trialRow = await env.DB.prepare(
      `SELECT dodo_cancel_pending, status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(trialSubId)
      .first<Record<string, unknown>>();
    expect(realRow).toEqual({
      dodo_cancel_pending: 1,
      status: "canceled",
      entitlement_status: "revoked",
    });
    expect(trialRow).toEqual({ dodo_cancel_pending: 0, status: "canceled" });
  });

  it("BE-L6: retry-dodo-cancel writes platform_audit before calling DOMAIN_EVENTS.send", async () => {
    const { org } = await createStudio("Gate E Audit Order Co");
    const subId = `sub_order_${crypto.randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO billing_subscriptions (
         dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
         created_at, updated_at, seats, seat_quantity, status, plan_tier, billing_interval, dodo_cancel_pending
       ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'revoked', ?, ?, 1, 1, 'canceled', 'pro', 'monthly', 1)`,
    )
      .bind(subId, org.createdByUserId, org.id, nowIso, nowIso)
      .run();

    // Fail DB.batch -> queue must NOT be called
    let sentOnFail = 0;
    const failingDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async () => {
            throw new Error("simulated D1 write failure");
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const failRes = await app.request(
      `https://api.example.invalid/admin/orgs/${org.id}/retry-dodo-cancel`,
      { method: "POST", headers: { "cf-access-jwt-assertion": adminJwt } },
      makeBindings({
        DB: failingDb,
        DOMAIN_EVENTS: {
          async send() {
            sentOnFail += 1;
          },
        },
      }),
    );
    expect(failRes.status).toBe(503);
    expect(sentOnFail).toBe(0);

    // Succeed -> audit row already exists when queue.send runs
    let auditPresentDuringSend = false;
    const okRes = await app.request(
      `https://api.example.invalid/admin/orgs/${org.id}/retry-dodo-cancel`,
      { method: "POST", headers: { "cf-access-jwt-assertion": adminJwt } },
      makeBindings({
        DOMAIN_EVENTS: {
          async send() {
            const row = await env.DB.prepare(
              `SELECT id FROM platform_audit WHERE org_id = ? AND action = 'admin.dodo_cancel_retry_requested' LIMIT 1`,
            )
              .bind(org.id)
              .first<{ id: string }>();
            auditPresentDuringSend = Boolean(row?.id);
          },
        },
      }),
    );
    expect(okRes.status).toBe(200);
    expect(auditPresentDuringSend).toBe(true);
  });

  it("BE-M12: funnel excludes admin_override/admin_trial and org search matches secondary owner emails", async () => {
    const bindings = makeBindings();
    const beforeFunnel = (await (
      await app.request(
        "https://api.example.invalid/admin/commercial/funnel",
        { headers: { "cf-access-jwt-assertion": adminJwt } },
        bindings,
      )
    ).json()) as { counts_by_stage: { subscription_paid: number } };

    const tag = crypto.randomUUID().slice(0, 8);
    const { org: overrideOrg } = await createStudio(`Gate E Override Funnel ${tag}`);
    const { org: trialOrg } = await createStudio(`Gate E Trial Funnel ${tag}`);
    const { org: paidOrg } = await createStudio(`Gate E Real Paid ${tag}`);
    const nowIso = new Date().toISOString();
    const primaryEmail = `primary-${tag}@kumiro.example`;
    const secondaryEmail = `secondary-alias-${tag}@kumiro.example`;

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           created_at, updated_at, seats, seat_quantity, status, plan_tier, billing_interval
         ) VALUES (?, ?, ?, 'pro_monthly', 'admin_override', 'active', ?, ?, 1, 1, 'active', 'pro', 'monthly')`,
      ).bind(
        `admin_override:${overrideOrg.id}`,
        overrideOrg.createdByUserId,
        overrideOrg.id,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           created_at, updated_at, seats, seat_quantity, status, plan_tier, billing_interval
         ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'active', ?, ?, 1, 1, 'active', 'pro', 'monthly')`,
      ).bind(`admin_trial:${trialOrg.id}`, trialOrg.createdByUserId, trialOrg.id, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           created_at, updated_at, seats, seat_quantity, status, plan_tier, billing_interval, first_paid_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'active', ?, ?, 1, 1, 'active', 'pro', 'monthly', ?)`,
      ).bind(`sub_paid_${tag}`, paidOrg.createdByUserId, paidOrg.id, nowIso, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
      ).bind(primaryEmail, paidOrg.createdByUserId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO oauth_identities (id, provider, provider_subject, user_id, email, profile_name, created_at, last_login_at)
         VALUES (?, 'github', ?, ?, ?, 'Secondary User', ?, ?)`,
      ).bind(
        `oi_sec_${tag}`,
        `gh_sec_${tag}`,
        paidOrg.createdByUserId,
        secondaryEmail,
        nowIso,
        nowIso,
      ),
    ]);

    const afterFunnel = (await (
      await app.request(
        "https://api.example.invalid/admin/commercial/funnel",
        { headers: { "cf-access-jwt-assertion": adminJwt } },
        bindings,
      )
    ).json()) as { counts_by_stage: { subscription_paid: number } };
    expect(afterFunnel.counts_by_stage.subscription_paid).toBe(
      beforeFunnel.counts_by_stage.subscription_paid + 1,
    );

    const searchRes = await app.request(
      `https://api.example.invalid/admin/commercial/orgs?q=${encodeURIComponent(secondaryEmail)}`,
      { headers: { "cf-access-jwt-assertion": adminJwt } },
      bindings,
    );
    expect(searchRes.status).toBe(200);
    const searchData = (await searchRes.json()) as {
      items: Array<{ id: string; owner_email: string | null }>;
    };
    expect(searchData.items.map((i) => i.id)).toContain(paidOrg.id);
    expect(searchData.items.find((i) => i.id === paidOrg.id)?.owner_email).toBe(primaryEmail);
  });

  it("BE-H8: formats minor units, avoids misleading $8.00, reads dunning_attempt, and maps Team plan_name in trial_expiring", async () => {
    expect(formatCurrencyMinorUnits(8000, "USD")).toBe("$80.00");
    expect(formatCurrencyMinorUnits(1000, "JPY")).toBe("¥1,000");
    expect(formatCurrencyMinorUnits(5000, "KRW")).toBe("₩5,000");

    const receipt = renderSystemEmailTemplate("invoice_receipt", "en", {
      org_name: "Acme",
      total_cents: 8000,
      tax_cents: 500,
      currency: "USD",
      plan_name: "Pro ($8/mo or $80/yr)",
    });
    expect(receipt.subject).toContain("$80.00");
    expect(receipt.text).toContain("$80.00");
    expect(receipt.text).toContain("$5.00");
    expect(receipt.text).toContain("Pro ($8/mo or $80/yr)");
    expect(receipt.text).not.toContain("$8.00");

    const receiptMissing = renderSystemEmailTemplate(
      "invoice_receipt",
      "en",
      { org_name: "Acme" },
      { deployed: true },
    );
    expect(receiptMissing.text).toContain("See invoice");
    expect(receiptMissing.text).not.toContain("$8.00");

    const dunning = renderSystemEmailTemplate("payment_failed_dunning", "en", {
      org_name: "Acme",
      dunning_attempt: 2,
      billing_url: "https://console.kumiro.dev/app/billing",
    });
    expect(dunning.subject).toContain("attempt 2");
    expect(dunning.text).toContain("https://console.kumiro.dev/app/billing");

    // Defaults billing_url & console_url to WEB_ORIGIN in processTransactionalEmailJob
    const { org } = await createStudio("Gate E Email URLs Co");
    const delivered: Array<{ text?: string; subject?: string }> = [];
    const emailEnv = makeBindings({
      ENV: "prod-kumiro",
      WEB_ORIGIN: "https://console.kumiro.dev",
      EMAIL: {
        async send(msg: { text?: string; subject?: string }) {
          delivered.push(msg);
          return { messageId: `cf_${delivered.length}` };
        },
      },
    });
    const dunningJob = await processTransactionalEmailJob(emailEnv, {
      kind: "v12_system_email",
      org_id: org.id,
      to_email: "owner@example.invalid",
      template_code: "payment_failed_dunning",
      locale: "en",
      idempotency_key: `gate_e_dun_${crypto.randomUUID().slice(0, 8)}`,
      vars: { dunning_attempt: 2 },
    });
    expect(dunningJob.ok).toBe(true);
    expect(delivered[0]?.text).toContain("https://console.kumiro.dev/app/billing");
    expect(delivered[0]?.subject).toContain("attempt 2");

    const welcomeJob = await processTransactionalEmailJob(emailEnv, {
      kind: "v12_system_email",
      org_id: org.id,
      to_email: "owner@example.invalid",
      template_code: "welcome",
      locale: "en",
      idempotency_key: `gate_e_wel_${crypto.randomUUID().slice(0, 8)}`,
    });
    expect(welcomeJob.ok).toBe(true);
    expect(delivered[1]?.text).toContain("https://console.kumiro.dev/app");

    // sweepTrialExpiringEmails maps team_monthly to Team plan_name
    const nowMs = Date.parse("2026-12-17T12:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();
    const { org: teamOrg } = await createStudio("Gate E Team Trial Co");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
      ).bind("team-trial@example.invalid", teamOrg.createdByUserId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, trial_ends_at, created_at, updated_at
         ) VALUES (?, ?, ?, 'team_monthly', 'trialing', 'active', 'trialing', 'team', ?, ?, ?)`,
      ).bind(
        `sub_team_tr_${crypto.randomUUID().slice(0, 8)}`,
        teamOrg.createdByUserId,
        teamOrg.id,
        new Date(nowMs + 86_400_000).toISOString(),
        nowIso,
        nowIso,
      ),
    ]);
    const queued: Array<{ org_id?: string; variables?: Record<string, unknown> }> = [];
    await sweepTrialExpiringEmails(
      makeBindings({
        DOMAIN_EVENTS: {
          async send(msg: { org_id?: string; variables?: Record<string, unknown> }) {
            queued.push(msg);
          },
        },
      }),
      nowMs,
    );
    const teamMsg = queued.find((m) => m.org_id === teamOrg.id);
    expect(teamMsg?.variables?.plan_name).toBe("Team ($20/seat/mo or $200/seat/yr)");
    expect(teamMsg?.variables?.billing_url).toBe("https://console.kumiro.dev/app/billing");
  });

  it("BE-H9: blocks direct queue sends when W8_SYSTEM_EMAILS_ENABLED=0 and enforces 60/hr per-org cap", async () => {
    const { org } = await createStudio("Gate E Email Gate Co");
    let sends = 0;
    const mockEmail = {
      async send() {
        sends += 1;
        return { messageId: `cf_${sends}` };
      },
    };
    const job = {
      kind: "v12_system_email" as const,
      org_id: org.id,
      to_email: "blocked@example.invalid",
      template_code: "welcome" as const,
      locale: "en" as const,
      idempotency_key: `gate_e_flag_${crypto.randomUUID().slice(0, 8)}`,
    };
    const disabledEnv = makeBindings({ W8_SYSTEM_EMAILS_ENABLED: "0", EMAIL: mockEmail });
    const res = await processTransactionalEmailJob(disabledEnv, job);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.retryable).toBe(false);
      expect(res.code).toBe("FEATURE_DISABLED");
    }
    const qMsg = makeQueueMessage(job);
    await handleQueue(makeBatch([qMsg.message]), disabledEnv);
    expect(qMsg.acked).toBe(1);
    expect(qMsg.retries).toHaveLength(0);
    expect(sends).toBe(0);

    // Seed 60 sent outbox rows in the last hour -> 61st is rate-limited (non-retryable)
    const nowIso = new Date().toISOString();
    const inserts: D1PreparedStatement[] = [];
    for (let i = 0; i < 60; i += 1) {
      inserts.push(
        env.DB.prepare(
          `INSERT INTO w8_system_email_outbox (
             id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
             from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at, claimed_at
           ) VALUES (?, ?, 'welcome', 'en', 'hash_cap', 'cloudflare_sent', 'cloudflare', 'mail.kumiro.dev', 'S', 'T', '<p>H</p>', ?, NULL, ?, NULL)`,
        ).bind(`eml_cap_${org.id.slice(4, 12)}_${i}`, org.id, `cap_key_${i}`, nowIso),
      );
    }
    await env.DB.batch(inserts);

    const enabledEnv = makeBindings({ W8_SYSTEM_EMAILS_ENABLED: "1", EMAIL: mockEmail });
    const limited = await processTransactionalEmailJob(enabledEnv, job);
    expect(limited.ok).toBe(false);
    if (!limited.ok) {
      expect(limited.retryable).toBe(false);
      expect(limited.code).toBe("RATE_LIMITED");
      expect(limited.status).toBe(429);
    }
    expect(sends).toBe(0);

    // Already-sent duplicate still deduplicates cleanly
    const dup = await processTransactionalEmailJob(enabledEnv, {
      ...job,
      idempotency_key: "cap_key_0",
    });
    expect(dup.ok).toBe(true);
    if (dup.ok) expect(dup.status).toBe("deduplicated");
  });

  it("BE-M1: clears synthetic IDs in sweep/consumer, clears permanent 422, and bumps updated_at on retryable 503", async () => {
    const { org } = await createStudio("Gate E Cancel Sweep Co");
    const tag = crypto.randomUUID().slice(0, 8);
    const oldIso = "2020-01-01T00:00:00.000Z";
    const syntheticIds = [
      `admin_trial:${org.id}`,
      `admin_override:${org.id}`,
      `legacy_v2:${org.id}`,
      `sub_local_${tag}`,
      `sub_local:${tag}`,
    ];
    const real422 = `sub_p422_${tag}`;
    const real503 = `sub_p503_${tag}`;
    const stmts = [...syntheticIds, real422, real503].map((id) =>
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           created_at, updated_at, seats, seat_quantity, status, plan_tier, billing_interval, dodo_cancel_pending
         ) VALUES (?, ?, ?, 'pro_monthly', 'active', 'revoked', ?, ?, 1, 1, 'canceled', 'pro', 'monthly', 1)`,
      ).bind(id, org.createdByUserId, org.id, oldIso, oldIso),
    );
    await env.DB.batch(stmts);

    const queued: Array<{ dodo_subscription_id?: string }> = [];
    await sweepDodoCancelPending(
      makeBindings({
        DOMAIN_EVENTS: {
          async send(msg: { dodo_subscription_id?: string }) {
            queued.push(msg);
          },
        },
      }),
    );
    for (const syn of syntheticIds) {
      const row = await env.DB.prepare(
        `SELECT dodo_cancel_pending FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
      )
        .bind(syn)
        .first<{ dodo_cancel_pending: number }>();
      expect(row?.dodo_cancel_pending, syn).toBe(0);
      expect(queued.some((m) => m.dodo_subscription_id === syn)).toBe(false);
    }

    // Permanent 422 clears flag & records provider_status
    dodoCancelStatus = 422;
    const dodoEnv = makeBindings({
      ENV: "staging-kumiro",
      DODO_PAYMENTS_API_KEY: "placeholder-gate-e-dodo-key",
    });
    const m422 = makeQueueMessage({
      kind: "v12_dodo_cancel_retry",
      org_id: org.id,
      dodo_subscription_id: real422,
    });
    await handleQueue(makeBatch([m422.message]), dodoEnv);
    expect(m422.acked).toBe(1);
    const row422 = await env.DB.prepare(
      `SELECT dodo_cancel_pending, provider_status FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(real422)
      .first<{ dodo_cancel_pending: number; provider_status: string }>();
    expect(row422).toEqual({ dodo_cancel_pending: 0, provider_status: "cancel_rejected_422" });

    // Retryable 503 bumps updated_at and retries
    await env.DB.prepare(
      `UPDATE billing_subscriptions SET updated_at = ? WHERE dodo_subscription_id = ?`,
    )
      .bind(oldIso, real503)
      .run();
    dodoCancelStatus = 503;
    const m503 = makeQueueMessage({
      kind: "v12_dodo_cancel_retry",
      org_id: org.id,
      dodo_subscription_id: real503,
    });
    await handleQueue(makeBatch([m503.message]), dodoEnv);
    expect(m503.retries).toHaveLength(1);
    const row503 = await env.DB.prepare(
      `SELECT dodo_cancel_pending, updated_at FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(real503)
      .first<{ dodo_cancel_pending: number; updated_at: string }>();
    expect(row503?.dodo_cancel_pending).toBe(1);
    expect(row503?.updated_at && row503.updated_at > oldIso).toBe(true);
    expect(dodoCancelCalls).toBe(2);
  });

  it("BE-M4 & BE-L4: grace expiry resets columns, queues cancel + notice email; missing-email sweeps write no_recipient marker", async () => {
    const nowMs = Date.parse("2026-12-17T12:00:00.000Z");
    const nowIso = new Date(nowMs).toISOString();
    const expiredGrace = new Date(nowMs - 60_000).toISOString();
    const tag = crypto.randomUUID().slice(0, 8);
    const { org: realOrg } = await createStudio(`Gate E Grace Real ${tag}`);
    const { org: localOrg } = await createStudio(`Gate E Grace Local ${tag}`);
    const { org: noEmailOrg } = await createStudio(`Gate E No Email ${tag}`);
    const realSub = `sub_grace_${tag}`;
    const localSub = `sub_local_grace_${tag}`;
    const noEmailTrialSub = `sub_noem_tr_${tag}`;
    const noEmailDunSub = `sub_noem_dn_${tag}`;
    const soonIso = new Date(nowMs + 86_400_000).toISOString();

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
      ).bind("grace-real@example.invalid", realOrg.createdByUserId, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, seats, seat_quantity, dunning_attempt, next_retry_at,
           cancel_at_period_end, pending_plan_change_json, grace_until, created_at, updated_at
         ) VALUES (?, ?, ?, 'team_monthly', 'past_due', 'grace', 'past_due', 'team', 5, 5, 2, ?, 1, '{"plan":"pro"}', ?, ?, ?)`,
      ).bind(realSub, realOrg.createdByUserId, realOrg.id, nowIso, expiredGrace, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, seats, seat_quantity, grace_until, created_at, updated_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'past_due', 'grace', 'past_due', 'pro', 2, 2, ?, ?, ?)`,
      ).bind(localSub, localOrg.createdByUserId, localOrg.id, expiredGrace, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, trial_ends_at, created_at, updated_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'trialing', 'active', 'trialing', 'pro', ?, ?, ?)`,
      ).bind(noEmailTrialSub, noEmailOrg.createdByUserId, noEmailOrg.id, soonIso, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions (
           dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
           status, plan_tier, grace_until, created_at, updated_at
         ) VALUES (?, ?, ?, 'pro_monthly', 'past_due', 'grace', 'past_due', 'pro', ?, ?, ?)`,
      ).bind(noEmailDunSub, noEmailOrg.createdByUserId, noEmailOrg.id, soonIso, nowIso, nowIso),
    ]);

    const queued: Array<Record<string, unknown>> = [];
    const sweepEnv = makeBindings({
      BILLING_ENABLED: "1",
      W8_SYSTEM_EMAILS_ENABLED: "1",
      DOMAIN_EVENTS: {
        async send(msg: Record<string, unknown>) {
          queued.push(msg);
        },
      },
    });
    const res = await sweepExpiredGraceSubscriptions(sweepEnv, nowMs);
    expect(res.downgraded).toBeGreaterThanOrEqual(2);

    const realAfter = await env.DB.prepare(
      `SELECT status, plan_code, plan_tier, entitlement_status, grace_until, seats, seat_quantity,
              dunning_attempt, next_retry_at, cancel_at_period_end, pending_plan_change_json, dodo_cancel_pending
       FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(realSub)
      .first<Record<string, unknown>>();
    expect(realAfter).toEqual({
      status: "free",
      plan_code: "free",
      plan_tier: "free",
      entitlement_status: "revoked",
      grace_until: null,
      seats: 1,
      seat_quantity: 1,
      dunning_attempt: 0,
      next_retry_at: null,
      cancel_at_period_end: 0,
      pending_plan_change_json: null,
      dodo_cancel_pending: 1,
    });
    const localAfter = await env.DB.prepare(
      `SELECT dodo_cancel_pending FROM billing_subscriptions WHERE dodo_subscription_id = ?`,
    )
      .bind(localSub)
      .first<{ dodo_cancel_pending: number }>();
    expect(localAfter?.dodo_cancel_pending).toBe(0);
    expect(
      queued.some((m) => m.kind === "v12_dodo_cancel_retry" && m.dodo_subscription_id === realSub),
    ).toBe(true);
    expect(
      queued.some(
        (m) =>
          m.kind === "v12_system_email" &&
          m.template_code === "payment_failed_dunning" &&
          m.idempotency_key === `grace_expired:${realOrg.id}:${realSub}`,
      ),
    ).toBe(true);

    // BE-L4: missing-email orgs get 'no_recipient' marker preserved by retention sweep
    await sweepTrialExpiringEmails(sweepEnv, nowMs);
    await sweepPaymentFailedDunningEmails(sweepEnv, nowMs);
    await sweepPlanHistoryRetention(sweepEnv, nowMs);
    const trialMarker = await env.DB.prepare(
      `SELECT outbox_id FROM w8_email_idempotency WHERE org_id = ? AND idempotency_key = ?`,
    )
      .bind(noEmailOrg.id, `trial_3d:${noEmailOrg.id}:${noEmailTrialSub}`)
      .first<{ outbox_id: string }>();
    const dunMarker = await env.DB.prepare(
      `SELECT outbox_id FROM w8_email_idempotency WHERE org_id = ? AND idempotency_key = ?`,
    )
      .bind(noEmailOrg.id, `dunning_d5:${noEmailOrg.id}:${noEmailDunSub}:${soonIso}`)
      .first<{ outbox_id: string }>();
    expect(trialMarker?.outbox_id).toBe("no_recipient");
    expect(dunMarker?.outbox_id).toBe("no_recipient");
  });

  it("BE-H11: SCIM PATCH/PUT reactivation of suspended user returns 402 when seat limit is reached", async () => {
    const { org } = await createStudio("Gate E SCIM Seat Co");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const scimEnv = makeBindings({ BILLING_ENABLED: "1", W7_ENTERPRISE_ENABLED: "1" });

    const tokRes = await app.request(
      `https://api.example.invalid/orgs/${org.id}/enterprise/scim/tokens`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "gate-e-scim" }),
      },
      scimEnv,
    );
    expect(tokRes.status).toBe(201);
    const { scim_token } = (await tokRes.json()) as { scim_token: string };

    // Create suspended SCIM user (allowed on 1-seat Free plan)
    const createRes = await app.request(
      "https://api.example.invalid/v1/scim/v2/Users",
      {
        method: "POST",
        headers: { authorization: `Bearer ${scim_token}`, "content-type": "application/json" },
        body: JSON.stringify({ userName: "suspended-scim@example.invalid", active: false }),
      },
      scimEnv,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    const patchRes = await app.request(
      `https://api.example.invalid/v1/scim/v2/Users/${created.id}`,
      {
        method: "PATCH",
        headers: { authorization: `Bearer ${scim_token}`, "content-type": "application/json" },
        body: JSON.stringify({ active: true }),
      },
      scimEnv,
    );
    expect(patchRes.status).toBe(402);

    const putRes = await app.request(
      `https://api.example.invalid/v1/scim/v2/Users/${created.id}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${scim_token}`, "content-type": "application/json" },
        body: JSON.stringify({ userName: "suspended-scim@example.invalid", active: true }),
      },
      scimEnv,
    );
    expect(putRes.status).toBe(402);
  });

  it("BE-H13: contact-sales fails closed 503 on deployed missing Turnstile, checks hostname/action, and enforces global cap", async () => {
    const payload = {
      contact_email: "lead@kumiro.example",
      contact_name: "Lead User",
      message: "Checking Turnstile hardening.",
      turnstile_token: "placeholder-gate-e-token",
    };

    const missingTs = await app.request(
      "https://api.example.invalid/v1/public/contact-sales",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.1" },
        body: JSON.stringify(payload),
      },
      makeBindings({ ENV: "prod-kumiro", TURNSTILE_SECRET_KEY: undefined }),
    );
    expect(missingTs.status).toBe(503);
    expect(((await missingTs.json()) as { error?: { code?: string } }).error?.code).toBe(
      "TURNSTILE_UNCONFIGURED",
    );

    const prodTsEnv = makeBindings({
      ENV: "prod-kumiro",
      TURNSTILE_SECRET_KEY: TEST_TURNSTILE_MATERIAL,
      LANDING_ORIGIN: "https://kumiro.dev",
    });

    for (const badPayload of [
      { success: true, hostname: "evil.example", action: "contact_sales" },
      { success: true, hostname: "localhost", action: "contact_sales" },
      { success: true, hostname: "kumiro.dev", action: "waitlist" },
      { success: true, action: "contact_sales" },
      { success: true, hostname: "kumiro.dev" },
      { success: true, hostname: "kumiro.dev", action: null },
      { success: true, hostname: "kumiro.dev", action: "   " },
    ]) {
      siteverifyPayload = badPayload;
      const res = await app.request(
        "https://api.example.invalid/v1/public/contact-sales",
        {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.2" },
          body: JSON.stringify(payload),
        },
        prodTsEnv,
      );
      expect(res.status, JSON.stringify(badPayload)).toBe(403);
      expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe(
        "VERIFICATION_FAILED",
      );
    }

    siteverifyPayload = { success: true, hostname: "kumiro.dev", action: "contact_sales" };
    const okRes = await app.request(
      "https://api.example.invalid/v1/public/contact-sales",
      {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.3" },
        body: JSON.stringify(payload),
      },
      prodTsEnv,
    );
    expect(okRes.status).toBe(201);

    // BE-H13b: per-IP cap runs BEFORE global cap so one abusive IP cannot burn the global bucket
    const minute = Math.floor(Date.now() / 60_000);
    const window = minute - (minute % 60);
    try {
      await env.DB.prepare(
        `DELETE FROM platform_rate_window WHERE bucket = 'contact-sales:global' AND window = ?`,
      )
        .bind(window)
        .run();
      const noisyIp = "203.0.113.77";
      const statuses: number[] = [];
      for (let i = 0; i < 12; i += 1) {
        const r = await app.request(
          "https://api.example.invalid/v1/public/contact-sales",
          {
            method: "POST",
            headers: { "content-type": "application/json", "cf-connecting-ip": noisyIp },
            body: JSON.stringify(payload),
          },
          prodTsEnv,
        );
        statuses.push(r.status);
      }
      expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true);
      expect(statuses.slice(10)).toEqual([429, 429]);
      const globalRow = await env.DB.prepare(
        `SELECT hits FROM platform_rate_window WHERE bucket = 'contact-sales:global' AND window = ?`,
      )
        .bind(window)
        .first<{ hits: number }>();
      expect(globalRow?.hits).toBe(10);

      // Global rate cap -> 429 (cleaned up in finally)
      await env.DB.prepare(
        `INSERT INTO platform_rate_window (bucket, window, hits) VALUES ('contact-sales:global', ?, 200)
         ON CONFLICT(bucket, window) DO UPDATE SET hits = 200`,
      )
        .bind(window)
        .run();
      const capped = await app.request(
        "https://api.example.invalid/v1/public/contact-sales",
        {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.99" },
          body: JSON.stringify(payload),
        },
        prodTsEnv,
      );
      expect(capped.status).toBe(429);
    } finally {
      await env.DB.prepare(
        `DELETE FROM platform_rate_window WHERE bucket = 'contact-sales:global' AND window = ?`,
      )
        .bind(window)
        .run();
    }
  });

  it("BE-M13: GET /orgs/:orgId/tasks hides expired terminal tasks while keeping active in-flight tasks", async () => {
    const { store, org } = await createStudio("Gate E History Co");
    const room = await store.createRoom(org.id, { name: "Hist Room", departmentId: null });
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const oldIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const newIso = new Date().toISOString();
    const oldDoneId = createId("task");
    const oldWorkingId = createId("task");
    const newDoneId = createId("task");

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO tasks (id, org_id, room_id, title, objective, state, creator_type, creator_id, handoff_count, human_review_required, version, created_at, updated_at)
         VALUES (?, ?, ?, 'Old Done', 'obj', 'COMPLETED', 'human', ?, 0, 0, 1, ?, ?)`,
      ).bind(oldDoneId, org.id, room.id, org.createdByUserId, oldIso, oldIso),
      env.DB.prepare(
        `INSERT INTO tasks (id, org_id, room_id, title, objective, state, creator_type, creator_id, handoff_count, human_review_required, version, created_at, updated_at)
         VALUES (?, ?, ?, 'Old Working', 'obj', 'WORKING', 'human', ?, 0, 0, 1, ?, ?)`,
      ).bind(oldWorkingId, org.id, room.id, org.createdByUserId, oldIso, oldIso),
      env.DB.prepare(
        `INSERT INTO tasks (id, org_id, room_id, title, objective, state, creator_type, creator_id, handoff_count, human_review_required, version, created_at, updated_at)
         VALUES (?, ?, ?, 'New Done', 'obj', 'COMPLETED', 'human', ?, 0, 0, 1, ?, ?)`,
      ).bind(newDoneId, org.id, room.id, org.createdByUserId, newIso, newIso),
    ]);

    const res = await app.request(
      `https://api.example.invalid/orgs/${org.id}/tasks`,
      { headers: { authorization: `Bearer ${ownerToken}` } },
      makeBindings({ BILLING_ENABLED: "1" }),
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { items: Array<{ id: string }> };
    const ids = data.items.map((t) => t.id);
    expect(ids).not.toContain(oldDoneId);
    expect(ids).toContain(oldWorkingId);
    expect(ids).toContain(newDoneId);
  });

  it("BE-H2: forwards request to resolveHttpPrincipal so cookie mutations enforce Origin/Referer", async () => {
    const { org } = await createStudio("Gate E Cookie Origin Co");
    const rawCookie = `placeholder_cookie_${crypto.randomUUID().replaceAll("-", "")}`;
    const rawCsrf = `placeholder_csrf_${crypto.randomUUID().replaceAll("-", "")}`;
    const cookieHash = await sha256Hex(rawCookie);
    const csrfHash = await sha256Hex(rawCsrf);
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO human_cookie_sessions (session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
      .bind(cookieHash, org.id, org.createdByUserId, csrfHash, nowIso)
      .run();

    const bindings = makeBindings({
      W1_SECURITY_HARDENING_ENABLED: "1",
      W8_SYSTEM_EMAILS_ENABLED: "1",
      WEB_ORIGIN: "https://console.kumiro.dev",
    });
    const baseHeaders = {
      "content-type": "application/json",
      cookie: `__Host-kumiro_session=${rawCookie}; __Host-kumiro_csrf=${rawCsrf}`,
      "x-csrf-token": rawCsrf,
    };
    const badOrigin = await app.request(
      `https://api.example.invalid/orgs/${org.id}/emails/v2/preview`,
      {
        method: "POST",
        headers: { ...baseHeaders, origin: "https://evil.example" },
        body: JSON.stringify({ template_code: "welcome" }),
      },
      bindings,
    );
    expect(badOrigin.status).toBe(403);

    const goodOrigin = await app.request(
      `https://api.example.invalid/orgs/${org.id}/emails/v2/preview`,
      {
        method: "POST",
        headers: { ...baseHeaders, origin: "https://console.kumiro.dev" },
        body: JSON.stringify({ template_code: "welcome" }),
      },
      bindings,
    );
    expect(goodOrigin.status).toBe(200);
  });

  it("LOW-2: sweepPlanHistoryRetention preserves Pro/Team history while dispute is opened (not lost/revoked)", async () => {
    const { org } = await createStudio("GateE Disputed Retention");
    const subId = `sub_disp_ret_${Date.now()}`;
    const nowIso = new Date().toISOString();
    const oldCreatedAt = new Date(Date.now() - 30 * 86_400_000).toISOString(); // older than Free 14d, newer than Pro 90d
    await env.DB.prepare(
      `INSERT INTO billing_subscriptions (
         dodo_subscription_id, org_id, user_id, plan_code, plan_tier,
         status, provider_status, entitlement_status, dispute_status, created_at, updated_at
       ) VALUES (?, ?, ?, 'pro_monthly', 'pro', 'disputed', 'disputed', 'active', 'opened', ?, ?)`,
    )
      .bind(subId, org.id, org.createdByUserId, nowIso, nowIso)
      .run();
    const outboxId = `eml_disp_${Date.now()}`;
    await env.DB.prepare(
      `INSERT INTO w8_system_email_outbox (
         id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
         from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at, claimed_at
       ) VALUES (?, ?, 'welcome', 'en', 'hash_disp', 'cloudflare_sent', 'cloudflare', 'mail.kumiro.dev', 'Hi', 'Body', '<p>Body</p>', ?, NULL, ?, NULL)`,
    )
      .bind(outboxId, org.id, `disp_key_${Date.now()}`, oldCreatedAt)
      .run();

    await sweepPlanHistoryRetention(
      makeBindings({ BILLING_ENABLED: "1", W7_ENTITLEMENTS_V2_ENABLED: "1" }),
      Date.now(),
    );
    const stillThere = await env.DB.prepare(`SELECT id FROM w8_system_email_outbox WHERE id = ?`)
      .bind(outboxId)
      .first();
    expect(stillThere).toEqual({ id: outboxId });
  });
});
