import { sha256Hex } from "@ai-company/domain";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import changelogEntriesJson from "../../../docs/changelog/entries.json";
import { applyCors, originDecision } from "../src/http-guard";
import { registerPlatformAdmin } from "../src/platform-admin";
import {
  BASELINE_CHANGELOG_ENTRIES,
  SYSTEM_EMAIL_LOCALES,
  SYSTEM_EMAIL_TEMPLATES,
  escapeHtml,
  registerW8StatusEmailRoutes,
  renderSystemEmailTemplate,
  type ApiApp,
} from "../src/w8-status-emails";
import { createStudio, hire, openBrowserSession, organizationStub } from "./helpers";

type AppEnv = { Bindings: Env; Variables: { requestId: string } };

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const ACCESS_ISSUER = "https://kumiro-admin-test.cloudflareaccess.com";
const ADMIN_AUD = "d".repeat(64);
const CONSOLE_AUD = "a".repeat(64);
const ADMIN_EMAIL = "placeholder-w8-admin@kumiro.example";
const NON_ADMIN_EMAIL = "placeholder-user@kumiro.example";

let adminSigningKey: CryptoKey;
let adminJwtToken: string;
let consoleJwtToken: string;
let nonAdminJwtToken: string;

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function signAccessJwt(audience: string, actorEmail: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const encode = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
  const message =
    encode({ alg: "RS256", kid: "placeholder-w8-kid" }) +
    "." +
    encode({
      iss: ACCESS_ISSUER,
      aud: [audience],
      sub: "placeholder-sub-" + actorEmail,
      email: actorEmail,
      exp: now + 300,
      iat: now,
      type: "app",
    });
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    adminSigningKey,
    new TextEncoder().encode(message),
  );
  return `${message}.${b64url(new Uint8Array(sig))}`;
}

function createW8TestApp(fetcher?: typeof fetch): ApiApp {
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
  registerW8StatusEmailRoutes(app as unknown as ApiApp, fetcher ? { fetcher } : undefined);
  return app as unknown as ApiApp;
}

function w8Env(overrides: Record<string, unknown> = {}): Env {
  const base: Record<string, unknown> = {
    ...env,
    V7_GATEWAY_ENABLED: "0",
    W1_IMMUTABLE_AUDIT_ENABLED: "1",
    W8_PUBLIC_STATUS_ENABLED: "1",
    W8_DOCS_V2_ENABLED: "1",
    W8_SYSTEM_EMAILS_ENABLED: "1",
    ACCESS_TEAM_DOMAIN: ACCESS_ISSUER,
    ACCESS_AUD: CONSOLE_AUD,
    ADMIN_ACCESS_AUD: ADMIN_AUD,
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
  if (!issued.token) {
    throw new Error(`Failed to issue human session: ${issued.reason}`);
  }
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
  adminSigningKey = pair.privateKey;
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== `${ACCESS_ISSUER}/cdn-cgi/access/certs`) {
      throw new Error(`Unexpected outbound fetch in W8 test: ${url}`);
    }
    return Response.json({ keys: [{ ...publicJwk, kid: "placeholder-w8-kid", alg: "RS256" }] });
  });

  await env.DB.prepare("INSERT OR IGNORE INTO platform_admins (email, created_at) VALUES (?, ?)")
    .bind(ADMIN_EMAIL, new Date().toISOString())
    .run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO permissions (code, description) VALUES ('platform.admin', 'Platform admin')",
  ).run();

  adminJwtToken = await signAccessJwt(ADMIN_AUD, ADMIN_EMAIL);
  consoleJwtToken = await signAccessJwt(CONSOLE_AUD, ADMIN_EMAIL);
  nonAdminJwtToken = await signAccessJwt(ADMIN_AUD, NON_ADMIN_EMAIL);
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe("Wave 8: Public Status, Admin Incidents, Changelog & System Emails", () => {
  it("enforces default-OFF flags (404 FEATURE_DISABLED) and checks verifyPlatformAdmin (403) before flag on admin routes", async () => {
    const app = createW8TestApp();
    const { org } = await createStudio("W8 Flag Gate Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    const offEnv = w8Env({
      W8_PUBLIC_STATUS_ENABLED: "0",
      W8_DOCS_V2_ENABLED: "0",
      W8_SYSTEM_EMAILS_ENABLED: "0",
    });

    for (const [method, path, body] of [
      ["GET", "/v1/status/public", undefined],
      ["GET", "/v1/changelog/public", undefined],
      ["POST", `/orgs/${org.id}/emails/v2/preview`, { template_code: "welcome", locale: "en" }],
      [
        "POST",
        `/orgs/${org.id}/emails/v2/send`,
        { to_email: "user@kumiro.example", template_code: "welcome", locale: "en" },
      ],
      ["GET", `/orgs/${org.id}/emails/v2/outbox`, undefined],
    ] as const) {
      const res = await app.fetch(
        new Request(`https://placeholder-api.test${path}`, {
          method,
          headers: {
            authorization: `Bearer ${ownerToken}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
        offEnv,
        ctx,
      );
      expect(res.status, `${method} ${path}`).toBe(404);
      const json = (await res.json()) as { error?: { code?: string } };
      expect(json.error?.code).toBe("FEATURE_DISABLED");
    }

    // Admin routes must return 403 Access denied BEFORE checking W8_PUBLIC_STATUS_ENABLED
    for (const [label, jwt] of [
      ["no jwt", undefined],
      ["console aud jwt", consoleJwtToken],
      ["non-admin email jwt", nonAdminJwtToken],
    ] as const) {
      const createRes = await app.fetch(
        new Request("https://placeholder-api.test/admin/w8/status/incidents", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}),
          },
          body: JSON.stringify({ title: "Unauthorized test" }),
        }),
        offEnv,
        ctx,
      );
      expect(createRes.status, `POST admin (${label})`).toBe(403);
      expect((await createRes.json()) as { error?: string }).toEqual({ error: "Access denied" });

      const patchRes = await app.fetch(
        new Request("https://placeholder-api.test/admin/w8/status/incidents/inc_missing", {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}),
          },
          body: JSON.stringify({ status: "resolved" }),
        }),
        offEnv,
        ctx,
      );
      expect(patchRes.status, `PATCH admin (${label})`).toBe(403);
      expect((await patchRes.json()) as { error?: string }).toEqual({ error: "Access denied" });
    }

    // Valid platform admin with flag OFF gets 404 FEATURE_DISABLED
    const validAdminOff = await app.fetch(
      new Request("https://placeholder-api.test/admin/w8/status/incidents", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({ title: "Flag off check" }),
      }),
      offEnv,
      ctx,
    );
    expect(validAdminOff.status).toBe(404);
    expect(((await validAdminOff.json()) as { error?: { code?: string } }).error?.code).toBe(
      "FEATURE_DISABLED",
    );
  });

  it("GET /v1/status/public reads W1 telemetry without PII and supports admin incident create/resolve lifecycle", async () => {
    const app = createW8TestApp();
    const onEnv = w8Env();
    const nowIso = new Date().toISOString();
    const bucketMinute = nowIso.slice(0, 16);

    await env.DB.prepare(
      `INSERT OR REPLACE INTO system_request_metrics (
         bucket_minute, route_group, request_count, error_5xx_count, do_busy_count,
         queue_depth, max_latency_ms, total_latency_ms, updated_at
       ) VALUES (?, 'v1', 100, 2, 1, 0, 140, 2500, ?)`,
    )
      .bind(bucketMinute, nowIso)
      .run();

    // Unseeded w8_status_components returns fallback default core components
    const initialRes = await app.fetch(
      new Request("https://placeholder-api.test/v1/status/public", {
        headers: { "cf-connecting-ip": "203.0.113.10" },
      }),
      onEnv,
      ctx,
    );
    expect(initialRes.status).toBe(200);
    const initialBody = (await initialRes.json()) as {
      overall_status: string;
      components: Array<{ slug: string; status: string }>;
      active_incidents: unknown[];
      recent_incidents: unknown[];
      telemetry: { db_ok: boolean; total_requests: number; errors_5xx: number };
      last_health_check_at: string;
    };
    expect(initialBody.overall_status).toBe("operational");
    expect(initialBody.components.length).toBeGreaterThanOrEqual(5);
    expect(initialBody.telemetry.db_ok).toBe(true);
    expect(initialBody.telemetry.total_requests).toBeGreaterThanOrEqual(100);
    expect(initialBody.last_health_check_at).toBeTruthy();

    // Admin creates incident with accidental email/org_id/internal-host to verify public scrubbing
    const fakeOrgId = "org_" + "ab".repeat(16);
    const createRes = await app.fetch(
      new Request("https://placeholder-api.test/admin/w8/status/incidents", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({
          title: `Elevated API latency on ${fakeOrgId} reported by ops@kumiro.example`,
          severity: "major",
          status: "investigating",
          affected_components: ["api-gateway"],
          message: "Investigating upstream worker-node.internal latency spike",
        }),
      }),
      onEnv,
      ctx,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      incident: { id: string; status: string; severity: string };
    };
    expect(created.incident.status).toBe("investigating");

    const duringRes = await app.fetch(
      new Request("https://placeholder-api.test/v1/status/public", {
        headers: { "cf-connecting-ip": "203.0.113.10" },
      }),
      onEnv,
      ctx,
    );
    expect(duringRes.status).toBe(200);
    const duringText = await duringRes.text();
    const duringBody = JSON.parse(duringText) as {
      overall_status: string;
      active_incidents: Array<{
        id: string;
        created_by?: string;
        updates: Array<{ message: string }>;
      }>;
    };
    expect(duringBody.overall_status).toBe("partial_outage");
    expect(duringBody.active_incidents.some((i) => i.id === created.incident.id)).toBe(true);
    // Zero PII / admin email / org_id / internal hostname in public status response
    expect(duringText).not.toContain(ADMIN_EMAIL);
    expect(duringText).not.toContain("ops@kumiro.example");
    expect(duringText).not.toContain(fakeOrgId);
    expect(duringText).not.toContain("worker-node.internal");

    // Admin resolves incident
    const resolveRes = await app.fetch(
      new Request(`https://placeholder-api.test/admin/w8/status/incidents/${created.incident.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({
          status: "resolved",
          message: "Routing stabilized and latency returned to baseline.",
        }),
      }),
      onEnv,
      ctx,
    );
    expect(resolveRes.status).toBe(200);
    const resolvedJson = (await resolveRes.json()) as {
      incident: { status: string; resolved_at: string | null; updates: Array<{ status: string }> };
    };
    expect(resolvedJson.incident.status).toBe("resolved");
    expect(resolvedJson.incident.resolved_at).toBeTruthy();
    expect(resolvedJson.incident.updates.length).toBe(2);

    const afterRes = await app.fetch(
      new Request("https://placeholder-api.test/v1/status/public", {
        headers: { "cf-connecting-ip": "203.0.113.10" },
      }),
      onEnv,
      ctx,
    );
    expect(afterRes.status).toBe(200);
    const afterBody = (await afterRes.json()) as {
      overall_status: string;
      active_incidents: Array<{ id: string }>;
      recent_incidents: Array<{ id: string }>;
    };
    expect(afterBody.overall_status).toBe("operational");
    expect(afterBody.active_incidents.some((i) => i.id === created.incident.id)).toBe(false);
    expect(afterBody.recent_incidents.some((i) => i.id === created.incident.id)).toBe(true);

    // Rate limit enforcement on /v1/status/public
    const rlIp = "203.0.113.88";
    const rlScopeId = await sha256Hex(`w8_status:${rlIp}`);
    await env.DB.prepare(
      `INSERT OR REPLACE INTO rate_limit_policies (
         id, scope_type, scope_id, rpm_limit, burst_limit, blocked_until, updated_by, updated_at
       ) VALUES (?, 'ip', ?, 1, 1, NULL, 'test', ?)`,
    )
      .bind(`pol_${rlScopeId.slice(0, 16)}`, rlScopeId, nowIso)
      .run();

    const rlFirst = await app.fetch(
      new Request("https://placeholder-api.test/v1/status/public", {
        headers: { "cf-connecting-ip": rlIp },
      }),
      onEnv,
      ctx,
    );
    expect(rlFirst.status).toBe(200);
    const rlSecond = await app.fetch(
      new Request("https://placeholder-api.test/v1/status/public", {
        headers: { "cf-connecting-ip": rlIp },
      }),
      onEnv,
      ctx,
    );
    expect(rlSecond.status).toBe(429);
    expect(rlSecond.headers.get("retry-after")).toBeTruthy();
  });

  it("GET /v1/changelog/public serves baseline fallback, D1 filtering, scrubbing, and IP rate limiting", async () => {
    const app = createW8TestApp();
    const onEnv = w8Env();

    // Baseline fallback when w8_changelog_entries is empty
    const baseRes = await app.fetch(
      new Request("https://placeholder-api.test/v1/changelog/public?category=docs&limit=2", {
        headers: { "cf-connecting-ip": "203.0.113.20" },
      }),
      onEnv,
      ctx,
    );
    expect(baseRes.status).toBe(200);
    const baseJson = (await baseRes.json()) as {
      source: string;
      entries: Array<{ category: string; title_en: string; title_vi: string; title_ja: string }>;
    };
    expect(baseJson.source).toBe("baseline");
    expect(baseJson.entries.length).toBeGreaterThanOrEqual(1);
    expect(baseJson.entries.every((e) => e.category === "docs")).toBe(true);

    // Invalid category / limit rejected
    const badCat = await app.fetch(
      new Request("https://placeholder-api.test/v1/changelog/public?category=unknown"),
      onEnv,
      ctx,
    );
    expect(badCat.status).toBe(400);
    const badLimit = await app.fetch(
      new Request("https://placeholder-api.test/v1/changelog/public?limit=0"),
      onEnv,
      ctx,
    );
    expect(badLimit.status).toBe(400);

    // Seed D1 changelog rows and verify ordering + scrubbing
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR REPLACE INTO w8_changelog_entries (
           id, slug, version_tag, category, title_en, title_vi, title_ja,
           summary_en, summary_vi, summary_ja, pr_number, published_at, created_at
         ) VALUES (?, ?, 'v0.8.1', 'feature', ?, 'Tính năng mới', '新機能', ?, 'Tóm tắt', '概要', 810, '2026-12-16T10:00:00Z', ?)`,
      ).bind(
        "chg_d1_1",
        "w8-d1-feature",
        "Public feature release",
        "Avoided CVE-2026-0001 vulnerability and scrubbed owner@kumiro.example",
        nowIso,
      ),
      env.DB.prepare(
        `INSERT OR REPLACE INTO w8_changelog_entries (
           id, slug, version_tag, category, title_en, title_vi, title_ja,
           summary_en, summary_vi, summary_ja, pr_number, published_at, created_at
         ) VALUES ('chg_d1_2', 'w8-d1-docs', 'v0.8.0', 'docs', 'Docs V2', 'Tài liệu V2', 'ドキュメント V2', 'Docs summary', 'Tóm tắt tài liệu', 'ドキュメント概要', 805, '2026-12-15T10:00:00Z', ?)`,
      ).bind(nowIso),
    ]);

    const d1AllRes = await app.fetch(
      new Request("https://placeholder-api.test/v1/changelog/public?limit=1", {
        headers: { "cf-connecting-ip": "203.0.113.20" },
      }),
      onEnv,
      ctx,
    );
    expect(d1AllRes.status).toBe(200);
    const d1AllText = await d1AllRes.text();
    const d1All = JSON.parse(d1AllText) as {
      source: string;
      entries: Array<{ id: string; summary_en: string }>;
    };
    expect(d1All.source).toBe("d1");
    expect(d1All.entries.length).toBe(1);
    expect(d1All.entries[0]?.id).toBe("chg_d1_1");
    expect(d1AllText).not.toContain("CVE-2026-0001");
    expect(d1AllText).not.toContain("vulnerability");
    expect(d1AllText).not.toContain("owner@kumiro.example");

    const d1DocsRes = await app.fetch(
      new Request("https://placeholder-api.test/v1/changelog/public?category=docs", {
        headers: { "cf-connecting-ip": "203.0.113.20" },
      }),
      onEnv,
      ctx,
    );
    expect(d1DocsRes.status).toBe(200);
    const d1Docs = (await d1DocsRes.json()) as { entries: Array<{ id: string }> };
    expect(d1Docs.entries.map((e) => e.id)).toEqual(["chg_d1_2"]);

    // Rate limit enforcement on /v1/changelog/public
    const rlIp = "203.0.113.99";
    const rlScopeId = await sha256Hex(`w8_changelog:${rlIp}`);
    await env.DB.prepare(
      `INSERT OR REPLACE INTO rate_limit_policies (
         id, scope_type, scope_id, rpm_limit, burst_limit, blocked_until, updated_by, updated_at
       ) VALUES (?, 'ip', ?, 1, 1, NULL, 'test', ?)`,
    )
      .bind(`pol_${rlScopeId.slice(0, 16)}`, rlScopeId, nowIso)
      .run();

    const chg1 = await app.fetch(
      new Request("https://placeholder-api.test/v1/changelog/public", {
        headers: { "cf-connecting-ip": rlIp },
      }),
      onEnv,
      ctx,
    );
    expect(chg1.status).toBe(200);
    const chg2 = await app.fetch(
      new Request("https://placeholder-api.test/v1/changelog/public", {
        headers: { "cf-connecting-ip": rlIp },
      }),
      onEnv,
      ctx,
    );
    expect(chg2.status).toBe(429);
  });

  it("renders all system email templates across 3 locales safely with HTML escaping, CRLF stripping, and accurate Kumiro pricing", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");

    const xssPayload = `<script>alert(1)</script><img src=x onerror="alert('xss')">`;
    const crlfPayload = `Kumiro\r\nBcc: attacker@kumiro.example`;

    for (const templateCode of SYSTEM_EMAIL_TEMPLATES) {
      for (const locale of SYSTEM_EMAIL_LOCALES) {
        const rendered = renderSystemEmailTemplate(templateCode, locale, {
          org_name: crlfPayload,
          display_name: xssPayload,
          recipient_name: xssPayload,
          inviter_name: xssPayload,
          room_name: xssPayload,
          plan_name: `Pro & <script>${xssPayload}</script>`,
          invoice_id: `inv_1\r\nX-Injected: yes`,
          amount_display: `$8.00 <script>`,
          tax_display: `$0.80`,
          invoice_date: `2026-12-17`,
          billing_period: `monthly\r\n`,
          role: `admin<script>`,
          expires_at: `2026-12-24T00:00:00Z`,
          attempt: `2`,
          grace_until: `2026-12-24T00:00:00Z`,
          scheduled_for: `2026-12-24T00:00:00Z`,
          deleted_at: `2026-12-24T00:00:00Z`,
          current_spend: `$19.00<script>`,
          budget_limit: `$20.00"`,
          threshold_pct: `95%`,
          days_remaining: `2`,
          trial_ends_at: `2026-12-19T00:00:00Z`,
          action_url: "javascript:alert(1)",
        });

        expect(rendered.subject.length).toBeGreaterThan(0);
        expect(rendered.text.length).toBeGreaterThan(0);
        expect(rendered.html.length).toBeGreaterThan(0);

        // No raw CR/LF in subject
        expect(rendered.subject).not.toMatch(/[\r\n]/);
        // No unescaped HTML injection or javascript: URI
        expect(rendered.html).not.toContain("<script>");
        expect(rendered.html).not.toContain("<img ");
        expect(rendered.html).not.toContain("javascript:alert(1)");
        expect(rendered.html).toContain("&lt;script&gt;");
        expect(rendered.html).toContain("https://kumiro.dev");

        if (
          templateCode === "welcome" ||
          templateCode === "trial_expiring" ||
          templateCode === "invoice"
        ) {
          expect(rendered.text).toMatch(/Free\s*[（(]\$0[)）]/);
          expect(rendered.text).toContain("$8");
          expect(rendered.text).toContain("$80");
          expect(rendered.text).toContain("$20");
          expect(rendered.text).toContain("$200");
          expect(rendered.text).toContain("14");
        }
      }
    }
  });

  it("enforces human owner/admin RBAC, zero-PII recipient_hash, org-scoped idempotency, cloudflare default, invoice block, and webhook SSRF/fail-closed checks", async () => {
    const fetchCalls: Array<{ url: string; body: string }> = [];
    const mockFetcher: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        const parsed = new URL(url);
        const name = parsed.searchParams.get("name");
        const rrType = parsed.searchParams.get("type");
        if (rrType === "A" && name === "rebind.kumiro.example") {
          return Response.json({ Answer: [{ type: 1, data: "10.0.0.5" }] });
        }
        if (rrType === "A") {
          return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
        }
        return Response.json({ Answer: [] });
      }
      const bodyText = typeof init?.body === "string" ? init.body : "";
      fetchCalls.push({ url, body: bodyText });
      if (url === "https://fail-mail.kumiro.example/send") {
        return new Response("upstream error", { status: 500 });
      }
      return Response.json({ accepted: true }, { status: 202 });
    };

    const app = createW8TestApp(mockFetcher);
    const { store, org } = await createStudio("W8 Email Org");
    const { org: otherOrg } = await createStudio("W8 Other Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const otherOwnerToken = await issueHumanToken(otherOrg.id, otherOrg.createdByUserId);

    // Employee agent cannot call preview/send/outbox
    const emp = await hire(store, org.id, "Email Agent");
    const empSession = await openBrowserSession(org, emp.id);
    const empRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/preview`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${empSession.token}`,
          "x-employee-id": emp.id,
        },
        body: JSON.stringify({ template_code: "welcome", locale: "en" }),
      }),
      w8Env(),
      ctx,
    );
    expect(empRes.status).toBe(403);

    // Member human (non-owner/non-admin) is denied; admin human is allowed
    const memberUser = await store.createHumanUser({ displayName: "Regular Member" });
    await env.DB.prepare(
      `INSERT INTO organization_human_memberships (org_id, user_id, role, status, created_at, updated_at)
       VALUES (?, ?, 'member', 'active', ?, ?)`,
    )
      .bind(org.id, memberUser.id, new Date().toISOString(), new Date().toISOString())
      .run();
    const addedMember = await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: memberUser.id,
      role: "member",
    });
    expect(addedMember.decision).toBe("ALLOW");
    const memberToken = await issueHumanToken(org.id, memberUser.id);
    const memberDenied = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/outbox`, {
        headers: { authorization: `Bearer ${memberToken}` },
      }),
      w8Env(),
      ctx,
    );
    expect(memberDenied.status).toBe(403);

    const adminUser = await store.createHumanUser({ displayName: "Org Admin" });
    await env.DB.prepare(
      `INSERT INTO organization_human_memberships (org_id, user_id, role, status, created_at, updated_at)
       VALUES (?, ?, 'admin', 'active', ?, ?)`,
    )
      .bind(org.id, adminUser.id, new Date().toISOString(), new Date().toISOString())
      .run();
    const addedAdmin = await organizationStub(org.id).upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: adminUser.id,
      role: "admin",
    });
    expect(addedAdmin.decision).toBe("ALLOW");
    const adminToken = await issueHumanToken(org.id, adminUser.id);
    const adminOutboxOk = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/outbox`, {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
      w8Env(),
      ctx,
    );
    expect(adminOutboxOk.status).toBe(200);

    // Preview does NOT write to outbox
    const previewRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/preview`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          template_code: "budget_alert",
          locale: "ja",
          variables: { room_name: "Core <Room>", threshold_pct: "90%" },
        }),
      }),
      w8Env(),
      ctx,
    );
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      rendered: { subject: string; html: string };
    };
    expect(previewJson.rendered.html).toContain("Core &lt;Room&gt;");

    const countAfterPreview = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM w8_system_email_outbox WHERE org_id = ?`,
    )
      .bind(org.id)
      .first<{ n: number }>();
    expect(countAfterPreview?.n).toBe(0);

    // Missing EMAIL binding and dry_run mode fail closed with 503 EMAIL_PROVIDER_UNCONFIGURED
    const rawRecipient = "Founder.Name+test@kumiro.example";
    const expectedHash = await sha256Hex(rawRecipient.toLowerCase());
    for (const badEnv of [w8Env(), w8Env({ SYSTEM_EMAIL_DELIVERY_MODE: "dry_run" })]) {
      const unconfiguredRes = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerToken}`,
          },
          body: JSON.stringify({
            to_email: rawRecipient,
            template_code: "welcome",
            locale: "vi",
          }),
        }),
        badEnv,
        ctx,
      );
      expect(unconfiguredRes.status).toBe(503);
      expect(((await unconfiguredRes.json()) as { error?: { code?: string } }).error?.code).toBe(
        "EMAIL_PROVIDER_UNCONFIGURED",
      );
    }

    // Default Cloudflare Email Sending dispatches via env.EMAIL binding and stores ONLY recipient_hash
    const cfCalls: unknown[] = [];
    const cfEnv = w8Env({
      EMAIL: {
        async send(builder: unknown) {
          cfCalls.push(builder);
          return { messageId: `msg_cf_${cfCalls.length}` };
        },
      },
    });
    const sendRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
          "x-idempotency-key": "idem_w8_cf_001",
        },
        body: JSON.stringify({
          to_email: rawRecipient,
          template_code: "welcome",
          locale: "vi",
          variables: { recipient_name: "Founder" },
        }),
      }),
      cfEnv,
      ctx,
    );
    expect(sendRes.status).toBe(201);
    const sendJson = (await sendRes.json()) as {
      deduplicated: boolean;
      email: {
        id: string;
        delivery_mode: string;
        provider_name: string;
        from_domain: string;
        recipient_hash: string;
        idempotency_key: string;
      };
    };
    expect(sendJson.deduplicated).toBe(false);
    expect(sendJson.email.delivery_mode).toBe("cloudflare_sent");
    expect(sendJson.email.provider_name).toBe("cloudflare");
    expect(sendJson.email.from_domain).toBe("mail.kumiro.dev");
    expect(sendJson.email.recipient_hash).toBe(expectedHash);
    expect(cfCalls.length).toBe(1);
    expect(fetchCalls.length).toBe(0);

    // Verify raw email does NOT appear anywhere in outbox DB row
    const dbRow = await env.DB.prepare(`SELECT * FROM w8_system_email_outbox WHERE id = ? LIMIT 1`)
      .bind(sendJson.email.id)
      .first<Record<string, unknown>>();
    expect(dbRow).toBeTruthy();
    expect(JSON.stringify(dbRow)).not.toContain(rawRecipient);
    expect(JSON.stringify(dbRow)).not.toContain(rawRecipient.toLowerCase());

    // Idempotency deduplication within same org
    const dupRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
          "x-idempotency-key": "idem_w8_cf_001",
        },
        body: JSON.stringify({
          to_email: rawRecipient,
          template_code: "welcome",
          locale: "vi",
        }),
      }),
      cfEnv,
      ctx,
    );
    expect(dupRes.status).toBe(200);
    const dupJson = (await dupRes.json()) as { deduplicated: boolean; email: { id: string } };
    expect(dupJson.deduplicated).toBe(true);
    expect(dupJson.email.id).toBe(sendJson.email.id);
    expect(cfCalls.length).toBe(1);

    // Idempotency keys are strictly scoped by (org_id, idempotency_key): another org may reuse the same key
    const crossOrgSend = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${otherOrg.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${otherOwnerToken}`,
          "x-idempotency-key": "idem_w8_cf_001",
        },
        body: JSON.stringify({
          to_email: "other@kumiro.example",
          template_code: "welcome",
          locale: "en",
        }),
      }),
      cfEnv,
      ctx,
    );
    expect(crossOrgSend.status).toBe(201);
    const crossOrgJson = (await crossOrgSend.json()) as {
      deduplicated: boolean;
      email: { id: string };
    };
    expect(crossOrgJson.deduplicated).toBe(false);
    expect(crossOrgJson.email.id).not.toBe(sendJson.email.id);
    expect(cfCalls.length).toBe(2);

    // Org admins are blocked from sending fake invoice / invoice_receipt emails (403 FORBIDDEN)
    for (const blockedTpl of ["invoice", "invoice_receipt"]) {
      const blockedRes = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerToken}`,
          },
          body: JSON.stringify({
            to_email: rawRecipient,
            template_code: blockedTpl,
            locale: "en",
          }),
        }),
        cfEnv,
        ctx,
      );
      expect(blockedRes.status, blockedTpl).toBe(403);
      expect(((await blockedRes.json()) as { error?: { code?: string } }).error?.code).toBe(
        "FORBIDDEN",
      );
    }

    // Outbox listing returns hashed recipient and never raw email
    const outboxRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/outbox`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      }),
      w8Env(),
      ctx,
    );
    expect(outboxRes.status).toBe(200);
    const outboxText = await outboxRes.text();
    expect(outboxText).toContain(expectedHash);
    expect(outboxText).not.toContain(rawRecipient.toLowerCase());

    // Webhook mode without URL or HMAC secret fails closed 503 EMAIL_PROVIDER_UNCONFIGURED
    const noUrlRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          to_email: rawRecipient,
          template_code: "welcome",
          locale: "en",
        }),
      }),
      w8Env({ SYSTEM_EMAIL_DELIVERY_MODE: "webhook" }),
      ctx,
    );
    expect(noUrlRes.status).toBe(503);
    expect(((await noUrlRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      "EMAIL_PROVIDER_UNCONFIGURED",
    );

    const noSecretRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          to_email: rawRecipient,
          template_code: "welcome",
          locale: "en",
        }),
      }),
      w8Env({
        SYSTEM_EMAIL_DELIVERY_MODE: "webhook",
        SYSTEM_EMAIL_WEBHOOK_URL: "https://mail-relay.kumiro.example/send",
      }),
      ctx,
    );
    expect(noSecretRes.status).toBe(503);
    expect(((await noSecretRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      "EMAIL_PROVIDER_UNCONFIGURED",
    );

    // Webhook mode rejects SSRF URLs (static private IP + DNS rebinding)
    for (const unsafeUrl of [
      "http://127.0.0.1:8080/mail",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/mail",
      "https://rebind.kumiro.example/mail",
    ]) {
      const ssrfRes = await app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerToken}`,
          },
          body: JSON.stringify({
            to_email: rawRecipient,
            template_code: "welcome",
            locale: "en",
          }),
        }),
        w8Env({
          SYSTEM_EMAIL_DELIVERY_MODE: "webhook",
          SYSTEM_EMAIL_WEBHOOK_URL: unsafeUrl,
          SYSTEM_EMAIL_WEBHOOK_SECRET: "placeholder-w8-webhook-hmac-secret",
        }),
        ctx,
      );
      expect(ssrfRes.status, unsafeUrl).toBe(400);
      expect(((await ssrfRes.json()) as { error?: { code?: string } }).error?.code).toBe(
        "UNSAFE_EMAIL_WEBHOOK_URL",
      );
    }
    expect(fetchCalls.length).toBe(0);

    // Webhook mode with safe HTTPS URL dispatches via mocked fetcher
    const okWebhookRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          to_email: rawRecipient,
          template_code: "member_invite",
          locale: "en",
          idempotency_key: "idem_w8_webhook_ok",
        }),
      }),
      w8Env({
        SYSTEM_EMAIL_DELIVERY_MODE: "webhook",
        SYSTEM_EMAIL_WEBHOOK_URL: "https://mail-relay.kumiro.example/send",
        SYSTEM_EMAIL_WEBHOOK_SECRET: "placeholder-w8-webhook-hmac-secret",
        SYSTEM_EMAIL_WEBHOOK_TOKEN: "placeholder_webhook_token_12345",
      }),
      ctx,
    );
    expect(okWebhookRes.status).toBe(201);
    const okWebhookJson = (await okWebhookRes.json()) as {
      email: { delivery_mode: string; provider_name: string };
    };
    expect(okWebhookJson.email.delivery_mode).toBe("webhook_dispatched");
    expect(okWebhookJson.email.provider_name).toBe("webhook_bridge");
    expect(fetchCalls.length).toBe(1);
    expect(fetchCalls[0]?.url).toBe("https://mail-relay.kumiro.example/send");

    // Webhook upstream 500 records failed outbox row and returns 502
    const failWebhookRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          to_email: rawRecipient,
          template_code: "budget_alert",
          locale: "en",
          idempotency_key: "idem_w8_webhook_fail",
        }),
      }),
      w8Env({
        SYSTEM_EMAIL_DELIVERY_MODE: "webhook",
        SYSTEM_EMAIL_WEBHOOK_URL: "https://fail-mail.kumiro.example/send",
        SYSTEM_EMAIL_WEBHOOK_SECRET: "placeholder-w8-webhook-hmac-secret",
      }),
      ctx,
    );
    expect(failWebhookRes.status).toBe(502);
    const failedRow = await env.DB.prepare(
      `SELECT delivery_mode, error_code FROM w8_system_email_outbox WHERE idempotency_key = 'idem_w8_webhook_fail'`,
    ).first<{ delivery_mode: string; error_code: string | null }>();
    expect(failedRow?.delivery_mode).toBe("failed");
    expect(failedRow?.error_code).toBe("WEBHOOK_HTTP_500");
  });

  it("mounts /admin/w8/status/incidents before registerPlatformAdmin and allows LANDING_ORIGIN CORS on public W8 reads", async () => {
    // Route order composition test: registerW8StatusEmailRoutes MUST run before registerPlatformAdmin.
    const composedApp = new Hono<AppEnv>();
    composedApp.use("*", async (c, next) => {
      c.set("requestId", `req_${crypto.randomUUID().replaceAll("-", "")}`);
      await next();
    });
    registerW8StatusEmailRoutes(composedApp as unknown as ApiApp);
    registerPlatformAdmin(composedApp as unknown as Hono<AppEnv>);

    const onEnv = w8Env({
      LANDING_ORIGIN: "https://kumiro.dev",
      WEB_ORIGIN: "https://app.kumiro.dev",
      ADMIN_ORIGIN: "https://admin.kumiro.dev",
    });

    const createRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/admin/w8/status/incidents", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({
          title: "Composed route incident test",
          severity: "minor",
          status: "investigating",
          affected_components: ["api-gateway"],
        }),
      }),
      onEnv,
      ctx,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { incident: { id: string } };

    const patchRes = await composedApp.fetch(
      new Request(`https://placeholder-api.test/admin/w8/status/incidents/${created.incident.id}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({ status: "resolved", message: "Recovered" }),
      }),
      onEnv,
      ctx,
    );
    expect(patchRes.status).toBe(200);

    // CORS guard: GET and OPTIONS /v1/status/public and /v1/changelog/public allow LANDING_ORIGIN without credentials
    const corsApp = new Hono<AppEnv>();
    corsApp.use("*", async (c) => {
      const dec = originDecision(c);
      if (c.req.method === "OPTIONS" || dec === "reject") {
        const res = applyCors(c, dec);
        if (res) return res;
      }
      if (dec === "match") applyCors(c, dec);
      return c.json({ ok: true });
    });

    for (const path of ["/v1/status/public", "/v1/changelog/public"]) {
      const preflight = await corsApp.fetch(
        new Request(`https://placeholder-api.test${path}`, {
          method: "OPTIONS",
          headers: { origin: "https://kumiro.dev" },
        }),
        onEnv,
        ctx,
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("https://kumiro.dev");
      expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();

      const getRes = await corsApp.fetch(
        new Request(`https://placeholder-api.test${path}`, {
          method: "GET",
          headers: { origin: "https://kumiro.dev" },
        }),
        onEnv,
        ctx,
      );
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("access-control-allow-origin")).toBe("https://kumiro.dev");
      expect(getRes.headers.get("access-control-allow-credentials")).toBeNull();

      const badOriginRes = await corsApp.fetch(
        new Request(`https://placeholder-api.test${path}`, {
          method: "GET",
          headers: { origin: "https://evil.example" },
        }),
        onEnv,
        ctx,
      );
      expect(badOriginRes.status).toBe(403);

      const postDisallowed = await corsApp.fetch(
        new Request(`https://placeholder-api.test${path}`, {
          method: "POST",
          headers: { origin: "https://kumiro.dev" },
        }),
        onEnv,
        ctx,
      );
      expect(postDisallowed.status).toBe(403);
    }
  });

  it("enforces atomic webhook idempotency, payload conflict 409, org_name protection, and safe action_url hosts", async () => {
    const { org } = await createStudio("Real Verified Studio");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);

    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetcher: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        const parsed = new URL(url);
        if (parsed.searchParams.get("type") === "A") {
          return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
        }
        return Response.json({ Answer: [] });
      }
      fetchCalls.push({ url, init });
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({ queued: true }), { status: 202 });
    };
    const app = createW8TestApp(mockFetcher);
    const sendEnv = w8Env({
      SYSTEM_EMAIL_DELIVERY_MODE: "webhook",
      SYSTEM_EMAIL_WEBHOOK_URL: "https://mail-relay.kumiro.example/send",
      SYSTEM_EMAIL_WEBHOOK_SECRET: "placeholder-w8-webhook-hmac-secret-race",
    });

    // Preview must ignore spoofed org_name and untrusted external action_url
    const previewRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/preview`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          template_code: "welcome",
          locale: "en",
          variables: {
            org_name: "Spoofed Phishing Org",
            action_url: "https://kumiro.dev@evil.example/phish",
          },
        }),
      }),
      sendEnv,
      ctx,
    );
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      rendered: { subject: string; text: string; html: string };
    };
    expect(previewJson.rendered.subject).toContain("Real Verified Studio");
    expect(previewJson.rendered.subject).not.toContain("Spoofed Phishing Org");
    expect(previewJson.rendered.text).toContain("https://kumiro.dev");
    expect(previewJson.rendered.text).not.toContain("evil.example");
    expect(previewJson.rendered.html).not.toContain("evil.example");

    // Concurrent webhook sends with same idempotency_key must invoke fetcher exactly once
    const bodyStr = JSON.stringify({
      to_email: "placeholder-race@kumiro.example",
      template_code: "welcome",
      locale: "en",
      idempotency_key: "idem_w8_concurrent_race",
      variables: {
        org_name: "Spoofed Org",
        action_url: "https://evil.example/steal",
      },
    });
    const [r1, r2] = await Promise.all([
      app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerToken}`,
          },
          body: bodyStr,
        }),
        sendEnv,
        ctx,
      ),
      app.fetch(
        new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ownerToken}`,
          },
          body: bodyStr,
        }),
        sendEnv,
        ctx,
      ),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 201]);
    expect(fetchCalls.length).toBe(1);
    expect(fetchCalls[0]?.init?.redirect).toBe("manual");
    const sentPayload = JSON.parse(String(fetchCalls[0]?.init?.body ?? "{}")) as {
      subject: string;
      text: string;
    };
    expect(sentPayload.subject).toContain("Real Verified Studio");
    expect(sentPayload.subject).not.toContain("Spoofed Org");
    expect(sentPayload.text).not.toContain("evil.example");

    // Reusing the same idempotency_key with a different payload must return 409 IDEMPOTENCY_CONFLICT
    const conflictRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          to_email: "placeholder-race@kumiro.example",
          template_code: "budget_alert",
          locale: "en",
          idempotency_key: "idem_w8_concurrent_race",
        }),
      }),
      sendEnv,
      ctx,
    );
    expect(conflictRes.status).toBe(409);
    expect(((await conflictRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      "IDEMPOTENCY_CONFLICT",
    );
    expect(fetchCalls.length).toBe(1);
  });

  it("folds active incident severities and !dbOk onto components[] and supports PATCH /admin/w8/status/components/:slug", async () => {
    const composedApp = new Hono<AppEnv>();
    composedApp.use("*", async (c, next) => {
      c.set("requestId", `req_${crypto.randomUUID().replaceAll("-", "")}`);
      await next();
    });
    registerW8StatusEmailRoutes(composedApp as unknown as ApiApp);
    registerPlatformAdmin(composedApp as unknown as Hono<AppEnv>);

    const offEnv = w8Env({ W8_PUBLIC_STATUS_ENABLED: "0" });
    const onEnv = w8Env({ W8_PUBLIC_STATUS_ENABLED: "1" });

    // 1. Admin auth MUST run before feature flag on PATCH /admin/w8/status/components/:slug
    for (const [label, jwt] of [
      ["no jwt", undefined],
      ["console aud jwt", consoleJwtToken],
      ["non-admin email jwt", nonAdminJwtToken],
    ] as const) {
      const deniedRes = await composedApp.fetch(
        new Request("https://placeholder-api.test/admin/w8/status/components/api-gateway", {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}),
          },
          body: JSON.stringify({ status: "maintenance" }),
        }),
        offEnv,
        ctx,
      );
      expect(deniedRes.status, `PATCH component (${label})`).toBe(403);
      expect((await deniedRes.json()) as { error?: string }).toEqual({ error: "Access denied" });
    }

    // If verifyPlatformAdmin throws (broken DB during admin lookup), returns 503 Operations unavailable
    const throwingDbEnv = {
      ...offEnv,
      DB: {
        prepare() {
          throw new Error("D1 unavailable");
        },
      },
    } as unknown as Env;
    const unavailableRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/admin/w8/status/components/api-gateway", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({ status: "maintenance" }),
      }),
      throwingDbEnv,
      ctx,
    );
    expect(unavailableRes.status).toBe(503);
    expect((await unavailableRes.json()) as { error?: string }).toEqual({
      error: "Operations unavailable",
    });

    // Valid platform admin with flag OFF gets 404 FEATURE_DISABLED
    const flagOffRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/admin/w8/status/components/api-gateway", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({ status: "maintenance" }),
      }),
      offEnv,
      ctx,
    );
    expect(flagOffRes.status).toBe(404);
    expect(((await flagOffRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      "FEATURE_DISABLED",
    );

    // 2. Validation & 404 handling on PATCH /admin/w8/status/components/:slug
    const badSlugRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/admin/w8/status/components/INVALID_SLUG!", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({ status: "degraded" }),
      }),
      onEnv,
      ctx,
    );
    expect(badSlugRes.status).toBe(400);

    const badStatusRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/admin/w8/status/components/api-gateway", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({ status: "invalid_state" }),
      }),
      onEnv,
      ctx,
    );
    expect(badStatusRes.status).toBe(400);

    const unknownSlugRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/admin/w8/status/components/nonexistent-service", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({ status: "degraded" }),
      }),
      onEnv,
      ctx,
    );
    expect(unknownSlugRes.status).toBe(404);

    // Seeds default components and updates target component with sanitized display_name
    const patchCompRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/admin/w8/status/components/agent-runtime", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({
          status: "maintenance",
          display_name: "Agent Runtime (ops@kumiro.example)",
        }),
      }),
      onEnv,
      ctx,
    );
    expect(patchCompRes.status).toBe(200);
    const patchCompJson = (await patchCompRes.json()) as {
      ok: boolean;
      component: { slug: string; status: string; display_name: string; name_en: string };
    };
    expect(patchCompJson.ok).toBe(true);
    expect(patchCompJson.component.slug).toBe("agent-runtime");
    expect(patchCompJson.component.status).toBe("maintenance");
    expect(patchCompJson.component.display_name).not.toContain("ops@kumiro.example");
    expect(patchCompJson.component.name_en).toBe(patchCompJson.component.display_name);

    // 3. Active incidents fold onto matching components[] via mapIncidentSeverityToState + worseStatus
    const minorIncRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/admin/w8/status/incidents", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({
          title: "Minor runtime and webhook degradation",
          severity: "minor",
          status: "investigating",
          affected_components: ["agent-runtime", "webhooks-connectors"],
        }),
      }),
      onEnv,
      ctx,
    );
    expect(minorIncRes.status).toBe(201);
    const minorInc = (await minorIncRes.json()) as { incident: { id: string } };

    const critIncRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/admin/w8/status/incidents", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-jwt-assertion": adminJwtToken,
        },
        body: JSON.stringify({
          title: "Critical webhook delivery outage",
          severity: "critical",
          status: "identified",
          affected_components: ["webhooks-connectors"],
        }),
      }),
      onEnv,
      ctx,
    );
    expect(critIncRes.status).toBe(201);
    const critInc = (await critIncRes.json()) as { incident: { id: string } };

    const foldedRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/v1/status/public"),
      onEnv,
      ctx,
    );
    expect(foldedRes.status).toBe(200);
    const foldedBody = (await foldedRes.json()) as {
      overall_status: string;
      components: Array<{ slug: string; status: string }>;
    };
    const bySlug = new Map(foldedBody.components.map((c) => [c.slug, c.status]));
    // maintenance < degraded, so agent-runtime folds to degraded
    expect(bySlug.get("agent-runtime")).toBe("degraded");
    // minor (degraded) + critical (major_outage) folds to major_outage
    expect(bySlug.get("webhooks-connectors")).toBe("major_outage");
    expect(bySlug.get("api-gateway")).toBe("operational");
    expect(foldedBody.overall_status).toBe("major_outage");

    // Resolving active incidents restores underlying component states
    for (const incId of [minorInc.incident.id, critInc.incident.id]) {
      const resolveRes = await composedApp.fetch(
        new Request(`https://placeholder-api.test/admin/w8/status/incidents/${incId}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            "cf-access-jwt-assertion": adminJwtToken,
          },
          body: JSON.stringify({ status: "resolved" }),
        }),
        onEnv,
        ctx,
      );
      expect(resolveRes.status).toBe(200);
    }

    const restoredRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/v1/status/public"),
      onEnv,
      ctx,
    );
    expect(restoredRes.status).toBe(200);
    const restoredBody = (await restoredRes.json()) as {
      overall_status: string;
      components: Array<{ slug: string; status: string }>;
    };
    const restoredBySlug = new Map(restoredBody.components.map((c) => [c.slug, c.status]));
    expect(restoredBySlug.get("agent-runtime")).toBe("maintenance");
    expect(restoredBySlug.get("webhooks-connectors")).toBe("operational");
    expect(restoredBody.overall_status).toBe("maintenance");

    // 4. When !dbOk, folds major_outage onto database-storage component and overall_status
    const brokenStatusEnv = {
      ...onEnv,
      DB: {
        prepare(sql: string) {
          if (sql.includes("SELECT 1 AS ok")) {
            return {
              first: async () => ({ ok: 0 }),
            };
          }
          return env.DB.prepare(sql);
        },
      },
    } as unknown as Env;

    const dbDownRes = await composedApp.fetch(
      new Request("https://placeholder-api.test/v1/status/public"),
      brokenStatusEnv,
      ctx,
    );
    expect(dbDownRes.status).toBe(200);
    const dbDownBody = (await dbDownRes.json()) as {
      overall_status: string;
      telemetry: { db_ok: boolean };
      components: Array<{ slug: string; status: string }>;
    };
    expect(dbDownBody.telemetry.db_ok).toBe(false);
    expect(dbDownBody.overall_status).toBe("major_outage");
    const dbStorageComp = dbDownBody.components.find((c) => c.slug === "database-storage");
    expect(dbStorageComp?.status).toBe("major_outage");
  });

  it("retries failed email outbox rows idempotently on healthy webhook without cross-org metadata leaks", async () => {
    let shouldFailUpstream = true;
    const webhookDispatches: string[] = [];
    const mockFetcher: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://cloudflare-dns.com/dns-query")) {
        const parsed = new URL(url);
        if (parsed.searchParams.get("type") === "A") {
          return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
        }
        return Response.json({ Answer: [] });
      }
      webhookDispatches.push(typeof init?.body === "string" ? init.body : "");
      if (shouldFailUpstream) {
        return new Response("upstream failure", { status: 503 });
      }
      return Response.json({ accepted: true }, { status: 202 });
    };

    const app = createW8TestApp(mockFetcher);
    const { org } = await createStudio("W8 Retry Org");
    const { org: otherOrg } = await createStudio("W8 Retry Other Org");
    const ownerToken = await issueHumanToken(org.id, org.createdByUserId);
    const otherOwnerToken = await issueHumanToken(otherOrg.id, otherOrg.createdByUserId);

    const webhookEnv = w8Env({
      SYSTEM_EMAIL_DELIVERY_MODE: "webhook",
      SYSTEM_EMAIL_WEBHOOK_URL: "https://mail-relay.kumiro.example/send",
      SYSTEM_EMAIL_WEBHOOK_SECRET: "placeholder-w8-webhook-hmac-secret-retry",
      SYSTEM_EMAIL_WEBHOOK_TOKEN: "placeholder_webhook_token_retry",
    });

    const retryIdempotencyValue = "placeholder_idem_w8_webhook_fail";

    // 1. Initial attempt fails with 502 and records delivery_mode = 'failed'
    const firstAttempt = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          to_email: "placeholder-retry@kumiro.example",
          template_code: "budget_alert",
          locale: "en",
          idempotency_key: retryIdempotencyValue,
        }),
      }),
      webhookEnv,
      ctx,
    );
    expect(firstAttempt.status).toBe(502);
    expect(webhookDispatches.length).toBe(1);

    const failedBeforeRetry = await env.DB.prepare(
      `SELECT id, delivery_mode, error_code FROM w8_system_email_outbox WHERE org_id = ? AND idempotency_key = ?`,
    )
      .bind(org.id, retryIdempotencyValue)
      .first<{ id: string; delivery_mode: string; error_code: string | null }>();
    expect(failedBeforeRetry?.delivery_mode).toBe("failed");
    expect(failedBeforeRetry?.error_code).toBe("WEBHOOK_HTTP_503");

    // 2. Another org may independently reuse the same idempotency_key without colliding or seeing org's failed row
    shouldFailUpstream = false;
    const crossOrgAttempt = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${otherOrg.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${otherOwnerToken}`,
        },
        body: JSON.stringify({
          to_email: "placeholder-retry@kumiro.example",
          template_code: "budget_alert",
          locale: "en",
          idempotency_key: retryIdempotencyValue,
        }),
      }),
      webhookEnv,
      ctx,
    );
    expect(crossOrgAttempt.status).toBe(201);
    const crossOrgText = await crossOrgAttempt.text();
    expect(crossOrgText).not.toContain(org.id);
    expect(crossOrgText).not.toContain(failedBeforeRetry?.id ?? "");
    expect(webhookDispatches.length).toBe(2);

    // 3. Mismatched payload on same org also returns 409 without re-dispatching
    const mismatchAttempt = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          to_email: "placeholder-retry@kumiro.example",
          template_code: "welcome",
          locale: "en",
          idempotency_key: retryIdempotencyValue,
        }),
      }),
      webhookEnv,
      ctx,
    );
    expect(mismatchAttempt.status).toBe(409);
    expect(webhookDispatches.length).toBe(2);

    // 4. Same org + matching payload retries the 'failed' row and transitions to 'webhook_dispatched'
    const retryRes = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          to_email: "placeholder-retry@kumiro.example",
          template_code: "budget_alert",
          locale: "en",
          idempotency_key: retryIdempotencyValue,
        }),
      }),
      webhookEnv,
      ctx,
    );
    expect(retryRes.status).toBe(200);
    const retryJson = (await retryRes.json()) as {
      deduplicated: boolean;
      email: {
        id: string;
        delivery_mode: string;
        provider_name: string;
        error_code: string | null;
      };
    };
    expect(retryJson.deduplicated).toBe(false);
    expect(retryJson.email.id).toBe(failedBeforeRetry?.id);
    expect(retryJson.email.delivery_mode).toBe("webhook_dispatched");
    expect(retryJson.email.provider_name).toBe("webhook_bridge");
    expect(retryJson.email.error_code).toBeNull();
    expect(webhookDispatches.length).toBe(3);

    const rowAfterRetry = await env.DB.prepare(
      `SELECT delivery_mode, error_code FROM w8_system_email_outbox WHERE org_id = ? AND idempotency_key = ?`,
    )
      .bind(org.id, retryIdempotencyValue)
      .first<{ delivery_mode: string; error_code: string | null }>();
    expect(rowAfterRetry?.delivery_mode).toBe("webhook_dispatched");
    expect(rowAfterRetry?.error_code).toBeNull();

    // 5. Subsequent replay after recovery is deduplicated without calling webhook again
    const postRecoveryReplay = await app.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/emails/v2/send`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({
          to_email: "placeholder-retry@kumiro.example",
          template_code: "budget_alert",
          locale: "en",
          idempotency_key: retryIdempotencyValue,
        }),
      }),
      webhookEnv,
      ctx,
    );
    expect(postRecoveryReplay.status).toBe(200);
    const replayJson = (await postRecoveryReplay.json()) as {
      deduplicated: boolean;
      email: { id: string; delivery_mode: string };
    };
    expect(replayJson.deduplicated).toBe(true);
    expect(replayJson.email.id).toBe(failedBeforeRetry?.id);
    expect(replayJson.email.delivery_mode).toBe("webhook_dispatched");
    expect(webhookDispatches.length).toBe(3);
  });

  it("derives BASELINE_CHANGELOG_ENTRIES 1:1 from docs/changelog/entries.json", () => {
    expect(BASELINE_CHANGELOG_ENTRIES.length).toBe(changelogEntriesJson.entries.length);
    for (const [idx, expected] of changelogEntriesJson.entries.entries()) {
      expect(BASELINE_CHANGELOG_ENTRIES[idx]).toEqual({
        id: expected.id,
        slug: expected.slug,
        version_tag: expected.version_tag,
        category: expected.category,
        title_en: expected.title_en,
        title_vi: expected.title_vi,
        title_ja: expected.title_ja,
        summary_en: expected.summary_en,
        summary_vi: expected.summary_vi,
        summary_ja: expected.summary_ja,
        pr_number: expected.pr_number,
        published_at: expected.published_at,
      });
    }
  });
});
