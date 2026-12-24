import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { setTestOtpDeliveryHook } from "../src/email-otp-route";
import { buildSurfaceCsp, strictSurfaceSecurityHeaders } from "../src/http-guard";
import { appendImmutableAuditEvent, computeImmutableAuditHash } from "../src/w1-audit-log";
import { evaluateAndDispatchW1Alerts } from "../src/w1-observability";
import {
  canExecuteDeletion,
  executeOrgDeletion,
  runW1PrivacyLifecycleSweep,
} from "../src/w1-privacy";
import { consumeRateLimit } from "../src/w1-rate-limit";
import { recordObservabilityBucket } from "../src/telemetry";
import { createId, sha256Hex } from "@ai-company/domain";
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

function extractSetCookieVal(res: Response, name: string): string {
  const cookies = res.headers.getSetCookie?.() ?? [res.headers.get("set-cookie") ?? ""];
  for (const header of cookies) {
    const firstPart = header.split(";")[0]?.trim() ?? "";
    const eq = firstPart.indexOf("=");
    if (eq > 0 && firstPart.slice(0, eq) === name) {
      return firstPart.slice(eq + 1);
    }
  }
  return "";
}

function w1Env(overrides: Record<string, string> = {}): Env {
  return {
    ...env,
    WEBHOOK_ENCRYPTION_KEY: "placeholder-w1-test-encryption-key-32",
    TOTP_ENCRYPTION_KEY: "placeholder-w1-test-totp-encryption-key-32",
    AUDIT_CHAIN_KEY: "placeholder-w1-test-audit-chain-key-32",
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
    adminPubJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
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

  it("enforces default-OFF feature flags (returns 403 unauthenticated on /admin/w1/* and 404 FEATURE_DISABLED when authenticated)", async () => {
    const adminJwt = await signAdminJwt(ADMIN_EMAIL);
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

    // Unauthenticated callers on /admin/w1/* get 403 FORBIDDEN even when flags are 0 (no flag probing).
    for (const adminPath of ["/admin/w1/telemetry", "/admin/w1/rate-limits"] as const) {
      const unauthRes = await worker.fetch(
        new Request(`https://placeholder-api.test${adminPath}`, {
          headers: { authorization: `Bearer ${issued.token}` },
        }),
        offEnv,
        ctx,
      );
      expect(unauthRes.status, `unauth ${adminPath}`).toBe(403);

      const adminRes = await worker.fetch(
        new Request(`https://placeholder-api.test${adminPath}`, {
          headers: { "cf-access-jwt-assertion": adminJwt },
        }),
        offEnv,
        ctx,
      );
      expect(adminRes.status, `admin ${adminPath}`).toBe(404);
      const adminBody = (await adminRes.json()) as { error?: { code?: string } };
      expect(adminBody.error?.code).toBe("FEATURE_DISABLED");
    }

    for (const [method, path] of [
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
    await appendImmutableAuditEvent(
      env.DB,
      {
        orgId: org.id,
        actorType: "human",
        actorId: org.createdByUserId,
        category: "auth.login",
        action: "=CMD|'/C calc'!A0",
        targetType: "session",
        targetId: "cses_test",
      },
      { auditChainKey: "placeholder-w1-test-audit-chain-key-32" },
    );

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
    await env.DB.prepare(
      `UPDATE organizations SET deletion_status = 'deletion_cleanup_pending' WHERE id = ?`,
    )
      .bind(org.id)
      .run();
    const cleanupStatus = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/retention`, {
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(cleanupStatus.status).toBe(200);
    expect(((await cleanupStatus.json()) as { deletion_status: string }).deletion_status).toBe(
      "deletion_cleanup_pending",
    );
    const cancelAfterCleanupStarted = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/deletion-cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(cancelAfterCleanupStarted.status).toBe(409);

    const post7DaysMs = Date.now() + 8 * 86_400_000;
    const executed = await executeOrgDeletion(env.DB, org.id, post7DaysMs, onEnv);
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
      verifyDoubleSubmitCsrf(`__Host-kumiro_csrf=${cookieJson.csrf_token}`, cookieJson.csrf_token),
    ).toBe(true);
    expect(
      verifyDoubleSubmitCsrf(`__Host-kumiro_csrf=${cookieJson.csrf_token}`, "wrong-csrf"),
    ).toBe(false);
    // L3: legacy kumiro_csrf cookie without __Host- prefix is rejected.
    expect(
      verifyDoubleSubmitCsrf(`kumiro_csrf=${cookieJson.csrf_token}`, cookieJson.csrf_token),
    ).toBe(false);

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
    const roomRpc = roomStub(org.id, room.id);
    for (let i = 1; i <= 15; i += 1) {
      const start = performance.now();
      const posted = await roomRpc.postMessage({
        orgId: org.id,
        roomId: room.id,
        actorType: "human",
        actorId: org.createdByUserId,
        body: `placeholder-durable-message-${i}`,
        idempotencyKey: `w1-durable-${crypto.randomUUID().slice(0, 12)}-${i}`,
      });
      expect(posted.decision).toBe("ALLOW");
      expect(posted.duplicate).toBe(false);
      latencies.push(performance.now() - start);
    }

    const sorted = [...latencies].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!;
    expect(p95).toBeLessThan(300);

    // Force genuine DO storage abort/cold restart & verify SQLite recovery.
    const rStub = roomStub(org.id, room.id);
    await expect(
      runInDurableObject(rStub, async (_instance, state) => {
        state.abort("w1-simulated-restart");
      }),
    ).rejects.toThrow();

    await runInDurableObject(roomStub(org.id, room.id), async (_instance, state) => {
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

  it("enforces W1 security & reliability fixes (CSRF logout, fail-closed keys, atomic deletion, multi-scope RL, token rotate, alert dispatch)", async () => {
    const adminJwt = await signAdminJwt(ADMIN_EMAIL);
    const { org } = await createStudio("W1 Regression Fixes Org");
    const ownerStub = organizationStub(org.id);
    let ownerSession = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const onEnv = w1Env({ ENV: "test", W1_RATE_LIMIT_ENABLED: "0" });

    // HIGH-1: Cookie issue -> cookie auth works -> logout WITHOUT x-csrf-token MUST return 403 -> logout WITH CSRF succeeds.
    const cookieIssue = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(cookieIssue.status).toBe(200);
    const cookieJson = (await cookieIssue.json()) as { csrf_token: string };
    const issuedSessionCookie = extractSetCookieVal(cookieIssue, "__Host-kumiro_session");
    expect(issuedSessionCookie.startsWith("cses_")).toBe(true);

    const cookieWhoami = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/human-sessions/cookie`, {
        headers: { cookie: `__Host-kumiro_session=${issuedSessionCookie}` },
      }),
      onEnv,
      ctx,
    );
    expect(cookieWhoami.status).toBe(200);

    const logoutNoCsrf = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/human-sessions/cookie/logout`, {
        method: "POST",
        headers: {
          cookie: `__Host-kumiro_session=${issuedSessionCookie}; __Host-kumiro_csrf=${cookieJson.csrf_token}`,
        },
      }),
      onEnv,
      ctx,
    );
    expect(logoutNoCsrf.status).toBe(403);

    const logoutWithCsrf = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/human-sessions/cookie/logout`, {
        method: "POST",
        headers: {
          cookie: `__Host-kumiro_session=${issuedSessionCookie}; __Host-kumiro_csrf=${cookieJson.csrf_token}`,
          "x-csrf-token": cookieJson.csrf_token,
        },
      }),
      onEnv,
      ctx,
    );
    expect(logoutWithCsrf.status).toBe(200);
    // T019: cookie logout revokes the entire session family (including the originating bearer).
    ownerSession = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });

    // CORS preflight includes x-csrf-token.
    const corsPre = await worker.fetch(
      new Request("https://placeholder-api.test/health", {
        method: "OPTIONS",
        headers: { origin: "https://placeholder-console.example" },
      }),
      { ...onEnv, WEB_ORIGIN: "https://placeholder-console.example" } as Env,
      ctx,
    );
    expect(corsPre.headers.get("access-control-allow-headers")).toContain("x-csrf-token");

    // HIGH-2: TOTP setup & admin alert webhook fail closed (503) without encryption keys.
    const noKeyEnv = w1Env({
      WEBHOOK_ENCRYPTION_KEY: "",
      TOTP_ENCRYPTION_KEY: "",
      W1_RATE_LIMIT_ENABLED: "0",
    });
    const totpNoKey = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/setup", {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      noKeyEnv,
      ctx,
    );
    expect(totpNoKey.status).toBe(503);

    const hookNoKey = await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/alert-webhooks", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({ name: "FailClosed", url: "https://hooks.kumiro.example/alert" }),
      }),
      noKeyEnv,
      ctx,
    );
    expect(hookNoKey.status).toBe(503);

    // HIGH-3: executeOrgDeletion aborts atomically when cooling-off was cancelled.
    const resReq = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/deletion-request`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(resReq.status).toBe(202);
    await env.DB.prepare(
      `UPDATE org_privacy_policies SET deletion_scheduled_for = NULL WHERE org_id = ?`,
    )
      .bind(org.id)
      .run();
    const abortedDel = await executeOrgDeletion(env.DB, org.id, Date.now() + 10 * 86_400_000);
    expect(abortedDel.ok).toBe(false);
    expect(abortedDel.status).toBe(409);

    // MED-4: Unauthenticated requests hit IP rate limit without consuming victim org's quota, and /health bypasses RL.
    const rlEnv = w1Env({ W1_RATE_LIMIT_ENABLED: "1" });
    await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/rate-limits/policies", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({ scope_type: "org", scope_id: org.id, rpm_limit: 2, burst_limit: 2 }),
      }),
      rlEnv,
      ctx,
    );
    await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/rate-limits/policies", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({
          scope_type: "ip",
          scope_id: "198.51.100.42",
          rpm_limit: 5,
          burst_limit: 1,
        }),
      }),
      rlEnv,
      ctx,
    );
    // Unauthenticated call targeting orgId fails 401 and exhausts IP burst (1/10s), leaving org quota intact.
    const unauth1 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
        headers: { "cf-connecting-ip": "198.51.100.42" },
      }),
      rlEnv,
      ctx,
    );
    expect(unauth1.status).toBe(401);
    const unauth2 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
        headers: { "cf-connecting-ip": "198.51.100.42" },
      }),
      rlEnv,
      ctx,
    );
    expect(unauth2.status).toBe(429);
    // Authenticated owner on clean IP still gets both org requests through (bucket wasn't polluted!).
    const authOk = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "cf-connecting-ip": "198.51.100.99",
        },
      }),
      rlEnv,
      ctx,
    );
    expect(authOk.status).toBe(200);
    // Health endpoint never rate limited.
    for (let h = 0; h < 3; h += 1) {
      const hRes = await worker.fetch(
        new Request("https://placeholder-api.test/health", {
          headers: { "cf-connecting-ip": "198.51.100.42" },
        }),
        rlEnv,
        ctx,
      );
      expect(hRes.status).toBe(200);
    }

    // MED-5: Rotation rejects non-bot_pat tokens (oauth_access).
    const oauthTokId = createId("tok");
    await env.DB.prepare(
      `INSERT INTO gateway_tokens (
         id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
         scopes_json, name, created_at, created_by_user_id
       ) VALUES (?, ?, 'human', ?, 'oauth_access', 'kmr_at_test', ?, '["room.read"]', 'OAuthTok', ?, ?)`,
    )
      .bind(
        oauthTokId,
        org.id,
        org.createdByUserId,
        await sha256Hex("kmr_at_test_secret"),
        new Date().toISOString(),
        org.createdByUserId,
      )
      .run();
    const rotReject = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/tokens/${oauthTokId}/rotate`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(rotReject.status).toBe(409);

    // MED-6: evaluateAndDispatchW1Alerts fires signed webhook when 5xx threshold breached.
    await recordObservabilityBucket(onEnv, {
      routeGroup: "api",
      status: 503,
      durationMs: 650,
      doBusy: true,
    });
    await recordObservabilityBucket(onEnv, { routeGroup: "api", status: 500, durationMs: 700 });
    await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/alert-webhooks", {
        method: "POST",
        headers: {
          "cf-access-jwt-assertion": adminJwt,
          "content-type": "application/json",
          "x-idempotency-key": "w1-alert-dispatch-idem",
        },
        body: JSON.stringify({
          name: "AlertDispatch",
          url: "https://hooks.kumiro.example/ops-breach",
          min_5xx_per_min: 1,
          min_p95_ms: 500,
        }),
      }),
      onEnv,
      ctx,
    );
    const dispatched: Array<{ url: string; sig: string | null }> = [];
    const evalOut = await evaluateAndDispatchW1Alerts(onEnv, Date.now(), async (url, init) => {
      const target = String(url);
      if (target.includes("cloudflare-dns.com")) {
        return new Response(JSON.stringify({ Answer: [] }), {
          status: 200,
          headers: { "content-type": "application/dns-json" },
        });
      }
      dispatched.push({
        url: target,
        sig: new Headers(init?.headers).get("x-kumiro-signature-256"),
      });
      return new Response("ok", { status: 200 });
    });
    expect(evalOut.fired).toBeGreaterThanOrEqual(1);
    expect(
      dispatched.some(
        (d) => d.url.includes("hooks.kumiro.example") && d.sig?.startsWith("sha256="),
      ),
    ).toBe(true);
  });

  it("verifies Wave W1 backend audit fixes (C-1, C-3, C-4, C-5, C-6, C-7, C-8, M-2, M-3)", async () => {
    const adminJwt = await signAdminJwt(ADMIN_EMAIL);
    const onEnv = w1Env({ ENV: "test", W1_RATE_LIMIT_ENABLED: "0" });

    // ── [C-3] & CORS Hardening ──────────────────────────────────────────────────────────────────
    for (const surface of ["landing", "console", "admin"] as const) {
      const cspStr = buildSurfaceCsp(surface, onEnv);
      expect(cspStr).toContain("style-src 'self'");
      expect(cspStr).toContain("style-src-attr 'unsafe-inline'");
    }
    const corsOpt = await worker.fetch(
      new Request("https://placeholder-api.test/health", {
        method: "OPTIONS",
        headers: { origin: "https://placeholder-console.example" },
      }),
      { ...onEnv, WEB_ORIGIN: "https://placeholder-console.example" } as Env,
      ctx,
    );
    expect(corsOpt.status).toBe(204);
    expect(corsOpt.headers.get("access-control-allow-methods")).toBe(
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    );
    const exposed = corsOpt.headers.get("access-control-expose-headers") ?? "";
    for (const h of [
      "content-disposition",
      "x-checksum-sha256",
      "x-request-id",
      "retry-after",
      "x-ratelimit-limit",
      "x-ratelimit-remaining",
      "mcp-session-id",
    ]) {
      expect(exposed).toContain(h);
    }
    const allowedHeaders = corsOpt.headers.get("access-control-allow-headers") ?? "";
    for (const h of [
      "x-org-id",
      "x-correlation-id",
      "x-filename",
      "x-task-id",
      "x-checksum-sha256",
      "x-artifact-size",
      "last-event-id",
      "x-share-password",
      "x-marketplace-moderator-token",
    ]) {
      expect(allowedHeaders).toContain(h);
    }

    // ── [C-1] & [C-8] OAuth workspace deletion, policy contract, truncation, and sweep ──────────
    const { store, org } = await createStudio("W1 OAuth Deletion Org");
    const r1 = await store.createRoom(org.id, { name: "W1 Room 1", departmentId: null });
    await store.createRoom(org.id, { name: "W1 Room 2", departmentId: null });
    const emp = await hire(store, org.id, "placeholder-push-emp");
    const ownerStub = organizationStub(org.id);
    const ownerSession = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });

    // Insert real oauth_identities + oauth_workspace_links (immutable delete trigger!) + push targets & DLQ.
    const oauthId = `oauth_${crypto.randomUUID().replaceAll("-", "")}`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO oauth_identities (id, provider, provider_subject, user_id, email, profile_name, created_at, last_login_at)
       VALUES (?, 'github', ?, ?, 'placeholder-oauth-owner@kumiro.example', 'Placeholder Owner', ?, ?)`,
    )
      .bind(oauthId, `gh_${oauthId}`, org.createdByUserId, nowIso, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO oauth_workspace_links (oauth_identity_id, org_id, linked_by_user_id, created_at)
       VALUES (?, ?, ?, ?)`,
    )
      .bind(oauthId, org.id, org.createdByUserId, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO agent_push_targets (id, org_id, employee_id, kind, url, signing_secret, status, consecutive_failures, created_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'webhook', 'https://hooks.kumiro.example/push', 'placeholder_push_secret', 'active', 0, ?, ?, ?)`,
    )
      .bind(createId("whk"), org.id, emp.id, org.createdByUserId, nowIso, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO push_delivery_dead_letters (id, org_id, job_kind, target_id, event_id, event_type, attempts, payload_json, created_at)
       VALUES (?, ?, 'agent_push', 'tgt_1', 'evt_1', 'room.message', 3, '{}', ?)`,
    )
      .bind(`dlq_${crypto.randomUUID().replaceAll("-", "")}`, org.id, nowIso)
      .run();

    // Cancel when not pending_deletion -> 409 INVALID_STATE.
    const prematureCancel = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/deletion-cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(prematureCancel.status).toBe(409);
    const prematureCancelBody = (await prematureCancel.json()) as { error?: { code?: string } };
    expect(prematureCancelBody.error?.code).toBe("INVALID_STATE");

    // Set retention to 30 days, request deletion -> returns full serializePolicy; cancel -> returns full serializePolicy + audit event.
    await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/retention`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ message_retention_days: 30, audit_retention_days: 90 }),
      }),
      onEnv,
      ctx,
    );
    const delReqRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/deletion-request`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(delReqRes.status).toBe(202);
    const delReqBody = (await delReqRes.json()) as {
      message_retention_days: number;
      audit_retention_days: number;
      deletion_status: string;
      deletion_scheduled_for: string | null;
    };
    expect(delReqBody.message_retention_days).toBe(30);
    expect(delReqBody.audit_retention_days).toBe(90);
    expect(delReqBody.deletion_status).toBe("pending_deletion");
    expect(delReqBody.deletion_scheduled_for).toBeTruthy();

    const delCancelRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/deletion-cancel`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(delCancelRes.status).toBe(200);
    const delCancelBody = (await delCancelRes.json()) as {
      message_retention_days: number;
      audit_retention_days: number;
      deletion_status: string;
      deletion_scheduled_for: string | null;
      deletion_cancelled_at: string | null;
    };
    expect(delCancelBody.message_retention_days).toBe(30);
    expect(delCancelBody.deletion_status).toBe("active");
    expect(delCancelBody.deletion_scheduled_for).toBeNull();
    expect(delCancelBody.deletion_cancelled_at).toBeTruthy();

    const cancelAuditRow = await env.DB.prepare(
      `SELECT action FROM org_immutable_audit_logs WHERE org_id = ? AND action = 'privacy.deletion.cancel'`,
    )
      .bind(org.id)
      .first<{ action: string }>();
    expect(cancelAuditRow?.action).toBe("privacy.deletion.cancel");

    // Export truncation metadata when table exceeds row_limit.
    const truncExpRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/exports`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ format: "json", row_limit: 1 }),
      }),
      onEnv,
      ctx,
    );
    expect(truncExpRes.status).toBe(201);
    const truncExpBody = (await truncExpRes.json()) as {
      export_id: string;
      manifest: { any_truncated: boolean; truncated: Record<string, boolean> };
      data: { rooms: unknown[] };
    };
    expect(truncExpBody.manifest.any_truncated).toBe(true);
    expect(truncExpBody.manifest.truncated.rooms).toBe(true);
    expect(truncExpBody.data.rooms).toHaveLength(1);

    // Seed old room_activity (>30d), fresh room_activity, expired export, stale rate_limit_event (>24h), and re-schedule deletion.
    const oldActivityTs = new Date(Date.now() - 45 * 86_400_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
       VALUES (?, ?, ?, 'room.note', 'old', ?), (?, ?, ?, 'room.note', 'fresh', ?)`,
    )
      .bind(
        org.id,
        r1.id,
        org.createdByUserId,
        oldActivityTs,
        org.id,
        r1.id,
        org.createdByUserId,
        nowIso,
      )
      .run();
    const { store: activeExportStore, org: activeExportOrg } = await createStudio(
      "W1 Active Expired Export Org",
    );
    const retentionRoom = await activeExportStore.createRoom(activeExportOrg.id, {
      name: "W1 Retention Room",
      departmentId: null,
    });
    await env.DB.prepare(
      `INSERT INTO org_privacy_policies (org_id, message_retention_days, audit_retention_days, updated_at)
       VALUES (?, 30, 365, ?)
       ON CONFLICT(org_id) DO UPDATE SET
         message_retention_days = excluded.message_retention_days,
         updated_at = excluded.updated_at`,
    )
      .bind(activeExportOrg.id, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject, created_at)
       VALUES (?, ?, ?, 'room.note', 'old-retention-row', ?)`,
    )
      .bind(activeExportOrg.id, retentionRoom.id, activeExportOrg.createdByUserId, oldActivityTs)
      .run();
    const activeExpId = `exp_${crypto.randomUUID().replaceAll("-", "")}`;
    await env.DB.prepare(
      `INSERT INTO org_data_exports (id, org_id, requested_by_user_id, format, status, manifest_json, sha256, created_at, expires_at)
       VALUES (?, ?, ?, 'json', 'ready', '{}', ?, ?, ?)`,
    )
      .bind(
        activeExpId,
        activeExportOrg.id,
        activeExportOrg.createdByUserId,
        "0".repeat(64),
        nowIso,
        new Date(Date.now() - 60_000).toISOString(),
      )
      .run();
    await env.DB.prepare(
      `INSERT INTO rate_limit_events (window_key, scope_type, scope_id, hits, blocked_hits, updated_at)
       VALUES ('2020-01-01T00:00', 'org', ?, 1, 0, ?)`,
    )
      .bind(org.id, new Date(Date.now() - 48 * 3_600_000).toISOString())
      .run();

    await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/deletion-request`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerSession.token}` },
      }),
      onEnv,
      ctx,
    );

    const sweepFutureMs = Date.now() + 8 * 86_400_000;
    const sweepRes = await runW1PrivacyLifecycleSweep(onEnv, sweepFutureMs);
    expect(sweepRes.deleted_orgs).toBeGreaterThanOrEqual(1);
    expect(sweepRes.expired_exports).toBeGreaterThanOrEqual(1);
    expect(sweepRes.pruned_room_activity).toBeGreaterThanOrEqual(1);
    expect(sweepRes.pruned_rate_limit_events).toBeGreaterThanOrEqual(1);

    // OAuth link row survived immutable trigger, push targets + DLQ deleted, OrganizationDO session revoked.
    const oauthLinkStill = await env.DB.prepare(
      `SELECT 1 AS ok FROM oauth_workspace_links WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ ok: number }>();
    expect(oauthLinkStill?.ok).toBe(1);
    const pushLeft = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM agent_push_targets WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ n: number }>();
    expect(pushLeft?.n).toBe(0);
    const dlqLeft = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM push_delivery_dead_letters WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ n: number }>();
    expect(dlqLeft?.n).toBe(0);
    const verifyAfterDelete = await ownerStub.verifyHumanSession({
      orgId: org.id,
      token: ownerSession.token!,
    });
    expect(verifyAfterDelete.decision).toBe("DENY");

    // ── [C-4] & [M-2] Alert Dispatch redirect:manual, standard signature, completed minute preference ──
    const alertNowMs = Date.now();
    const completedMin = new Date(alertNowMs - 60_000).toISOString().slice(0, 16);
    const currentMin = new Date(alertNowMs).toISOString().slice(0, 16);
    await env.DB.prepare(
      `INSERT INTO system_request_metrics (bucket_minute, route_group, request_count, error_5xx_count, do_busy_count, queue_depth, max_latency_ms, total_latency_ms, updated_at)
       VALUES (?, 'completed_test', 10, 9, 0, 0, 1200, 5000, ?)
       ON CONFLICT(bucket_minute, route_group) DO UPDATE SET error_5xx_count = 9, max_latency_ms = 1200`,
    )
      .bind(completedMin, nowIso)
      .run();
    await env.DB.prepare(
      `INSERT INTO system_request_metrics (bucket_minute, route_group, request_count, error_5xx_count, do_busy_count, queue_depth, max_latency_ms, total_latency_ms, updated_at)
       VALUES (?, 'in_progress_test', 1, 0, 0, 0, 10, 10, ?)
       ON CONFLICT(bucket_minute, route_group) DO UPDATE SET error_5xx_count = 0, max_latency_ms = 10`,
    )
      .bind(currentMin, nowIso)
      .run();
    await env.DB.prepare(`UPDATE admin_alert_webhooks SET last_fired_at = NULL`).run();

    const capturedCalls: Array<{
      redirect?: RequestInit["redirect"];
      stdSig: string | null;
      sig256: string | null;
      bucketMinute?: string;
    }> = [];
    const redirectEval = await evaluateAndDispatchW1Alerts(onEnv, alertNowMs, async (url, init) => {
      if (String(url).includes("cloudflare-dns.com")) {
        return new Response(JSON.stringify({ Answer: [] }), {
          status: 200,
          headers: { "content-type": "application/dns-json" },
        });
      }
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as { bucket_minute?: string };
      const hdrs = new Headers(init?.headers);
      capturedCalls.push({
        redirect: init?.redirect,
        stdSig: hdrs.get("x-kumiro-signature"),
        sig256: hdrs.get("x-kumiro-signature-256"),
        bucketMinute: parsedBody.bucket_minute,
      });
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/internal" },
      });
    });
    expect(redirectEval.fired).toBe(0);
    expect(redirectEval.failed).toBeGreaterThanOrEqual(1);
    expect(capturedCalls[0]?.redirect).toBe("manual");
    expect(capturedCalls[0]?.stdSig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(capturedCalls[0]?.sig256).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(capturedCalls[0]?.bucketMinute).toBe(completedMin);

    // ── [C-5] & [C-6] Cookie Max-Age, Clear-Cookie on 403 logout, Cookie fallbacks, Active TOTP 2FA & Suspended Org ──
    const secStudio = await createStudio("W1 Cookie TOTP Hardening Org");
    const secOrg = secStudio.org;
    const secStub = organizationStub(secOrg.id);
    const secSession = await secStub.issueHumanSession({
      orgId: secOrg.id,
      actorType: "human",
      actorId: secOrg.createdByUserId,
      ttlSeconds: 3600,
    });
    // Add explicit active membership row to verify suspended org still denies cookie access.
    await env.DB.prepare(
      `INSERT OR IGNORE INTO organization_human_memberships (id, org_id, user_id, role, status, invited_by_user_id, created_at, updated_at)
       VALUES (?, ?, ?, 'owner', 'active', ?, ?, ?)`,
    )
      .bind(
        `hmem_${crypto.randomUUID().replaceAll("-", "")}`,
        secOrg.id,
        secOrg.createdByUserId,
        secOrg.createdByUserId,
        nowIso,
        nowIso,
      )
      .run();

    const cookieLogin1 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: `Bearer ${secSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(cookieLogin1.status).toBe(200);
    const loginSetCookies = cookieLogin1.headers.getSetCookie?.() ?? [
      cookieLogin1.headers.get("set-cookie") ?? "",
    ];
    expect(
      loginSetCookies.some(
        (c) => c.startsWith("__Host-kumiro_csrf=") && c.includes("Max-Age=604800"),
      ),
    ).toBe(true);
    const c1 = (await cookieLogin1.json()) as { csrf_token: string };
    const c1SessionVal = extractSetCookieVal(cookieLogin1, "__Host-kumiro_session");
    const cookieHeader1 = `__Host-kumiro_session=${c1SessionVal}; __Host-kumiro_csrf=${c1.csrf_token}`;

    // Prepare PAT before TOTP is activated via cookie so secSession remains unverified for TOTP challenge test below.
    const secEmp = await hire(secStudio.store, secOrg.id, "placeholder-cookie-rot-agent");
    const secRole = await env.DB.prepare(
      `SELECT id FROM roles WHERE org_id = ? AND code = 'employee'`,
    )
      .bind(secOrg.id)
      .first<{ id: string }>();
    await secStub.adoptEmployee({
      orgId: secOrg.id,
      actorType: "human",
      actorId: secOrg.createdByUserId,
      employeeId: secEmp.id,
    });
    await secStub.assignRole({
      orgId: secOrg.id,
      actorType: "human",
      actorId: secOrg.createdByUserId,
      employeeId: secEmp.id,
      roleId: secRole!.id,
    });
    const patIssue = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/tokens`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${secSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          employee_id: secEmp.id,
          name: "placeholder-cookie-rot-pat",
          scopes: ["room.read"],
          expires_in_days: 7,
        }),
      }),
      onEnv,
      ctx,
    );
    expect(patIssue.status).toBe(201);
    const patIssued = (await patIssue.json()) as { id: string };

    // Cookie-only fallback on /me/2fa/totp/* (setup + verify) and /orgs/:orgId/tokens/:tokenId/rotate!
    const cookieTotpStatus = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/status", {
        headers: { cookie: cookieHeader1 },
      }),
      onEnv,
      ctx,
    );
    expect(cookieTotpStatus.status).toBe(200);

    const cookieTotpSetup = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/setup", {
        method: "POST",
        headers: { cookie: cookieHeader1, "x-csrf-token": c1.csrf_token },
      }),
      onEnv,
      ctx,
    );
    expect(cookieTotpSetup.status).toBe(200);
    const setupData = (await cookieTotpSetup.json()) as {
      secret_base32: string;
      recovery_codes: string[];
    };
    const nowSec = Math.floor(Date.now() / 1000);
    // Verify using step-1 so current step (nowSec) remains unused for subsequent cookie login test.
    const stepMinusOneCode = await generateTotpCode(
      base32Decode(setupData.secret_base32),
      nowSec - 30,
    );
    const cookieTotpVerify = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          cookie: cookieHeader1,
          "x-csrf-token": c1.csrf_token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: stepMinusOneCode }),
      }),
      onEnv,
      ctx,
    );
    expect(cookieTotpVerify.status).toBe(200);
    const c1RotSession = extractSetCookieVal(cookieTotpVerify, "__Host-kumiro_session");
    const c1RotCsrf = extractSetCookieVal(cookieTotpVerify, "__Host-kumiro_csrf");
    const activeCookieHeader =
      c1RotSession && c1RotCsrf
        ? `__Host-kumiro_session=${c1RotSession}; __Host-kumiro_csrf=${c1RotCsrf}`
        : cookieHeader1;
    const activeCsrf = c1RotCsrf || c1.csrf_token;

    const cookieRotateNoCsrf = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/tokens/${patIssued.id}/rotate`, {
        method: "POST",
        headers: { cookie: activeCookieHeader },
      }),
      onEnv,
      ctx,
    );
    expect(cookieRotateNoCsrf.status).toBe(403);

    const cookieRotateOk = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/tokens/${patIssued.id}/rotate`, {
        method: "POST",
        headers: { cookie: activeCookieHeader, "x-csrf-token": activeCsrf },
      }),
      onEnv,
      ctx,
    );
    expect(cookieRotateOk.status).toBe(201);

    // Active TOTP enablement via cookieHeader1 revokes prior bearer session secSession;
    // a freshly issued bearer session is blocked without totp_code (401 TOTP_REQUIRED),
    // blocks invalid/replayed code (401 TOTP_INVALID), and succeeds with current step totp_code and single-use recovery_code!
    const revokedPriorBearer = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: `Bearer ${secSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(revokedPriorBearer.status).toBe(401);
    expect(((await revokedPriorBearer.json()) as { error?: { code?: string } }).error?.code).toBe(
      "SESSION_INVALID",
    );

    const postTotpSession = await secStub.issueHumanSession({
      orgId: secOrg.id,
      actorType: "human",
      actorId: secOrg.createdByUserId,
      ttlSeconds: 3600,
    });
    const cookieMissingTotp = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: `Bearer ${postTotpSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(cookieMissingTotp.status).toBe(401);
    expect(((await cookieMissingTotp.json()) as { error?: { code?: string } }).error?.code).toBe(
      "TOTP_REQUIRED",
    );

    const cookieReplayTotp = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/human-sessions/cookie`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${postTotpSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ totp_code: stepMinusOneCode }),
      }),
      onEnv,
      ctx,
    );
    expect(cookieReplayTotp.status).toBe(401);
    expect(((await cookieReplayTotp.json()) as { error?: { code?: string } }).error?.code).toBe(
      "TOTP_INVALID",
    );

    const currentStepCode = await generateTotpCode(base32Decode(setupData.secret_base32), nowSec);
    const cookieValidTotp = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/human-sessions/cookie`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${postTotpSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ totp_code: currentStepCode }),
      }),
      onEnv,
      ctx,
    );
    expect(cookieValidTotp.status).toBe(200);

    const cookieRecoveryOk = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/human-sessions/cookie`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${postTotpSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ recovery_code: setupData.recovery_codes[0] }),
      }),
      onEnv,
      ctx,
    );
    expect(cookieRecoveryOk.status).toBe(200);
    const c2SessionVal = extractSetCookieVal(cookieRecoveryOk, "__Host-kumiro_session");

    // Reusing the same recovery code fails 401 TOTP_INVALID.
    const cookieRecoveryReuse = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/human-sessions/cookie`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${postTotpSession.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ recovery_code: setupData.recovery_codes[0] }),
      }),
      onEnv,
      ctx,
    );
    expect(cookieRecoveryReuse.status).toBe(401);

    // Logout without CSRF returns 403 and preserves session cookies (prevents cross-site logout DoS).
    const trappedLogout = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/human-sessions/cookie/logout`, {
        method: "POST",
        headers: { cookie: `__Host-kumiro_session=${c2SessionVal}` },
      }),
      onEnv,
      ctx,
    );
    expect(trappedLogout.status).toBe(403);
    expect(trappedLogout.headers.getSetCookie?.() ?? []).toEqual([]);

    // Suspended org immediately denies cookie session even when membership row is active.
    await env.DB.prepare(`UPDATE organizations SET status = 'suspended' WHERE id = ?`)
      .bind(secOrg.id)
      .run();
    const suspendedWhoami = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${secOrg.id}/human-sessions/cookie`, {
        headers: { cookie: `__Host-kumiro_session=${c2SessionVal}` },
      }),
      onEnv,
      ctx,
    );
    expect(suspendedWhoami.status).toBe(401);

    // ── [C-7] Immutable Audit Full-Field Hash & Window / Cursor Pagination ───────────────────────
    const audStudio = await createStudio("W1 Hash Coverage Org");
    const audOrg = audStudio.org;
    const audStub = organizationStub(audOrg.id);
    const audSession = await audStub.issueHumanSession({
      orgId: audOrg.id,
      actorType: "human",
      actorId: audOrg.createdByUserId,
      ttlSeconds: 3600,
    });
    const baseHashInput = {
      org_id: audOrg.id,
      seq: 1,
      prev_hash: "0".repeat(64),
      category: "auth.login",
      action: "login",
      actor_type: "human",
      actor_id: audOrg.createdByUserId,
      target_type: "session",
      target_id: "ses_1",
      metadata_json: '{"role":"owner"}',
      ip_hash: "iphash_a",
      created_at: nowIso,
    };
    const auditChainKey = "placeholder-w1-test-audit-chain-key-32";
    const baseHash = await computeImmutableAuditHash(baseHashInput, auditChainKey);
    expect(
      await computeImmutableAuditHash({ ...baseHashInput, org_id: "org_tampered" }, auditChainKey),
    ).not.toBe(baseHash);
    expect(
      await computeImmutableAuditHash({ ...baseHashInput, actor_type: "system" }, auditChainKey),
    ).not.toBe(baseHash);
    expect(
      await computeImmutableAuditHash({ ...baseHashInput, target_type: "org" }, auditChainKey),
    ).not.toBe(baseHash);
    expect(
      await computeImmutableAuditHash(
        { ...baseHashInput, metadata_json: '{"role":"viewer"}' },
        auditChainKey,
      ),
    ).not.toBe(baseHash);
    expect(
      await computeImmutableAuditHash({ ...baseHashInput, ip_hash: "iphash_b" }, auditChainKey),
    ).not.toBe(baseHash);

    const e1 = await appendImmutableAuditEvent(
      env.DB,
      {
        orgId: audOrg.id,
        actorType: "human",
        actorId: audOrg.createdByUserId,
        category: "auth.login",
        action: "a1",
        metadata: { step: 1 },
        ipHash: "ip_1",
      },
      { auditChainKey },
    );
    await appendImmutableAuditEvent(
      env.DB,
      {
        orgId: audOrg.id,
        actorType: "human",
        actorId: audOrg.createdByUserId,
        category: "token.issue",
        action: "a2",
        metadata: { step: 2 },
        ipHash: "ip_2",
      },
      { auditChainKey },
    );
    await appendImmutableAuditEvent(
      env.DB,
      {
        orgId: audOrg.id,
        actorType: "human",
        actorId: audOrg.createdByUserId,
        category: "token.rotate",
        action: "a3",
        metadata: { step: 3 },
        ipHash: "ip_3",
      },
      { auditChainKey },
    );

    const page1Res = await worker.fetch(
      new Request(
        `https://placeholder-api.test/orgs/${audOrg.id}/immutable-audit?limit=2&before_seq=3`,
        { headers: { authorization: `Bearer ${audSession.token}` } },
      ),
      onEnv,
      ctx,
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      events: Array<{ seq: number }>;
      chain_valid: boolean;
    };
    expect(page1.chain_valid).toBe(true);
    expect(page1.events.map((e) => e.seq)).toEqual([2, 1]);

    const afterRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${audOrg.id}/immutable-audit?after=${e1.id}`, {
        headers: { authorization: `Bearer ${audSession.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(afterRes.status).toBe(200);
    const afterPage = (await afterRes.json()) as {
      events: Array<{ seq: number }>;
      chain_valid: boolean;
    };
    expect(afterPage.chain_valid).toBe(true);
    expect(afterPage.events.map((e) => e.seq)).toEqual([3, 2]);

    // ── [M-3] Rate Limit Burst Remaining=0, Min-Remaining Summary, Policy Guard, No Forged Bloat ──
    const emptyGuard = await consumeRateLimit(env.DB, { scopeType: "ip", scopeId: "" });
    expect(emptyGuard.allowed).toBe(true);

    const rlHardEnv = w1Env({ W1_RATE_LIMIT_ENABLED: "1" });
    const badBurstPolicy = await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/rate-limits/policies", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({
          scope_type: "ip",
          scope_id: "203.0.113.77",
          rpm_limit: 5,
          burst_limit: 10,
        }),
      }),
      rlHardEnv,
      ctx,
    );
    expect(badBurstPolicy.status).toBe(400);

    // Forged bearer without cf-connecting-ip creates 0 token or unknown-IP rows in rate_limit_events.
    const beforeRlCount =
      (await env.DB.prepare(`SELECT COUNT(*) AS n FROM rate_limit_events`).first<{ n: number }>())
        ?.n ?? 0;
    const forgedRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${audOrg.id}/rooms`, {
        headers: { authorization: "Bearer placeholder_forged_unmatched_bearer_token" },
      }),
      rlHardEnv,
      ctx,
    );
    expect(forgedRes.status).toBe(401);
    const afterRlCount =
      (await env.DB.prepare(`SELECT COUNT(*) AS n FROM rate_limit_events`).first<{ n: number }>())
        ?.n ?? 0;
    expect(afterRlCount).toBe(beforeRlCount);

    // Tighter IP burst policy (rpm=10, burst=1) vs looser org policy (rpm=20, burst=20):
    // 1st request allowed with X-RateLimit-Remaining: 0 (min across IP=0 and org=19), 2nd blocked 429 with X-RateLimit-Remaining: 0.
    await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/rate-limits/policies", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({
          scope_type: "ip",
          scope_id: "203.0.113.88",
          rpm_limit: 10,
          burst_limit: 1,
        }),
      }),
      rlHardEnv,
      ctx,
    );
    await worker.fetch(
      new Request("https://placeholder-api.test/admin/w1/rate-limits/policies", {
        method: "POST",
        headers: { "cf-access-jwt-assertion": adminJwt, "content-type": "application/json" },
        body: JSON.stringify({
          scope_type: "org",
          scope_id: audOrg.id,
          rpm_limit: 20,
          burst_limit: 20,
        }),
      }),
      rlHardEnv,
      ctx,
    );

    const burstReq1 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${audOrg.id}/rooms`, {
        headers: {
          authorization: `Bearer ${audSession.token}`,
          "cf-connecting-ip": "203.0.113.88",
        },
      }),
      rlHardEnv,
      ctx,
    );
    expect(burstReq1.status).toBe(200);
    expect(burstReq1.headers.get("x-ratelimit-remaining")).toBe("0");

    const burstReq2 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${audOrg.id}/rooms`, {
        headers: {
          authorization: `Bearer ${audSession.token}`,
          "cf-connecting-ip": "203.0.113.88",
        },
      }),
      rlHardEnv,
      ctx,
    );
    expect(burstReq2.status).toBe(429);
    expect(burstReq2.headers.get("x-ratelimit-remaining")).toBe("0");
  });

  it("R14-7 blocks Bearer hum_ sessions (Email OTP, OAuth, RPC) from accessing org resources until TOTP is verified", async () => {
    const { store, org } = await createStudio("R14-7 TOTP Gate Org");
    await store.createRoom(org.id, { name: "R14-7 Protected Room", departmentId: null });
    const ownerStub = organizationStub(org.id);
    const bootstrap = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const onEnv = w1Env({
      ENV: "test",
      W1_RATE_LIMIT_ENABLED: "0",
      TOTP_ENCRYPTION_KEY: "placeholder-w1-totp-encryption-key-32",
      AUDIT_CHAIN_KEY: "placeholder-w1-audit-chain-key-32",
      EMAIL_OTP_ENABLED: "1",
      EMAIL_OTP_HMAC_SECRET: "placeholder-w1-email-otp-hmac-secret-32chars",
    });

    const setupRes = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/setup", {
        method: "POST",
        headers: { authorization: `Bearer ${bootstrap.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as { secret_base32: string };
    const baseSec = Math.floor(Date.now() / 1000);
    const stepMinus1Code = await generateTotpCode(base32Decode(setup.secret_base32), baseSec - 30);

    const enableRes = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: `Bearer ${bootstrap.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: stepMinus1Code }),
      }),
      onEnv,
      ctx,
    );
    expect(enableRes.status).toBe(200);

    // Link an email identity and mint a fresh Email OTP hum_ bearer session.
    const otpEmail = "placeholder-r14-7@example.invalid";
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at)
       VALUES (?, ?, ?, ?)`,
    )
      .bind(otpEmail, org.createdByUserId, nowIso, nowIso)
      .run();

    let otpCode = "";
    setTestOtpDeliveryHook((payload) => {
      otpCode = payload.code;
    });
    try {
      const otpReq = await worker.fetch(
        new Request("https://placeholder-api.test/auth/email-otp/request", {
          method: "POST",
          headers: {
            "cf-connecting-ip": "203.0.113.147",
            "content-type": "application/json",
          },
          body: JSON.stringify({ email: otpEmail }),
        }),
        onEnv,
        ctx,
      );
      expect(otpReq.status).toBe(201);
      const { challenge_id: challengeId } = (await otpReq.json()) as { challenge_id: string };

      const otpVerify = await worker.fetch(
        new Request("https://placeholder-api.test/auth/email-otp/verify", {
          method: "POST",
          headers: {
            "cf-connecting-ip": "203.0.113.147",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            challenge_id: challengeId,
            email: otpEmail,
            code: otpCode,
            workspace_id: org.id,
          }),
        }),
        onEnv,
        ctx,
      );
      expect(otpVerify.status).toBe(200);
      const otpJson = (await otpVerify.json()) as {
        totp_required?: boolean;
        session: { token: string };
      };
      expect(otpJson.totp_required).toBe(true);

      // Also mint an OAuth hum_ bearer session and an RPC hum_ bearer session for the same user.
      const oauthId = `oauth_${crypto.randomUUID().replaceAll("-", "")}`;
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO oauth_identities (id, user_id, provider, provider_subject, email, profile_name, created_at, last_login_at)
           VALUES (?, ?, 'github', ?, ?, 'R14-7 Owner', ?, ?)`,
        ).bind(oauthId, org.createdByUserId, `sub_${oauthId}`, otpEmail, nowIso, nowIso),
        env.DB.prepare(
          `INSERT INTO oauth_workspace_links (oauth_identity_id, linked_by_user_id, org_id, created_at)
           VALUES (?, ?, ?, ?)`,
        ).bind(oauthId, org.createdByUserId, org.id, nowIso),
      ]);
      const oauthIssued = await ownerStub.issueOAuthHumanSession({
        orgId: org.id,
        userId: org.createdByUserId,
        oauthIdentityId: oauthId,
        ttlSeconds: 3600,
      });
      const rpcIssued = await ownerStub.issueHumanSession({
        orgId: org.id,
        actorType: "human",
        actorId: org.createdByUserId,
        ttlSeconds: 3600,
      });

      // Every unverified hum_ bearer token MUST be rejected (401/403) before TOTP step completes, including POST /v1/invites/accept.
      const invRawToken = `kmr_inv_${"a".repeat(48)}`;
      const { org: inviteSourceOrg } = await createStudio("R14-7 Invite Source Org");
      await env.DB.prepare(
        `INSERT INTO organization_human_invites (
           id, org_id, email_hash, role, token_hash, invited_by_user_id, status, expires_at, created_at
         ) VALUES (?, ?, ?, 'member', ?, ?, 'pending', ?, ?)`,
      )
        .bind(
          `hinv_${crypto.randomUUID().replaceAll("-", "")}`,
          inviteSourceOrg.id,
          await sha256Hex(otpEmail),
          await sha256Hex(invRawToken),
          inviteSourceOrg.createdByUserId,
          new Date(Date.now() + 3_600_000).toISOString(),
          nowIso,
        )
        .run();

      for (const candidateBearer of [otpJson.session.token, oauthIssued.token!, rpcIssued.token!]) {
        const bypassRooms = await worker.fetch(
          new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
            headers: { authorization: `Bearer ${candidateBearer}` },
          }),
          onEnv,
          ctx,
        );
        expect([401, 403]).toContain(bypassRooms.status);

        const bypassInvite = await worker.fetch(
          new Request("https://placeholder-api.test/v1/invites/accept", {
            method: "POST",
            headers: {
              authorization: `Bearer ${candidateBearer}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ invite_token: invRawToken }),
          }),
          onEnv,
          ctx,
        );
        expect([401, 403]).toContain(bypassInvite.status);
      }

      // Completing TOTP verification with the Email OTP bearer unlocks access for that session.
      const currentCode = await generateTotpCode(base32Decode(setup.secret_base32), baseSec);
      const unlockRes = await worker.fetch(
        new Request("https://placeholder-api.test/me/2fa/totp/verify", {
          method: "POST",
          headers: {
            authorization: `Bearer ${otpJson.session.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ code: currentCode }),
        }),
        onEnv,
        ctx,
      );
      expect(unlockRes.status).toBe(200);

      const allowedRooms = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
          headers: { authorization: `Bearer ${otpJson.session.token}` },
        }),
        onEnv,
        ctx,
      );
      expect(allowedRooms.status).toBe(200);
    } finally {
      setTestOtpDeliveryHook(null);
    }
  });

  it("R14-8 locks TOTP and recovery verification for 15 minutes after 5 failed attempts, blocks same-window replay, and records audit events", async () => {
    const { org } = await createStudio("R14-8 TOTP Lockout Org");
    const ownerStub = organizationStub(org.id);
    const session = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const onEnv = w1Env({
      W1_RATE_LIMIT_ENABLED: "0",
      TOTP_ENCRYPTION_KEY: "placeholder-w1-totp-encryption-key-32",
      AUDIT_CHAIN_KEY: "placeholder-w1-audit-chain-key-32",
    });

    const setupRes = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/setup", {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as {
      secret_base32: string;
      recovery_codes: string[];
    };
    const baseSec = Math.floor(Date.now() / 1000);
    const stepMinus1Code = await generateTotpCode(base32Decode(setup.secret_base32), baseSec - 30);

    const activateRes = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: stepMinus1Code }),
      }),
      onEnv,
      ctx,
    );
    expect(activateRes.status).toBe(200);

    // Same-window replay fails and writes an audit record.
    const replayRes = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: stepMinus1Code }),
      }),
      onEnv,
      ctx,
    );
    expect(replayRes.status).toBe(409);

    // Replay above consumes attempt 1/5; 2 bad TOTP codes (2-3/5) + 1 bad recovery (4/5) +
    // 1 bad disable (5/5) trigger the 15-minute user lockout (429).
    const currentValidCode = await generateTotpCode(base32Decode(setup.secret_base32), baseSec);
    const wrongDigitCode =
      currentValidCode === "000000" || stepMinus1Code === "000000" ? "999999" : "000000";

    for (let i = 0; i < 2; i += 1) {
      const badTotp = await worker.fetch(
        new Request("https://placeholder-api.test/me/2fa/totp/verify", {
          method: "POST",
          headers: {
            authorization: `Bearer ${session.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ code: wrongDigitCode }),
        }),
        onEnv,
        ctx,
      );
      expect(badTotp.status).toBe(401);
    }

    const badRec4 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ recovery_code: "ZZZZ-ZZZZ" }),
      }),
      onEnv,
      ctx,
    );
    expect(badRec4.status).toBe(401);

    const fifthAttempt = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/disable", {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ recovery_code: "YYYY-YYYY" }),
      }),
      onEnv,
      ctx,
    );
    expect(fifthAttempt.status).toBe(429);
    expect(Number(fifthAttempt.headers.get("retry-after") ?? "0")).toBeGreaterThanOrEqual(800);

    // Even valid TOTP or valid recovery code is rejected with 429 during 15-minute lockout.
    const blockedValidTotp = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code: currentValidCode }),
      }),
      onEnv,
      ctx,
    );
    expect(blockedValidTotp.status).toBe(429);

    const blockedValidRecovery = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/disable", {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ recovery_code: setup.recovery_codes[0] }),
      }),
      onEnv,
      ctx,
    );
    expect(blockedValidRecovery.status).toBe(429);

    const auditRows = await env.DB.prepare(
      `SELECT action FROM org_immutable_audit_logs WHERE org_id = ? ORDER BY seq ASC`,
    )
      .bind(org.id)
      .all<{ action: string }>();
    const actions = (auditRows.results ?? []).map((r) => r.action);
    expect(actions).toContain("totp.failure");
    expect(actions).toContain("totp.lockout");
  });

  it("R14-9 stores only SHA-256 hash in human_cookie_sessions, omits session token from JSON body, and resolves by hash", async () => {
    const { org } = await createStudio("R14-9 Hashed Cookie Org");
    const ownerStub = organizationStub(org.id);
    const session = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const onEnv = w1Env({
      W1_RATE_LIMIT_ENABLED: "0",
      TOTP_ENCRYPTION_KEY: "placeholder-w1-totp-encryption-key-32",
    });

    const issueRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(issueRes.status).toBe(200);
    const body = (await issueRes.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(typeof body.csrf_token).toBe("string");
    expect("session_id" in body).toBe(false);
    expect("token" in body).toBe(false);

    const setCookies = issueRes.headers.getSetCookie?.() ?? [
      issueRes.headers.get("set-cookie") ?? "",
    ];
    const match = setCookies.join("; ").match(/kumiro_session=([^;]+)/);
    expect(match).not.toBeNull();
    const rawCookieVal = match![1]!;
    expect(JSON.stringify(body)).not.toContain(rawCookieVal);

    const stored = await env.DB.prepare(
      `SELECT session_id FROM human_cookie_sessions WHERE org_id = ? LIMIT 1`,
    )
      .bind(org.id)
      .first<{ session_id: string }>();
    expect(stored?.session_id).toBe(await sha256Hex(rawCookieVal));
    expect(stored?.session_id.startsWith("cses_")).toBe(false);

    // Rate-limit middleware resolves cookie principal by SHA-256 hash so org/token rate-limit buckets apply
    const rlEnv = w1Env({
      W1_RATE_LIMIT_ENABLED: "1",
      TOTP_ENCRYPTION_KEY: "placeholder-w1-totp-encryption-key-32",
    });
    const cookieAuthedGet = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/retention`, {
        headers: {
          cookie: `__Host-kumiro_session=${rawCookieVal}`,
          "cf-connecting-ip": "203.0.113.149",
        },
      }),
      rlEnv,
      ctx,
    );
    expect(cookieAuthedGet.status).toBe(200);
    const cookieRlRow = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM rate_limit_events WHERE scope_type = 'token' AND scope_id = ?`,
    )
      .bind((await sha256Hex(rawCookieVal)).slice(0, 32))
      .first<{ n: number }>();
    expect(cookieRlRow?.n ?? 0).toBeGreaterThanOrEqual(1);
  });

  it("R14-14 signs immutable audit hashes with HMAC AUDIT_CHAIN_KEY, fails closed when unset, and enforces audit_retention_days", async () => {
    const { org } = await createStudio("R14-14 HMAC Audit Org");
    const ownerStub = organizationStub(org.id);
    const session = await ownerStub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const keyedEnv = w1Env({
      W1_RATE_LIMIT_ENABLED: "0",
      AUDIT_CHAIN_KEY: "placeholder-r14-audit-hmac-key-0123456789",
    });

    // Configure 30-day audit retention policy.
    const retRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/retention`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ message_retention_days: 30, audit_retention_days: 30 }),
      }),
      keyedEnv,
      ctx,
    );
    expect(retRes.status).toBe(200);

    // Emit an audited event under keyedEnv -> entry_hash must be HMAC-SHA256 (not plain SHA-256).
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const verifyKeyedEmpty = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/immutable-audit/verify`, {
          method: "POST",
          headers: { authorization: `Bearer ${session.token}` },
        }),
        keyedEnv,
        ctx,
      );
      expect(verifyKeyedEmpty.status).toBe(200);

      // Trigger an audited privacy export under keyedEnv.
      const expRes = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/privacy/exports`, {
          method: "POST",
          headers: { authorization: `Bearer ${session.token}` },
        }),
        keyedEnv,
        ctx,
      );
      expect(expRes.status).toBe(201);

      const row = await env.DB.prepare(
        `SELECT org_id, seq, prev_hash, entry_hash, category, action, actor_type, actor_id,
                target_type, target_id, metadata_json, ip_hash, created_at
         FROM org_immutable_audit_logs
         WHERE org_id = ?
         ORDER BY seq DESC
         LIMIT 1`,
      )
        .bind(org.id)
        .first<{
          org_id: string;
          seq: number;
          prev_hash: string;
          entry_hash: string;
          category: string;
          action: string;
          actor_type: string;
          actor_id: string;
          target_type: string | null;
          target_id: string | null;
          metadata_json: string;
          ip_hash: string | null;
          created_at: string;
        }>();
      expect(row).not.toBeNull();
      const unkeyedSha = await sha256Hex(
        JSON.stringify({
          org_id: row!.org_id,
          seq: row!.seq,
          prev_hash: row!.prev_hash,
          category: row!.category,
          action: row!.action,
          actor_type: row!.actor_type,
          actor_id: row!.actor_id,
          target_type: row!.target_type ?? null,
          target_id: row!.target_id ?? null,
          metadata_json: row!.metadata_json,
          ip_hash: row!.ip_hash ?? null,
          created_at: row!.created_at,
        }),
      );
      expect(row!.entry_hash).not.toBe(unkeyedSha);

      // Verifying with wrong AUDIT_CHAIN_KEY must detect mismatch (valid: false).
      const wrongKeyVerify = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/immutable-audit/verify`, {
          method: "POST",
          headers: { authorization: `Bearer ${session.token}` },
        }),
        w1Env({
          W1_RATE_LIMIT_ENABLED: "0",
          AUDIT_CHAIN_KEY: "placeholder-wrong-audit-hmac-key-9999999",
        }),
        ctx,
      );
      expect(((await wrongKeyVerify.json()) as { valid: boolean }).valid).toBe(false);

      // Missing AUDIT_CHAIN_KEY fails closed before the export side effect is persisted.
      const { org: missingKeyOrg } = await createStudio("R14-14 Missing Key Org");
      const noKeySession = await organizationStub(missingKeyOrg.id).issueHumanSession({
        orgId: missingKeyOrg.id,
        actorType: "human",
        actorId: missingKeyOrg.createdByUserId,
        ttlSeconds: 3600,
      });
      const noKeyEnv = w1Env({ W1_RATE_LIMIT_ENABLED: "0", AUDIT_CHAIN_KEY: "" });
      errorSpy.mockClear();
      const noKeyExport = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${missingKeyOrg.id}/privacy/exports`, {
          method: "POST",
          headers: { authorization: `Bearer ${noKeySession.token}` },
        }),
        noKeyEnv,
        ctx,
      );
      expect(noKeyExport.status).toBe(500);
      expect(errorSpy).toHaveBeenCalled();
      const noKeyExportCount = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM org_data_exports WHERE org_id = ?`,
      )
        .bind(missingKeyOrg.id)
        .first<{ n: number }>();
      expect(noKeyExportCount?.n ?? 0).toBe(0);

      // Retention enforcement: advance evaluation 45 days past audit_retention_days (30d) -> audit query withholds expired entries.
      const { org: retOrg } = await createStudio("R14-14 Retention Enforce Org");
      const retOwnerSession = await organizationStub(retOrg.id).issueHumanSession({
        orgId: retOrg.id,
        actorType: "human",
        actorId: retOrg.createdByUserId,
        ttlSeconds: 3600,
      });
      await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${retOrg.id}/privacy/retention`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${retOwnerSession.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ message_retention_days: 30, audit_retention_days: 30 }),
        }),
        keyedEnv,
        ctx,
      );
      const oldIso = new Date(Date.now() - 45 * 86_400_000).toISOString();
      const oldHash = await computeImmutableAuditHash(
        {
          org_id: retOrg.id,
          seq: 1,
          prev_hash: "0".repeat(64),
          category: "auth.login",
          action: "legacy.expired",
          actor_type: "human",
          actor_id: retOrg.createdByUserId,
          target_type: null,
          target_id: null,
          metadata_json: "{}",
          ip_hash: null,
          created_at: oldIso,
        },
        "placeholder-r14-audit-hmac-key-0123456789",
      );
      await env.DB.prepare(
        `INSERT INTO org_immutable_audit_logs (
           id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id,
           category, action, target_type, target_id, metadata_json, ip_hash, created_at
         ) VALUES (?, ?, 1, ?, ?, 'human', ?, 'auth.login', 'legacy.expired', NULL, NULL, '{}', NULL, ?)`,
      )
        .bind(createId("evt"), retOrg.id, "0".repeat(64), oldHash, retOrg.createdByUserId, oldIso)
        .run();

      await appendImmutableAuditEvent(
        env.DB,
        {
          orgId: retOrg.id,
          actorType: "human",
          actorId: retOrg.createdByUserId,
          category: "auth.login",
          action: "recent.retained",
        },
        { auditChainKey: "placeholder-r14-audit-hmac-key-0123456789" },
      );

      await runW1PrivacyLifecycleSweep(keyedEnv);
      const remainingCount = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM org_immutable_audit_logs WHERE org_id = ? AND action = 'legacy.expired'`,
      )
        .bind(retOrg.id)
        .first<{ n: number }>();
      expect(remainingCount?.n ?? 0).toBe(0);

      const postPruneVerify = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${retOrg.id}/immutable-audit/verify`, {
          method: "POST",
          headers: { authorization: `Bearer ${retOwnerSession.token}` },
        }),
        keyedEnv,
        ctx,
      );
      expect(postPruneVerify.status).toBe(200);
      expect(((await postPruneVerify.json()) as { valid: boolean }).valid).toBe(true);

      const auditListRes = await worker.fetch(
        new Request(`https://placeholder-api.test/orgs/${retOrg.id}/immutable-audit`, {
          headers: { authorization: `Bearer ${retOwnerSession.token}` },
        }),
        keyedEnv,
        ctx,
      );
      expect(auditListRes.status).toBe(200);
      const listed = (await auditListRes.json()) as {
        events: Array<{ action: string }>;
        chain_valid: boolean;
      };
      expect(listed.events.some((e) => e.action === "legacy.expired")).toBe(false);
      expect(listed.events.some((e) => e.action === "recent.retained")).toBe(true);
      expect(listed.chain_valid).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("R14-15 requires dedicated TOTP_ENCRYPTION_KEY and refuses TOTP setup when only WEBHOOK_ENCRYPTION_KEY is present", async () => {
    const { org } = await createStudio("R14-15 Dedicated TOTP Key Org");
    const session = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });

    const webhookOnlyEnv = w1Env({
      W1_RATE_LIMIT_ENABLED: "0",
      WEBHOOK_ENCRYPTION_KEY: "placeholder-webhook-only-key-0123456789",
      TOTP_ENCRYPTION_KEY: "",
    });
    const refused = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/setup", {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}` },
      }),
      webhookOnlyEnv,
      ctx,
    );
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { error?: { code?: string } }).error?.code).toBe(
      "TOTP_ENCRYPTION_KEY_MISSING",
    );

    const dedicatedTotpEnv = w1Env({
      W1_RATE_LIMIT_ENABLED: "0",
      WEBHOOK_ENCRYPTION_KEY: "",
      TOTP_ENCRYPTION_KEY: "placeholder-dedicated-totp-key-0123456789",
    });
    const accepted = await worker.fetch(
      new Request("https://placeholder-api.test/me/2fa/totp/setup", {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}` },
      }),
      dedicatedTotpEnv,
      ctx,
    );
    expect(accepted.status).toBe(200);
  });

  it("R14-17 issues and clears cookie sessions with __Host- prefix", async () => {
    const { org } = await createStudio("R14-17 Host Prefix Cookie Org");
    const session = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const onEnv = w1Env({
      W1_RATE_LIMIT_ENABLED: "0",
      TOTP_ENCRYPTION_KEY: "placeholder-w1-totp-encryption-key-32",
    });

    const issueRes = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}` },
      }),
      onEnv,
      ctx,
    );
    expect(issueRes.status).toBe(200);
    const setCookies = issueRes.headers.getSetCookie?.() ?? [
      issueRes.headers.get("set-cookie") ?? "",
    ];
    expect(setCookies.some((c) => c.startsWith("__Host-kumiro_session="))).toBe(true);
    expect(setCookies.some((c) => c.startsWith("__Host-kumiro_csrf="))).toBe(true);
  });
});
