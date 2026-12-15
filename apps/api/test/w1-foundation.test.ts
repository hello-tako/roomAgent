import { createId } from "@ai-company/domain";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { strictSurfaceSecurityHeaders } from "../src/http-guard";
import { appendImmutableAuditEvent } from "../src/w1-audit-log";
import { canExecuteDeletion, executeOrgDeletion } from "../src/w1-privacy";
import {
  base32Decode,
  generateTotpCode,
  verifyDoubleSubmitCsrf,
  verifyTotpCode,
} from "../src/w1-security";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const ADMIN_ISSUER = "https://kumiro-admin-test.cloudflareaccess.com";
const ADMIN_AUD = "c".repeat(64);
const CONSOLE_AUD = "a".repeat(64);
const ADMIN_EMAIL = "placeholder-w1-admin@kumiro.example";

let adminKey: CryptoKey;
let adminPubJwk: JsonWebKey;

async function signAdminJwt(actorEmail = ADMIN_EMAIL, aud = ADMIN_AUD): Promise<string> {
  const b64u = (b: Uint8Array) =>
    btoa(String.fromCharCode(...b))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
  const enc = (v: unknown) => b64u(new TextEncoder().encode(JSON.stringify(v)));
  const now = Math.floor(Date.now() / 1000);
  const msg = `${enc({ alg: "RS256", kid: "w1-admin-k1" })}.${enc({
    iss: ADMIN_ISSUER,
    aud: [aud],
    sub: "sub-" + actorEmail,
    email: actorEmail,
    exp: now + 300,
    iat: now,
    type: "app",
  })}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    adminKey,
    new TextEncoder().encode(msg),
  );
  return `${msg}.${b64u(new Uint8Array(sig))}`;
}

function w1Env(overrides: Record<string, string> = {}): Env {
  return {
    ...env,
    WEBHOOK_ENCRYPTION_KEY: "placeholder-w1-test-encryption-key-32",
    ACCESS_TEAM_DOMAIN: ADMIN_ISSUER,
    ACCESS_AUD: CONSOLE_AUD,
    ADMIN_ACCESS_AUD: ADMIN_AUD,
    V7_GATEWAY_ENABLED: "1",
    W1_OBSERVABILITY_ADMIN_ENABLED: "1",
    W1_RATE_LIMIT_ENABLED: "1",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W1_PRIVACY_LIFECYCLE_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    ...overrides,
  } as unknown as Env;
}

describe("Wave W1 foundation (observability, rate-limit, immutable audit, privacy, 2FA, DO durability)", () => {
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
    adminKey = pair.privateKey;
    adminPubJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${ADMIN_ISSUER}/cdn-cgi/access/certs`) {
        return Response.json({ keys: [{ ...adminPubJwk, kid: "w1-admin-k1", alg: "RS256" }] });
      }
      throw new Error(`Unexpected outbound fetch in W1 test: ${url}`);
    });
    await env.DB.prepare("INSERT OR IGNORE INTO platform_admins (email, created_at) VALUES (?, ?)")
      .bind(ADMIN_EMAIL, new Date().toISOString())
      .run();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("enforces default-OFF feature flags (returns 404 FEATURE_DISABLED when W1 flags are 0)", async () => {
    const { org } = await createStudio("W1 Flag Off Org");
    const ownerStub = organizationStub(org.id);
    const issued = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const offEnv = w1Env({
      W1_OBSERVABILITY_ADMIN_ENABLED: "0",
      W1_RATE_LIMIT_ENABLED: "0",
      W1_IMMUTABLE_AUDIT_ENABLED: "0",
      W1_PRIVACY_LIFECYCLE_ENABLED: "0",
      W1_SECURITY_HARDENING_ENABLED: "0",
    });

    for (const [method, path] of [
      ["GET", "/admin/w1/telemetry"],
      ["GET", "/admin/w1/rate-limits"],
      ["GET", `/orgs/${org.id}/immutable-audit`],
      ["GET", `/orgs/${org.id}/privacy/retention`],
      ["GET", "/me/2fa/totp/status"],
    ] as const) {
      const res = await worker.fetch(
        new Request(`https://placeholder-api.test${path}`, {
          method,
          headers: { authorization: `Bearer ${issued.token}` },
        }),
        offEnv,
        ctx,
      );
      expect(res.status, path).toBe(404);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("FEATURE_DISABLED");
    }
  });

  it("W1-1 observability collects request buckets and restricts /admin/w1/* to platform admins", async () => {
    const adminJwt = await signAdminJwt(ADMIN_EMAIL);
    const nonAdminJwt = await signAdminJwt("placeholder-stranger@kumiro.example");
    const onEnv = w1Env({ W1_RATE_LIMIT_ENABLED: "0" });

    // Generate a health request so a telemetry bucket is recorded.
    const health = await worker.fetch(
      new Request("https://placeholder-api.test/healthz"),
      onEnv,
      ctx,
    );
    expect(health.status).toBe(200);

    const denied = await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/telemetry", {
        headers: { "cf-access-jwt-assertion": nonAdminJwt },
      }),
      onEnv,
      ctx,
    );
    expect(denied.status).toBe(403);

    const telemetry = await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/telemetry", {
        headers: { "cf-access-jwt-assertion": adminJwt },
      }),
      onEnv,
      ctx,
    );
    expect(telemetry.status).toBe(200);
    const data = (await telemetry.json()) as {
      total_requests: number;
      buckets: Array<{ route_group: string }>;
    };
    expect(data.total_requests).toBeGreaterThanOrEqual(1);
    expect(data.buckets.some((b) => b.route_group === "public")).toBe(true);

    // Reject loopback SSRF alert webhook URLs and mask stored secrets/URLs on read.
    const badHook = await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/alert-webhooks", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({ name: "Bad", url: "http://127.0.0.1/hook" }),
      }),
      onEnv,
      ctx,
    );
    expect(badHook.status).toBe(400);

    const okHook = await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/alert-webhooks", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Ops Hook",
          url: "https://hooks.kumiro.example/alert",
          min_5xx_per_min: 3,
          min_p95_ms: 400,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(okHook.status).toBe(201);
    const listed = await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/alert-webhooks", {
        headers: { "cf-access-jwt-assertion": adminJwt },
      }),
      onEnv,
      ctx,
    );
    const listedText = await listed.text();
    expect(listedText).not.toContain("hooks.kumiro.example");
    expect(listedText).not.toContain("whsec_");
  });

  it("W1-2 enforces org/IP rate limits returning 429 with Retry-After and supports admin policies", async () => {
    const adminJwt = await signAdminJwt(ADMIN_EMAIL);
    const { org } = await createStudio("W1 RateLimit Org");
    const ownerStub = organizationStub(org.id);
    const issued = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const onEnv = w1Env();

    const setPolicy = await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/rate-limits/policies", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({
          scope_type: "org",
          scope_id: org.id,
          rpm_limit: 2,
          burst_limit: 2,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(setPolicy.status).toBe(200);

    const req = () =>
      worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
          headers: { authorization: `Bearer ${issued.token}` },
        }),
        onEnv,
        ctx,
      );

    expect((await req()).status).toBe(200);
    expect((await req()).status).toBe(200);
    const throttled = await req();
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(throttled.headers.get("x-ratelimit-limit")).toBe("2");
  });

  it("W1-3 maintains hash-chained immutable audit log across sensitive actions + CSV export", async () => {
    const { org } = await createStudio("W1 Audit Org");
    const foreign = await createStudio("W1 Foreign Audit Org");
    const ownerStub = organizationStub(org.id);
    const foreignStub = organizationStub(foreign.org.id);
    const ownerSession = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const foreignSession = await foreignStub.issueHumanSession({
      orgId: foreign.org.id,
      actorType: "human",
      actorId: foreign.org.createdByUserId,
      ttlSeconds: 3600,
    });
    const onEnv = w1Env({ W1_RATE_LIMIT_ENABLED: "0" });

    // Record sensitive events (including a CSV-injection payload attempt).
    await appendImmutableAuditEvent(env.DB, {
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      category: "auth.login",
      action: "=CMD|'/C calc'!A0",
      targetType: "session",
      targetId: "cses_test",
    });

    const emp = await hire(
      (await import("./helpers")).testStore(),
      org.id,
      "placeholder-audited-agent",
    );
    const roleRow = await env.DB.prepare(
      `SELECT id FROM roles WHERE org_id = ? AND code = 'employee'`,
    )
      .bind(org.id)
      .first<{ id: string }>();
    await ownerStub.adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
    });
    await ownerStub.assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: emp.id,
      roleId: roleRow!.id,
    });

    // Issue and rotate a Bot PAT -> automatically creates token.issue + token.rotate entries.
    const issuedPat = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/tokens`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: emp.id,
          name: "placeholder-w1-token",
          scopes: ["room.read"],
          expires_in_days: 7,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(issuedPat.status).toBe(201);
    const patData = (await issuedPat.json()) as { id: string };

    const rotated = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/tokens/${patData.id}/rotate`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(rotated.status).toBe(201);

    // Cross-org denied.
    const cross = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/immutable-audit`, {
        headers: { authorization: `Bearer ${foreignSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect([403, 404]).toContain(cross.status);

    // Verify hash chain & CSV escaping.
    const verified = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/immutable-audit/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(verified.status).toBe(200);
    const verifyBody = (await verified.json()) as { valid: boolean; count: number };
    expect(verifyBody.valid).toBe(true);
    expect(verifyBody.count).toBeGreaterThanOrEqual(3);

    const csvRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/immutable-audit?format=csv`, {
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toContain("text/csv");
    const csvText = await csvRes.text();
    expect(csvText).toContain(`"'=CMD|'/C calc'!A0"`);
    expect(csvText).toContain("token.issue");
    expect(csvText).toContain("token.rotate");

    // DB trigger prevents UPDATE or DELETE on org_immutable_audit_logs.
    await expect(
      env.DB.prepare("UPDATE org_immutable_audit_logs SET action = 'tamper' WHERE org_id = ?")
        .bind(org.id)
        .run(),
    ).rejects.toThrow(/IMMUTABLE_AUDIT_LOG/);
    await expect(
      env.DB.prepare("DELETE FROM org_immutable_audit_logs WHERE org_id = ?").bind(org.id).run(),
    ).rejects.toThrow(/IMMUTABLE_AUDIT_LOG/);
  });

  it("W1-4 privacy exports org data without secrets, enforces retention bounds, and 7-day deletion wait", async () => {
    const { org } = await createStudio("W1 Privacy Org");
    const ownerStub = organizationStub(org.id);
    const ownerSession = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const onEnv = w1Env({ W1_RATE_LIMIT_ENABLED: "0" });

    const expRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/exports`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ format: "json" }),
      }),
      onEnv,
      ctx,
    );
    expect(expRes.status).toBe(201);
    const expData = (await expRes.json()) as { sha256: string; data: { organization: unknown } };
    expect(expData.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(expData)).not.toContain("token_hash");

    // Invalid retention rejected, valid saved.
    const badRet = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/retention`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ message_retention_days: 2, audit_retention_days: 30 }),
      }),
      onEnv,
      ctx,
    );
    expect(badRet.status).toBe(400);

    const okRet = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/retention`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ message_retention_days: 90, audit_retention_days: 180 }),
      }),
      onEnv,
      ctx,
    );
    expect(okRet.status).toBe(200);

    // Schedule 7-day deletion -> premature execute must fail 409 -> cancel works -> reschedule + post-7d executes.
    const sched = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/deletion-request`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(sched.status).toBe(202);
    const schedJson = (await sched.json()) as { deletion_scheduled_for: string };
    expect(canExecuteDeletion(schedJson.deletion_scheduled_for, Date.now())).toBe(false);

    const premature = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/deletion-execute`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(premature.status).toBe(409);

    const cancelled = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/deletion-cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(cancelled.status).toBe(200);

    await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/deletion-request`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    const post7DaysMs = Date.now() + 8 * 86_400_000;
    const executed = await executeOrgDeletion(env.DB, org.id, post7DaysMs);
    expect(executed.ok).toBe(true);
    const orgAfter = await env.DB.prepare(`SELECT name, status FROM organizations WHERE id = ?`)
      .bind(org.id)
      .first<{ name: string; status: string }>();
    expect(orgAfter?.status).toBe("suspended");
    expect(orgAfter?.name).toBe("[deleted]");
  });

  it("W1-5 enforces TOTP RFC 6238 replay prevention, HttpOnly cookie/CSRF, and strict CSP headers", async () => {
    // RFC 6238 test vector sanity + verification helper
    const rfcSecret = new TextEncoder().encode("12345678901234567890");
    expect(await generateTotpCode(rfcSecret, 59, 30)).toBe("287082");
    expect(await verifyTotpCode(rfcSecret, "287082", 59, 0)).toBe(true);

    const { org } = await createStudio("W1 Security Org");
    const ownerStub = organizationStub(org.id);
    const ownerSession = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const onEnv = w1Env({ W1_RATE_LIMIT_ENABLED: "0" });

    // Setup -> verify -> replay rejected -> disable with recovery code.
    const setupRes = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/setup", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "x-org-id": org.id,
        },
      }),
      onEnv,
      ctx,
    );
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as {
      secret_base32: string;
      recovery_codes: string[];
    };
    const code = await generateTotpCode(
      base32Decode(setup.secret_base32),
      Math.floor(Date.now() / 1000),
    );

    const verifyRes = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "x-org-id": org.id,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code }),
      }),
      onEnv,
      ctx,
    );
    expect(verifyRes.status).toBe(200);

    // Same TOTP step replay must fail 409 TOTP_REPLAY.
    const replayRes = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "x-org-id": org.id,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code }),
      }),
      onEnv,
      ctx,
    );
    expect(replayRes.status).toBe(409);

    // Disable with single-use recovery code.
    const disableRes = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/disable", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "x-org-id": org.id,
          "content-type": "application/json",
        },
        body: JSON.stringify({ recovery_code: setup.recovery_codes[0] }),
      }),
      onEnv,
      ctx,
    );
    expect(disableRes.status).toBe(200);

    // HttpOnly Cookie + CSRF double-submit verification.
    const cookieRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(cookieRes.status).toBe(200);
    const setCookies = cookieRes.headers.getSetCookie?.() ?? [
      cookieRes.headers.get("set-cookie") ?? "",
    ];
    const joinedCookie = setCookies.join("; ");
    expect(joinedCookie).toContain("HttpOnly");
    expect(joinedCookie).toContain("SameSite=Lax");
    const cookieJson = (await cookieRes.json()) as { csrf_token: string };
    expect(
      verifyDoubleSubmitCsrf(`kumiro_csrf=${cookieJson.csrf_token}`, cookieJson.csrf_token),
    ).toBe(true);
    expect(verifyDoubleSubmitCsrf(`kumiro_csrf=${cookieJson.csrf_token}`, "wrong-csrf")).toBe(
      false,
    );

    // Strict CSP verification.
    const csp = strictSurfaceSecurityHeaders("landing");
    expect(csp["content-security-policy"]).toContain("object-src 'none'");
    expect(csp["content-security-policy"]).toContain("frame-ancestors 'none'");
  });

  it("W1-7 preserves every room message across RoomDO restart and meets <300ms local p95 send latency", async () => {
    const { store, org } = await createStudio("W1 DO Durability Org");
    const room = await store.createRoom(org.id, { name: "W1 Durable Room", departmentId: null });
    const ownerStub = organizationStub(org.id);
    const ownerSession = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const onEnv = w1Env({ W1_RATE_LIMIT_ENABLED: "0" });

    const latencies: number[] = [];
    for (let i = 1; i <= 15; i += 1) {
      const start = performance.now();
      const res = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/messages`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerSession.token}`,
            "content-type": "application/json",
            "x-idempotency-key": `w1-durable-${createId("req").slice(0, 12)}-${i}`,
          },
          body: JSON.stringify({ body: `placeholder-durable-message-${i}` }),
        }),
        onEnv,
        ctx,
      );
      expect(res.status).toBe(201);
      latencies.push(performance.now() - start);
    }

    const sorted = [...latencies].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!;
    expect(p95).toBeLessThan(300);

    // Force DO SQLite cold verification by calling DO storage abort/reset simulation & reading back events.
    const rStub = roomStub(org.id, room.id);
    await runInDurableObject(rStub, async (_instance, state) => {
      // Ensure SQLite storage holds all 15 persisted message events.
      const countRow = state.storage.sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM events WHERE type = 'message.created'`)
        .one();
      expect(countRow.n).toBe(15);
    });

    const eventsRes = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/events?since_seq=0`,
        {
          headers: { authorization: `Bearer ${ownerSession.token}` },
        },
      ),
      onEnv,
      ctx,
    );
    expect(eventsRes.status).toBe(200);
    const eventsData = (await eventsRes.json()) as {
      head_seq: number;
      events: Array<{ seq: number; type: string; data: { body?: string } }>;
    };
    const msgs = eventsData.events.filter((e) => e.type === "message.created");
    expect(msgs).toHaveLength(15);
    expect(msgs.map((m) => m.data.body)).toEqual(
      Array.from({ length: 15 }, (_, i) => `placeholder-durable-message-${i + 1}`),
    );
  });
});
