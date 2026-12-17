import type { RoomEnvelope } from "@ai-company/room";
import { sha256Hex } from "@ai-company/domain";
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setTestOtpDeliveryHook } from "../src/email-otp-route";
import {
  COOKIE_SESSION_MAX_AGE_MS,
  COOKIE_SESSION_NAME,
  CSRF_COOKIE_NAME,
  resolveHumanCookieSession,
} from "../src/http-principal";
import worker from "../src/index";
import { resolvePublicOAuthOrigin } from "../src/mcp-oauth-route";
import { redirectUriFor } from "../src/oauth-route";
import { base32Decode, generateTotpCode } from "../src/w1-security";
import prodWranglerRaw from "../wrangler.kumiro.jsonc?raw";
import stagingWranglerRaw from "../wrangler.kumiro.staging.jsonc?raw";
import { createStudio, organizationStub } from "./helpers";

// Synthetic fixtures only; zero secret-shaped literals.
const WEB = "https://console.kumiro.dev";
const LANDING = "https://kumiro.dev";
const API_BASE = "https://api.kumiro.dev";
const EXPECTED_MAX_AGE = Math.floor(COOKIE_SESSION_MAX_AGE_MS / 1000);

let ipSeq = 10;
function nextIp(): string {
  const third = Math.floor(ipSeq / 240) % 200;
  const fourth = (ipSeq++ % 240) + 1;
  return `198.51.${100 + (third % 1)}.${fourth}`;
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function readSetCookie(headers: Headers, name: string): string | null {
  const list = headers.getSetCookie?.() ?? [];
  const hit = list.find((item) => item.startsWith(`${name}=`) && !item.includes("Max-Age=0"));
  if (!hit) return null;
  const raw = hit.slice(name.length + 1).split(";")[0] ?? "";
  return decodeURIComponent(raw);
}

function hasClearedCookie(headers: Headers, name: string): boolean {
  const list = headers.getSetCookie?.() ?? [];
  return list.some((item) => item.startsWith(`${name}=`) && item.includes("Max-Age=0"));
}

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    DB: env.DB,
    ORGANIZATION: env.ORGANIZATION,
    ROOM: env.ROOM,
    ENV: "test",
    WEB_ORIGIN: WEB,
    LANDING_ORIGIN: LANDING,
    API_ORIGIN: API_BASE,
    PRICING_PUBLIC: "1",
    OAUTH_ENABLED: "1",
    OAUTH_REDIRECT_BASE: `${WEB}/api`,
    OAUTH_STATE_HMAC_KEY: "placeholder-gate-e-hmac-key-0123456789ab",
    GOOGLE_OAUTH_CLIENT_ID: "local-fixture.apps.example.test",
    GOOGLE_OAUTH_CLIENT_SECRET: "placeholder-google-fixture-value",
    GITHUB_OAUTH_CLIENT_ID: "Iv1.localgateefixture",
    GITHUB_OAUTH_CLIENT_SECRET: "placeholder-github-fixture-value",
    EMAIL_OTP_ENABLED: "1",
    EMAIL_OTP_HMAC_SECRET: "placeholder-gate-e-otp-key-0123456789abc",
    EMAIL_OTP_WEBHOOK_URL: "",
    TOTP_ENCRYPTION_KEY: "placeholder-gate-e-totp-key-0123456789ab",
    W1_SECURITY_HARDENING_ENABLED: "1",
    V7_GATEWAY_ENABLED: "1",
    BILLING_ENABLED: "0",
    W7_ENTITLEMENTS_V2_ENABLED: "0",
    W8_SYSTEM_EMAILS_ENABLED: "1",
    ...overrides,
  } as unknown as Env;
}

async function callApi(
  path: string,
  init: RequestInit = {},
  testEnv: Env = makeEnv(),
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("cf-connecting-ip")) {
    headers.set("cf-connecting-ip", nextIp());
  }
  const url = path.startsWith("http") ? path : `${API_BASE}${path}`;
  return worker.fetch(new Request(url, { ...init, headers }), testEnv, createExecutionContext());
}

function parseJsonc(raw: string): Record<string, unknown> {
  const stripped = raw.replace(/^\s*\/\/.*$/gm, "").replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(stripped) as Record<string, unknown>;
}

async function seedCookieSession(opts: {
  orgId: string;
  userId: string;
  familyId?: string;
  pending?: boolean;
  createdAt?: string;
  revokedAt?: string | null;
}): Promise<{ rawSession: string; rawCsrf: string; sessionHash: string; cookieHeader: string }> {
  const prefix = opts.pending ? "cses_pending_" : "cses_";
  const rawSession = `${prefix}${randomHex(24)}`;
  const rawCsrf = `csrf_${randomHex(24)}`;
  const sessionHash = await sha256Hex(rawSession);
  await env.DB.prepare(
    `INSERT INTO human_cookie_sessions (
       session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at, family_id
     ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`,
  )
    .bind(
      sessionHash,
      opts.orgId,
      opts.userId,
      await sha256Hex(rawCsrf),
      opts.createdAt ?? new Date().toISOString(),
      opts.revokedAt ?? null,
      opts.familyId ?? crypto.randomUUID(),
    )
    .run();
  return {
    rawSession,
    rawCsrf,
    sessionHash,
    cookieHeader: `${COOKIE_SESSION_NAME}=${rawSession}; ${CSRF_COOKIE_NAME}=${rawCsrf}`,
  };
}

async function openSocketWithCookie(
  testEnv: Env,
  orgId: string,
  roomId: string,
  cookieHeader: string,
  csrf: string,
): Promise<{ ws: WebSocket; msgs: RoomEnvelope[] }> {
  const ticketRes = await callApi(
    `/orgs/${orgId}/rooms/${roomId}/socket-ticket`,
    {
      method: "POST",
      headers: { origin: WEB, cookie: cookieHeader, "x-csrf-token": csrf },
    },
    testEnv,
  );
  expect(ticketRes.status).toBe(200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const upgrade = await exports.default.fetch(
    `https://company.local/orgs/${orgId}/rooms/${roomId}/socket`,
    { headers: { Upgrade: "websocket" } },
  );
  expect(upgrade.status).toBe(101);
  const ws = upgrade.webSocket!;
  ws.accept();
  const msgs: RoomEnvelope[] = [];
  ws.addEventListener("message", (ev) => {
    msgs.push(JSON.parse(String(ev.data)) as RoomEnvelope);
  });
  ws.send(
    JSON.stringify({
      v: 1,
      type: "session.hello",
      last_seen_seq: 0,
      data: { actor_type: "human", token: ticket },
    }),
  );
  await vi.waitFor(() => {
    expect(msgs.some((m) => m.type === "session.ready")).toBe(true);
  });
  return { ws, msgs };
}

function mockProvider(
  provider: "google" | "github",
  subject: string,
  email: string,
  name: string,
  onTokenExchange?: (redirectUri: string) => void,
) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (provider === "google") {
      if (url === "https://oauth2.googleapis.com/token") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        onTokenExchange?.(params.get("redirect_uri") ?? "");
        return Response.json({ access_token: "placeholder-google-access" });
      }
      if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
        return Response.json({ sub: subject, email, email_verified: true, name });
      }
    } else {
      if (url === "https://github.com/login/oauth/access_token") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        onTokenExchange?.(params.get("redirect_uri") ?? "");
        return Response.json({ access_token: "placeholder-github-access" });
      }
      if (url === "https://api.github.com/user") {
        return Response.json({ id: subject, login: "gatee-user", name });
      }
      if (url === "https://api.github.com/user/emails") {
        return Response.json([{ email, verified: true, primary: true }]);
      }
    }
    throw new Error(`Unexpected outbound fetch: ${url}`);
  });
}

async function runOAuthFlow(
  testEnv: Env,
  provider: "google" | "github",
  subject: string,
  email: string,
  extraHeaders: Record<string, string> = {},
): Promise<{
  startRedirectUri: string;
  exchangeRedirectUri: string;
  pending: string;
  backHeaders: Headers;
}> {
  const started = await callApi(
    `/oauth/${provider}/start?return_to=${encodeURIComponent(`${WEB}/app/auth/callback`)}`,
    { headers: extraHeaders },
    testEnv,
  );
  expect(started.status).toBe(302);
  const authUrl = new URL(started.headers.get("location")!);
  const startRedirectUri = authUrl.searchParams.get("redirect_uri") ?? "";
  const state = authUrl.searchParams.get("state") ?? "";
  const tx = readSetCookie(started.headers, "oauth_tx")!;
  expect(tx).toBeTruthy();

  let exchangeRedirectUri = "";
  mockProvider(provider, subject, email, "Gate E User", (uri) => {
    exchangeRedirectUri = uri;
  });
  const back = await callApi(
    `/oauth/${provider}/callback?code=local-code&state=${encodeURIComponent(state)}`,
    { headers: { ...extraHeaders, cookie: `oauth_tx=${encodeURIComponent(tx)}` } },
    testEnv,
  );
  vi.restoreAllMocks();
  expect(back.status).toBe(302);
  const pending = readSetCookie(back.headers, `oauth_pending_${provider}`)!;
  expect(pending).toBeTruthy();
  return { startRedirectUri, exchangeRedirectUri, pending, backHeaders: back.headers };
}

async function requestOtp(
  testEnv: Env,
  email: string,
): Promise<{ challengeId: string; code: string }> {
  let code = "";
  setTestOtpDeliveryHook((payload) => {
    code = payload.code;
  });
  const res = await callApi(
    "/auth/email-otp/request",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, purpose: "login" }),
    },
    testEnv,
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { challenge_id: string };
  return { challengeId: body.challenge_id, code };
}

afterEach(() => {
  setTestOtpDeliveryHook(null);
  vi.restoreAllMocks();
});

describe("M1 Gate E Auth / BFF / Session / Invite / CORS fixes", () => {
  it("BE-C1/FE-C1: configures BFF OAUTH_REDIRECT_BASE in wrangler.kumiro*.jsonc and derives BFF callback consistently", async () => {
    const prod = parseJsonc(prodWranglerRaw) as {
      keep_vars?: boolean;
      vars?: Record<string, string>;
    };
    const staging = parseJsonc(stagingWranglerRaw) as {
      keep_vars?: boolean;
      vars?: Record<string, string>;
    };
    expect(prod.keep_vars).toBe(true);
    expect(prod.vars?.OAUTH_REDIRECT_BASE).toBe("https://console.kumiro.dev/api");
    expect(staging.keep_vars).toBe(true);
    expect(staging.vars?.OAUTH_REDIRECT_BASE).toBe("https://console-staging.kumiro.dev/api");

    const legacyEnv = makeEnv({ OAUTH_REDIRECT_BASE: "https://api.kumiro.dev" });
    expect(
      redirectUriFor(legacyEnv, "google", { bff: true, forwardedHost: "console.kumiro.dev" }),
    ).toBe("https://console.kumiro.dev/api/oauth/google/callback");
    expect(
      redirectUriFor(legacyEnv, "github", {
        bff: true,
        forwardedHost: "console-staging.kumiro.dev",
      }),
    ).toBe("https://console-staging.kumiro.dev/api/oauth/github/callback");
    expect(redirectUriFor(legacyEnv, "google", { bff: true })).toBeNull();
    expect(
      redirectUriFor(legacyEnv, "google", { bff: true, forwardedHost: "evil.example.test" }),
    ).toBeNull();
    expect(
      redirectUriFor(makeEnv(), "google", { bff: true, forwardedHost: "evil.example.test" }),
    ).toBe("https://console.kumiro.dev/api/oauth/google/callback");
    // LOW-1: configured BFF OAUTH_REDIRECT_BASE wins over spoofed sibling staging x-forwarded-host
    expect(
      redirectUriFor(makeEnv(), "google", {
        bff: true,
        forwardedHost: "console-staging.kumiro.dev",
      }),
    ).toBe("https://console.kumiro.dev/api/oauth/google/callback");

    // REG-1: MCP OAuth discovery uses API_ORIGIN (never strips /api off BFF OAUTH_REDIRECT_BASE)
    const prodEnv = makeEnv({ ...prod.vars, V7_GATEWAY_ENABLED: "1" });
    const stagingEnv = makeEnv(staging.vars);
    expect(resolvePublicOAuthOrigin(prodEnv, "https://api.kumiro.dev/mcp")).toBe(
      "https://api.kumiro.dev",
    );
    expect(resolvePublicOAuthOrigin(stagingEnv, "https://api-staging.kumiro.dev/mcp")).toBe(
      "https://api-staging.kumiro.dev",
    );
    expect(
      resolvePublicOAuthOrigin(
        makeEnv({ API_ORIGIN: undefined, OAUTH_REDIRECT_BASE: "https://console.kumiro.dev/api" }),
        "https://api.kumiro.dev/mcp",
      ),
    ).toBe("https://api.kumiro.dev");
    const prmRes = await callApi("/.well-known/oauth-protected-resource/mcp", {}, prodEnv);
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
    expect(prm.resource).toBe("https://api.kumiro.dev/mcp");
    expect(prm.authorization_servers).toEqual(["https://api.kumiro.dev"]);
    const asmRes = await callApi("/.well-known/oauth-authorization-server", {}, prodEnv);
    expect(asmRes.status).toBe(200);
    const asm = (await asmRes.json()) as { issuer: string; token_endpoint: string };
    expect(asm.issuer).toBe("https://api.kumiro.dev");
    expect(asm.token_endpoint).toBe("https://api.kumiro.dev/oauth/mcp/token");

    const misconfiguredStart = await callApi(
      "/oauth/google/start",
      { headers: { "x-kumiro-bff": "1" } },
      legacyEnv,
    );
    expect(misconfiguredStart.status).toBe(503);

    const flow = await runOAuthFlow(
      legacyEnv,
      "google",
      `goog-c1-${randomHex(6)}`,
      `c1-${randomHex(4)}@example.invalid`,
      { "x-kumiro-bff": "1", "x-forwarded-host": "console.kumiro.dev" },
    );
    expect(flow.startRedirectUri).toBe("https://console.kumiro.dev/api/oauth/google/callback");
    expect(flow.exchangeRedirectUri).toBe("https://console.kumiro.dev/api/oauth/google/callback");
  });

  it("BE-C3/FE-H5: immediately closes cookie-mode RoomDO WebSockets on logout and bearer family revoke", async () => {
    const testEnv = makeEnv();
    const { store, org } = await createStudio("GateE WS Logout");
    const room = await store.createRoom(org.id, { name: "General", departmentId: null });

    // 1. POST /auth/logout closes cookie WS immediately
    const c1 = await seedCookieSession({ orgId: org.id, userId: org.createdByUserId });
    const sock1 = await openSocketWithCookie(testEnv, org.id, room.id, c1.cookieHeader, c1.rawCsrf);
    const out1 = await callApi(
      "/auth/logout",
      {
        method: "POST",
        headers: { origin: WEB, cookie: c1.cookieHeader, "x-csrf-token": c1.rawCsrf },
      },
      testEnv,
    );
    expect(out1.status).toBe(200);
    await vi.waitFor(() => {
      expect(sock1.msgs.some((m) => m.type === "session.revoked")).toBe(true);
    });
    sock1.ws.close();

    // 2. POST /orgs/:orgId/human-sessions/cookie/logout closes cookie WS immediately
    const c2 = await seedCookieSession({ orgId: org.id, userId: org.createdByUserId });
    const sock2 = await openSocketWithCookie(testEnv, org.id, room.id, c2.cookieHeader, c2.rawCsrf);
    const out2 = await callApi(
      `/orgs/${org.id}/human-sessions/cookie/logout`,
      {
        method: "POST",
        headers: { origin: WEB, cookie: c2.cookieHeader, "x-csrf-token": c2.rawCsrf },
      },
      testEnv,
    );
    expect(out2.status).toBe(200);
    await vi.waitFor(() => {
      expect(sock2.msgs.some((m) => m.type === "session.revoked")).toBe(true);
    });
    sock2.ws.close();

    // 3. DELETE /orgs/:orgId/human-sessions/current (bearer) revokes sibling cookie & closes its WS (BE-M7)
    const familyId = crypto.randomUUID();
    const bearer = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    await env.DB.prepare(`UPDATE human_sessions SET family_id = ? WHERE id = ?`)
      .bind(familyId, bearer.sessionId!)
      .run();
    const c3 = await seedCookieSession({
      orgId: org.id,
      userId: org.createdByUserId,
      familyId,
    });
    const sock3 = await openSocketWithCookie(testEnv, org.id, room.id, c3.cookieHeader, c3.rawCsrf);
    const delRes = await callApi(
      `/orgs/${org.id}/human-sessions/current`,
      {
        method: "DELETE",
        headers: { authorization: `Bearer ${bearer.token!}` },
      },
      testEnv,
    );
    expect(delRes.status).toBe(200);
    await vi.waitFor(() => {
      expect(sock3.msgs.some((m) => m.type === "session.revoked")).toBe(true);
    });
    const c3Row = await env.DB.prepare(
      `SELECT revoked_at FROM human_cookie_sessions WHERE session_id = ?`,
    )
      .bind(c3.sessionHash)
      .first<{ revoked_at: string | null }>();
    expect(c3Row?.revoked_at).toBeTruthy();
    sock3.ws.close();
  });

  it("BE-H8/BE-H9/BE-M6: gates invite/welcome emails on flag, enforces per-recipient & per-org invite limits, and bounds bodies to 16 KiB", async () => {
    const queued: unknown[] = [];
    const flagOffEnv = makeEnv({
      W8_SYSTEM_EMAILS_ENABLED: "0",
      DOMAIN_EVENTS: {
        send: async (msg: unknown) => {
          queued.push(msg);
        },
      },
    });
    const { org } = await createStudio("GateE Invite Limits");
    const owner = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const authHeaders = {
      authorization: `Bearer ${owner.token!}`,
      "content-type": "application/json",
    };

    // Flag off -> email_queued: false, nothing enqueued
    const firstInv = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ email: `flagoff-${randomHex(4)}@example.invalid`, role: "member" }),
      },
      flagOffEnv,
    );
    expect(firstInv.status).toBe(201);
    expect(((await firstInv.json()) as { email_queued: boolean }).email_queued).toBe(false);
    expect(queued).toHaveLength(0);

    // Oversized body (> 16 KiB) -> 413
    const huge = JSON.stringify({ email: "x@example.invalid", pad: "a".repeat(20_000) });
    for (const [method, path] of [
      ["POST", `/v1/orgs/${org.id}/invites`],
      ["POST", `/v1/invites/accept`],
      ["POST", `/v1/orgs/${org.id}/members`],
      ["PATCH", `/v1/orgs/${org.id}/members/${org.createdByUserId}`],
    ] as const) {
      const res = await callApi(path, { method, headers: authHeaders, body: huge }, flagOffEnv);
      expect(res.status).toBe(413);
    }

    // Per-recipient cap: 5/hr across /invites and /members email branch, 6th -> 429
    const sameEmail = `spam-${randomHex(4)}@example.invalid`;
    for (let i = 0; i < 4; i += 1) {
      const r = await callApi(
        `/v1/orgs/${org.id}/invites`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ email: sameEmail, role: "member" }),
        },
        flagOffEnv,
      );
      expect(r.status).toBe(201);
    }
    const fifth = await callApi(
      `/v1/orgs/${org.id}/members`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ email: sameEmail, role: "viewer" }),
      },
      flagOffEnv,
    );
    expect(fifth.status).toBe(202);
    const sixth = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ email: sameEmail, role: "member" }),
      },
      flagOffEnv,
    );
    expect(sixth.status).toBe(429);
    expect(((await sixth.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");

    // Per-org cap: 30/min across distinct emails, 31st -> 429
    const { org: floodOrg } = await createStudio("GateE Invite Flood");
    const floodOwner = await organizationStub(floodOrg.id).issueHumanSession({
      orgId: floodOrg.id,
      actorType: "human",
      actorId: floodOrg.createdByUserId,
      ttlSeconds: 3600,
    });
    const floodHeaders = {
      authorization: `Bearer ${floodOwner.token!}`,
      "content-type": "application/json",
    };
    for (let i = 0; i < 30; i += 1) {
      const r = await callApi(
        `/v1/orgs/${floodOrg.id}/invites`,
        {
          method: "POST",
          headers: floodHeaders,
          body: JSON.stringify({ email: `u${i}-${randomHex(4)}@example.invalid`, role: "member" }),
        },
        flagOffEnv,
      );
      expect(r.status).toBe(201);
    }
    const overOrg = await callApi(
      `/v1/orgs/${floodOrg.id}/invites`,
      {
        method: "POST",
        headers: floodHeaders,
        body: JSON.stringify({ email: `over-${randomHex(4)}@example.invalid`, role: "member" }),
      },
      flagOffEnv,
    );
    expect(overOrg.status).toBe(429);

    // Welcome email skipped when W8_SYSTEM_EMAILS_ENABLED=0
    const cb = await runOAuthFlow(
      flagOffEnv,
      "github",
      `gh-h8-${randomHex(6)}`,
      `h8-${randomHex(4)}@example.invalid`,
    );
    const created = await callApi(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: {
          origin: WEB,
          cookie: `oauth_pending_github=${cb.pending}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "No Welcome Space", terms_accepted: true }),
      },
      flagOffEnv,
    );
    expect(created.status).toBe(201);
    expect(queued).toHaveLength(0);
  });

  it("BE-H10/FE-H3: hides raw hum_ token on email-otp/verify in BFF mode while keeping it for direct clients", async () => {
    const testEnv = makeEnv();
    const { org } = await createStudio("GateE OTP BFF");
    const email = `otp-bff-${randomHex(4)}@example.invalid`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
    )
      .bind(email, org.createdByUserId, nowIso, nowIso)
      .run();

    const otp1 = await requestOtp(testEnv, email);
    const bffRes = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-kumiro-bff": "1" },
        body: JSON.stringify({ challenge_id: otp1.challengeId, email, code: otp1.code }),
      },
      testEnv,
    );
    expect(bffRes.status).toBe(200);
    const bffBody = (await bffRes.json()) as {
      session: { token: string; token_type?: string; auth_mode?: string } | null;
    };
    expect(bffBody.session?.token).toBe("");
    expect(bffBody.session?.token_type).toBeUndefined();
    expect(bffBody.session?.auth_mode).toBe("cookie");
    expect(readSetCookie(bffRes.headers, COOKIE_SESSION_NAME)).toMatch(/^cses_/);

    const otp2 = await requestOtp(testEnv, email);
    const directRes = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challenge_id: otp2.challengeId, email, code: otp2.code }),
      },
      testEnv,
    );
    expect(directRes.status).toBe(200);
    const directBody = (await directRes.json()) as {
      session: { token: string; token_type?: string } | null;
    };
    expect(directBody.session?.token).toMatch(/^hum_[0-9a-f]{64}$/);
    expect(directBody.session?.token_type).toBe("Bearer");
  });

  it("BE-H12 & BE-L6: rotates cookie session on TOTP enable from pure cookie, uses COOKIE_SESSION_MAX_AGE_MS, revokes other sockets, and keeps rotated WS working", async () => {
    const testEnv = makeEnv();
    const { store, org } = await createStudio("GateE TOTP Cookie");
    const room = await store.createRoom(org.id, { name: "Lounge", departmentId: null });
    const bearer = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });

    const issueRes = await callApi(
      `/orgs/${org.id}/human-sessions/cookie`,
      { method: "POST", headers: { authorization: `Bearer ${bearer.token!}` } },
      testEnv,
    );
    expect(issueRes.status).toBe(200);
    const issueCookies = issueRes.headers.getSetCookie();
    expect(
      issueCookies.some(
        (c) => c.startsWith(`${COOKIE_SESSION_NAME}=`) && c.includes(`Max-Age=${EXPECTED_MAX_AGE}`),
      ),
    ).toBe(true);
    expect(
      issueCookies.some(
        (c) => c.startsWith(`${CSRF_COOKIE_NAME}=`) && c.includes(`Max-Age=${EXPECTED_MAX_AGE}`),
      ),
    ).toBe(true);
    expect(issueCookies.some((c) => c.includes("Max-Age=86400"))).toBe(false);

    const oldCookie = readSetCookie(issueRes.headers, COOKIE_SESSION_NAME)!;
    const oldCsrf = readSetCookie(issueRes.headers, CSRF_COOKIE_NAME)!;
    const oldHash = await sha256Hex(oldCookie);
    const oldRowBefore = await env.DB.prepare(
      `SELECT family_id, created_at FROM human_cookie_sessions WHERE session_id = ?`,
    )
      .bind(oldHash)
      .first<{ family_id: string | null; created_at: string }>();

    const otherCookie = await seedCookieSession({ orgId: org.id, userId: org.createdByUserId });
    const otherSock = await openSocketWithCookie(
      testEnv,
      org.id,
      room.id,
      otherCookie.cookieHeader,
      otherCookie.rawCsrf,
    );

    const setupRes = await callApi(
      "/me/2fa/totp/setup",
      {
        method: "POST",
        headers: {
          origin: WEB,
          cookie: `${COOKIE_SESSION_NAME}=${oldCookie}; ${CSRF_COOKIE_NAME}=${oldCsrf}`,
          "x-csrf-token": oldCsrf,
        },
      },
      testEnv,
    );
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as { secret_base32: string };
    const code = await generateTotpCode(
      base32Decode(setup.secret_base32),
      Math.floor(Date.now() / 1000),
    );

    const verifyRes = await callApi(
      "/me/2fa/totp/verify",
      {
        method: "POST",
        headers: {
          origin: WEB,
          cookie: `${COOKIE_SESSION_NAME}=${oldCookie}; ${CSRF_COOKIE_NAME}=${oldCsrf}`,
          "x-csrf-token": oldCsrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code }),
      },
      testEnv,
    );
    expect(verifyRes.status).toBe(200);
    const newCookie = readSetCookie(verifyRes.headers, COOKIE_SESSION_NAME)!;
    const newCsrf = readSetCookie(verifyRes.headers, CSRF_COOKIE_NAME)!;
    expect(newCookie).toMatch(/^cses_[0-9a-f]{48}$/);
    expect(newCookie).not.toBe(oldCookie);
    expect(newCsrf).toMatch(/^csrf_[0-9a-f]{48}$/);
    expect(
      verifyRes.headers
        .getSetCookie()
        .some(
          (c) =>
            c.startsWith(`${COOKIE_SESSION_NAME}=`) && c.includes(`Max-Age=${EXPECTED_MAX_AGE}`),
        ),
    ).toBe(true);

    const [oldRowAfter, newRow] = await Promise.all([
      env.DB.prepare(`SELECT revoked_at FROM human_cookie_sessions WHERE session_id = ?`)
        .bind(oldHash)
        .first<{ revoked_at: string | null }>(),
      env.DB.prepare(`SELECT family_id, created_at FROM human_cookie_sessions WHERE session_id = ?`)
        .bind(await sha256Hex(newCookie))
        .first<{ family_id: string | null; created_at: string }>(),
    ]);
    expect(oldRowAfter?.revoked_at).toBeTruthy();
    expect(newRow?.family_id).toBeTruthy();
    expect(newRow?.family_id).not.toBe(oldRowBefore?.family_id);
    expect(newRow!.created_at >= oldRowAfter!.revoked_at!).toBe(true);

    await vi.waitFor(() => {
      expect(otherSock.msgs.some((m) => m.type === "session.revoked")).toBe(true);
    });
    otherSock.ws.close();

    // Caller's rotated cookie opens a live WS and sends a message without re-logging in
    const nextSock = await openSocketWithCookie(
      testEnv,
      org.id,
      room.id,
      `${COOKIE_SESSION_NAME}=${newCookie}; ${CSRF_COOKIE_NAME}=${newCsrf}`,
      newCsrf,
    );
    nextSock.ws.send(
      JSON.stringify({
        v: 1,
        type: "message.send",
        data: { body: "still connected after totp", idempotency_key: `idem_${randomHex(8)}` },
      }),
    );
    await vi.waitFor(() => {
      expect(nextSock.msgs.some((m) => m.type === "message.created")).toBe(true);
    });
    nextSock.ws.close();
  });

  it("BE-M2: socket-ticket passes real cookie/bearer session expiry instead of always now + 7d", async () => {
    const { store, org } = await createStudio("GateE Ticket Expiry");
    const room = await store.createRoom(org.id, { name: "Ops", departmentId: null });
    const captured: number[] = [];
    const spyRoom = {
      getByName: () => ({
        issueHumanSocketTicket: async (input: { sessionExpiresAtMs?: number }) => {
          if (typeof input.sessionExpiresAtMs === "number") captured.push(input.sessionExpiresAtMs);
          return {
            ticket: `wst_${randomHex(24)}`,
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
          };
        },
      }),
    };
    const testEnv = makeEnv({ ROOM: spyRoom });

    const twoDaysAgoMs = Date.now() - 2 * 86_400_000;
    const cookie = await seedCookieSession({
      orgId: org.id,
      userId: org.createdByUserId,
      createdAt: new Date(twoDaysAgoMs).toISOString(),
    });
    const r1 = await callApi(
      `/orgs/${org.id}/rooms/${room.id}/socket-ticket`,
      {
        method: "POST",
        headers: { origin: WEB, cookie: cookie.cookieHeader, "x-csrf-token": cookie.rawCsrf },
      },
      testEnv,
    );
    expect(r1.status).toBe(200);
    expect(captured[0]).toBe(twoDaysAgoMs + COOKIE_SESSION_MAX_AGE_MS);

    const shortBearer = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 600,
    });
    const r2 = await callApi(
      `/orgs/${org.id}/rooms/${room.id}/socket-ticket`,
      { method: "POST", headers: { authorization: `Bearer ${shortBearer.token!}` } },
      testEnv,
    );
    expect(r2.status).toBe(200);
    expect(captured[1]).toBe(Date.parse(shortBearer.expiresAt!));
  });

  it("BE-M7: revoked cookie replay revokes family, switchWorkspace revokes sibling cookies & sockets, and W1 flag gates cookie auth", async () => {
    const testEnv = makeEnv();
    const { store, org } = await createStudio("GateE Replay Org");
    const room = await store.createRoom(org.id, { name: "Main", departmentId: null });
    const familyId = crypto.randomUUID();
    const revoked = await seedCookieSession({
      orgId: org.id,
      userId: org.createdByUserId,
      familyId,
      revokedAt: new Date().toISOString(),
    });
    const active = await seedCookieSession({
      orgId: org.id,
      userId: org.createdByUserId,
      familyId,
    });
    const sock = await openSocketWithCookie(
      testEnv,
      org.id,
      room.id,
      active.cookieHeader,
      active.rawCsrf,
    );

    const replay = await resolveHumanCookieSession(testEnv, org.id, {
      cookieHeader: revoked.cookieHeader,
      method: "GET",
    });
    expect(replay.decision).toBe("DENY");
    await vi.waitFor(() => {
      expect(
        sock.msgs.some((m) => m.type === "session.revoked" && m.data.reason === "SESSION_REPLAY"),
      ).toBe(true);
    });
    sock.ws.close();
    const activeAfter = await resolveHumanCookieSession(testEnv, org.id, {
      cookieHeader: active.cookieHeader,
      method: "GET",
    });
    expect(activeAfter.decision).toBe("DENY");

    // W1_SECURITY_HARDENING_ENABLED != "1" denies cookie auth on /auth/me, /auth/hint, and /v1/invites/accept
    const fresh = await seedCookieSession({ orgId: org.id, userId: org.createdByUserId });
    const offEnv = makeEnv({ W1_SECURITY_HARDENING_ENABLED: "0" });
    expect(
      (await callApi("/auth/me", { headers: { cookie: fresh.cookieHeader } }, offEnv)).status,
    ).toBe(401);
    expect(
      await (
        await callApi("/auth/hint", { headers: { cookie: fresh.cookieHeader } }, offEnv)
      ).json(),
    ).toEqual({ signed_in: false });
    expect(
      (
        await callApi(
          "/v1/invites/accept",
          {
            method: "POST",
            headers: {
              origin: WEB,
              cookie: fresh.cookieHeader,
              "x-csrf-token": fresh.rawCsrf,
              "content-type": "application/json",
            },
            body: JSON.stringify({ invite_token: `kmr_inv_${"a".repeat(48)}` }),
          },
          offEnv,
        )
      ).status,
    ).toBe(401);

    // switchWorkspace revokes sibling cookie and closes source WS
    const { org: orgB } = await createStudio("GateE Switch Target");
    await env.DB.prepare(`UPDATE organizations SET created_by_user_id = ? WHERE id = ?`)
      .bind(org.createdByUserId, orgB.id)
      .run();
    const swFam = crypto.randomUUID();
    const primary = await seedCookieSession({
      orgId: org.id,
      userId: org.createdByUserId,
      familyId: swFam,
    });
    const sibling = await seedCookieSession({
      orgId: org.id,
      userId: org.createdByUserId,
      familyId: swFam,
    });
    const srcSock = await openSocketWithCookie(
      testEnv,
      org.id,
      room.id,
      primary.cookieHeader,
      primary.rawCsrf,
    );
    const swRes = await callApi(
      "/auth/switch-workspace",
      {
        method: "POST",
        headers: {
          origin: WEB,
          cookie: primary.cookieHeader,
          "x-csrf-token": primary.rawCsrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({ workspace_id: orgB.id }),
      },
      testEnv,
    );
    expect(swRes.status).toBe(200);
    await vi.waitFor(() => {
      expect(srcSock.msgs.some((m) => m.type === "session.revoked")).toBe(true);
    });
    srcSock.ws.close();
    const sibRow = await env.DB.prepare(
      `SELECT revoked_at FROM human_cookie_sessions WHERE session_id = ?`,
    )
      .bind(sibling.sessionHash)
      .first<{ revoked_at: string | null }>();
    expect(sibRow?.revoked_at).toBeTruthy();
  });

  it("BE-M8: requires terms on first workspace regardless of source, checks sub expiry/refund/dispute/grace, and inserts referral attributions", async () => {
    const testEnv = makeEnv();
    const { org: referrerOrg } = await createStudio("GateE Referrer");
    const refCode = `REF_${randomHex(6).toUpperCase()}`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO w7_referral_codes (code, owner_org_id, owner_user_id, kind, status, created_at)
       VALUES (?, ?, ?, 'referral', 'active', ?)`,
    )
      .bind(refCode, referrerOrg.id, referrerOrg.createdByUserId, nowIso)
      .run();

    const sub = `gh-m8-${randomHex(6)}`;
    const email = `m8-${randomHex(4)}@example.invalid`;
    const cb1 = await runOAuthFlow(testEnv, "github", sub, email);

    // Omitting source still requires terms_accepted on first workspace
    const noTerms = await callApi(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: {
          origin: WEB,
          cookie: `oauth_pending_github=${cb1.pending}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "M8 First" }),
      },
      testEnv,
    );
    expect(noTerms.status).toBe(400);
    expect(((await noTerms.json()) as { error: { code: string } }).error.code).toBe(
      "TERMS_REQUIRED",
    );

    const ws1Res = await callApi(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: {
          origin: WEB,
          cookie: `oauth_pending_github=${cb1.pending}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "M8 First", terms_accepted: true, ref_code: refCode }),
      },
      testEnv,
    );
    expect(ws1Res.status).toBe(201);
    const ws1 = (await ws1Res.json()) as { workspace: { id: string } };
    const attr = await env.DB.prepare(
      `SELECT code, stage FROM w7_referral_attributions WHERE referred_org_id = ?`,
    )
      .bind(ws1.workspace.id)
      .first<{ code: string; stage: string }>();
    expect(attr).toEqual({ code: refCode, stage: "signed_up" });

    // Self-referral does NOT create a w7_referral_attributions row
    const selfRefCode = `SELF_${randomHex(6).toUpperCase()}`;
    const selfSub = `gh-self-${randomHex(6)}`;
    const selfEmail = `self-${randomHex(4)}@example.invalid`;
    const selfCb = await runOAuthFlow(testEnv, "github", selfSub, selfEmail);
    const selfIdent = await env.DB.prepare(
      `SELECT user_id FROM oauth_identities WHERE provider = 'github' AND provider_subject = ?`,
    )
      .bind(selfSub)
      .first<{ user_id: string }>();
    await env.DB.prepare(
      `INSERT INTO w7_referral_codes (code, owner_org_id, owner_user_id, kind, status, created_at)
       VALUES (?, ?, ?, 'referral', 'active', ?)`,
    )
      .bind(selfRefCode, referrerOrg.id, selfIdent!.user_id, nowIso)
      .run();
    const selfWsRes = await callApi(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: {
          origin: WEB,
          cookie: `oauth_pending_github=${selfCb.pending}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Self Ref Space",
          terms_accepted: true,
          ref_code: selfRefCode,
        }),
      },
      testEnv,
    );
    expect(selfWsRes.status).toBe(201);
    const selfWs = (await selfWsRes.json()) as { workspace: { id: string } };
    const selfAttr = await env.DB.prepare(
      `SELECT id FROM w7_referral_attributions WHERE referred_org_id = ?`,
    )
      .bind(selfWs.workspace.id)
      .first();
    expect(selfAttr).toBeNull();

    // Expired Pro (>48h), refunded Pro, and lost-dispute Pro are excluded -> 402
    const identity = await env.DB.prepare(
      `SELECT user_id FROM oauth_identities WHERE provider = 'github' AND provider_subject = ?`,
    )
      .bind(sub)
      .first<{ user_id: string }>();
    const fiveDaysAgo = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const futureGrace = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO billing_subscriptions
           (dodo_subscription_id, user_id, org_id, plan_code, plan_tier, provider_status, entitlement_status, status, current_period_end, refund_status, dispute_status, created_at, updated_at)
         VALUES (?, ?, ?, 'pro_monthly', 'pro', 'active', 'active', 'active', ?, 'none', 'none', ?, ?)`,
      ).bind(
        `sub_exp_${randomHex(6)}`,
        identity!.user_id,
        ws1.workspace.id,
        fiveDaysAgo,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions
           (dodo_subscription_id, user_id, org_id, plan_code, plan_tier, provider_status, entitlement_status, status, current_period_end, refund_status, dispute_status, created_at, updated_at)
         VALUES (?, ?, ?, 'pro_monthly', 'pro', 'active', 'active', 'active', ?, 'succeeded', 'none', ?, ?)`,
      ).bind(
        `sub_ref_${randomHex(6)}`,
        identity!.user_id,
        ws1.workspace.id,
        futureGrace,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT INTO billing_subscriptions
           (dodo_subscription_id, user_id, org_id, plan_code, plan_tier, provider_status, entitlement_status, status, current_period_end, refund_status, dispute_status, created_at, updated_at)
         VALUES (?, ?, ?, 'pro_monthly', 'pro', 'active', 'active', 'active', ?, 'none', 'lost', ?, ?)`,
      ).bind(
        `sub_dsp_${randomHex(6)}`,
        identity!.user_id,
        ws1.workspace.id,
        futureGrace,
        nowIso,
        nowIso,
      ),
    ]);
    const cb2 = await runOAuthFlow(testEnv, "github", sub, email);
    const blocked = await callApi(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: {
          origin: WEB,
          cookie: `oauth_pending_github=${cb2.pending}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "M8 Second Blocked" }),
      },
      testEnv,
    );
    expect(blocked.status).toBe(402);

    // past_due within valid grace_until allows 2nd workspace
    await env.DB.prepare(
      `INSERT INTO billing_subscriptions
         (dodo_subscription_id, user_id, org_id, plan_code, plan_tier, provider_status, entitlement_status, status, grace_until, refund_status, dispute_status, created_at, updated_at)
       VALUES (?, ?, ?, 'pro_monthly', 'pro', 'on_hold', 'grace', 'past_due', ?, 'none', 'none', ?, ?)`,
    )
      .bind(
        `sub_grace_${randomHex(6)}`,
        identity!.user_id,
        ws1.workspace.id,
        futureGrace,
        nowIso,
        nowIso,
      )
      .run();
    const okGrace = await callApi(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: {
          origin: WEB,
          cookie: `oauth_pending_github=${cb2.pending}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "M8 Second Grace" }),
      },
      testEnv,
    );
    expect(okGrace.status).toBe(201);
  });

  it("BE-M11: omits Access-Control-Allow-Credentials on /billing/plans from LANDING_ORIGIN and allows GET /auth/hint from LANDING_ORIGIN", async () => {
    const testEnv = makeEnv();
    const plansRes = await callApi("/billing/plans", { headers: { origin: LANDING } }, testEnv);
    expect(plansRes.status).toBe(200);
    expect(plansRes.headers.get("access-control-allow-origin")).toBe(LANDING);
    expect(plansRes.headers.get("access-control-allow-credentials")).toBeNull();

    const plansOpt = await callApi(
      "/billing/plans",
      { method: "OPTIONS", headers: { origin: LANDING } },
      testEnv,
    );
    expect(plansOpt.status).toBe(204);
    expect(plansOpt.headers.get("access-control-allow-credentials")).toBeNull();

    const hintRes = await callApi("/auth/hint", { headers: { origin: LANDING } }, testEnv);
    expect(hintRes.status).toBe(200);
    expect(hintRes.headers.get("access-control-allow-origin")).toBe(LANDING);
    expect(hintRes.headers.get("access-control-allow-credentials")).toBe("true");

    const hintEvil = await callApi(
      "/auth/hint",
      { headers: { origin: "https://evil.example.test" } },
      testEnv,
    );
    expect(hintEvil.status).toBe(403);
    const hintPost = await callApi(
      "/auth/hint",
      { method: "POST", headers: { origin: LANDING } },
      testEnv,
    );
    expect(hintPost.status).toBe(403);
  });

  it("FE-M5: stores oauth_pending per provider without overwriting the other provider and supports legacy fallback", async () => {
    const testEnv = makeEnv();
    const gh = await runOAuthFlow(
      testEnv,
      "github",
      `gh-m5-${randomHex(6)}`,
      `gh-m5-${randomHex(4)}@example.invalid`,
    );
    const goog = await runOAuthFlow(
      testEnv,
      "google",
      `goog-m5-${randomHex(6)}`,
      `goog-m5-${randomHex(4)}@example.invalid`,
    );
    expect(readSetCookie(gh.backHeaders, "oauth_pending")).toBeNull();
    expect(readSetCookie(goog.backHeaders, "oauth_pending")).toBeNull();

    const bothCookies = `oauth_pending_github=${gh.pending}; oauth_pending_google=${goog.pending}`;
    expect(
      (await callApi("/oauth/github/workspaces", { headers: { cookie: bothCookies } }, testEnv))
        .status,
    ).toBe(200);
    expect(
      (await callApi("/oauth/google/workspaces", { headers: { cookie: bothCookies } }, testEnv))
        .status,
    ).toBe(200);

    // Consuming google clears only oauth_pending_google; github remains intact
    const googCreate = await callApi(
      "/oauth/google/workspace",
      {
        method: "POST",
        headers: { origin: WEB, cookie: bothCookies, "content-type": "application/json" },
        body: JSON.stringify({ name: "Goog Space", terms_accepted: true }),
      },
      testEnv,
    );
    expect(googCreate.status).toBe(201);
    expect(hasClearedCookie(googCreate.headers, "oauth_pending_google")).toBe(true);
    expect(hasClearedCookie(googCreate.headers, "oauth_pending_github")).toBe(false);

    // Legacy oauth_pending cookie fallback still works and clears on consume
    const ghWs = await callApi(
      "/oauth/github/workspaces",
      { headers: { cookie: `oauth_pending=${gh.pending}` } },
      testEnv,
    );
    expect(ghWs.status).toBe(200);
    const ghCreate = await callApi(
      "/oauth/github/workspace",
      {
        method: "POST",
        headers: {
          origin: WEB,
          cookie: `oauth_pending=${gh.pending}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "GH Space", terms_accepted: true }),
      },
      testEnv,
    );
    expect(ghCreate.status).toBe(201);
    expect(hasClearedCookie(ghCreate.headers, "oauth_pending")).toBe(true);
  });

  it("BE-L1: GET /auth/me with cses_pending_ cookie returns only { authenticated, totp_required, org_id }", async () => {
    const testEnv = makeEnv();
    const { org } = await createStudio("GateE Pending Me");
    const pending = await seedCookieSession({
      orgId: org.id,
      userId: org.createdByUserId,
      pending: true,
    });
    const res = await callApi("/auth/me", { headers: { cookie: pending.cookieHeader } }, testEnv);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      authenticated: false,
      totp_required: true,
      org_id: org.id,
    });
  });

  it("BE-L2: email-otp/verify rejects signup without terms_accepted and never inserts consent for unverified workspace_id", async () => {
    const testEnv = makeEnv();
    const { org: foreignOrg } = await createStudio("GateE Foreign Org");
    const email = `l2-${randomHex(4)}@example.invalid`;
    const otp = await requestOtp(testEnv, email);

    // source=signup without terms_accepted -> 400 TERMS_REQUIRED (OTP not burned)
    const missingTerms = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: otp.challengeId,
          email,
          code: otp.code,
          source: "signup",
        }),
      },
      testEnv,
    );
    expect(missingTerms.status).toBe(400);
    expect(((await missingTerms.json()) as { error: { code: string } }).error.code).toBe(
      "TERMS_REQUIRED",
    );

    // Foreign workspace_id with terms_accepted -> 403 and NO user_legal_consents row
    const foreignRes = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: otp.challengeId,
          email,
          code: otp.code,
          source: "signup",
          terms_accepted: true,
          workspace_id: foreignOrg.id,
        }),
      },
      testEnv,
    );
    expect(foreignRes.status).toBe(403);
    const consentRow = await env.DB.prepare(`SELECT id FROM user_legal_consents WHERE org_id = ?`)
      .bind(foreignOrg.id)
      .first();
    expect(consentRow).toBeNull();

    // Legitimate verification writes org_id = null for zero-workspace user
    const otp2 = await requestOtp(testEnv, email);
    const okRes = await callApi(
      "/auth/email-otp/verify",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challenge_id: otp2.challengeId,
          email,
          code: otp2.code,
          source: "signup",
          terms_accepted: true,
        }),
      },
      testEnv,
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { user_id: string };
    const saved = await env.DB.prepare(
      `SELECT org_id, source FROM user_legal_consents WHERE user_id = ?`,
    )
      .bind(okBody.user_id)
      .first<{ org_id: string | null; source: string }>();
    expect(saved).toEqual({ org_id: null, source: "signup" });
  });

  it("LOW-2: open-dispute Pro/Team org retains paid workspace cap until dispute.lost", async () => {
    const testEnv = makeEnv({ BILLING_ENABLED: "1", W7_ENTITLEMENTS_V2_ENABLED: "1" });
    const sub = `goog-disp-${randomHex(6)}`;
    const email = `disp-${randomHex(4)}@example.invalid`;
    const first = await runOAuthFlow(testEnv, "google", sub, email);
    const create1 = await callApi(
      "/oauth/google/workspace",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `oauth_pending_google=${first.pending}`,
          origin: WEB,
        },
        body: JSON.stringify({ name: "Disputed Org 1", terms_accepted: true, source: "signup" }),
      },
      testEnv,
    );
    expect(create1.status).toBe(201);
    const body1 = (await create1.json()) as { workspace: { id: string } };
    const orgRow = await env.DB.prepare(`SELECT created_by_user_id FROM organizations WHERE id = ?`)
      .bind(body1.workspace.id)
      .first<{ created_by_user_id: string }>();
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 20 * 86_400_000).toISOString();
    const dodoId = `sub_disp_ws_${randomHex(6)}`;
    await env.DB.prepare(
      `INSERT INTO billing_subscriptions
         (dodo_subscription_id, user_id, org_id, plan_code, plan_tier, provider_status, entitlement_status, status, current_period_end, refund_status, dispute_status, created_at, updated_at)
       VALUES (?, ?, ?, 'pro_monthly', 'pro', 'disputed', 'active', 'disputed', ?, 'none', 'opened', ?, ?)`,
    )
      .bind(dodoId, orgRow!.created_by_user_id, body1.workspace.id, futureIso, nowIso, nowIso)
      .run();

    // Pro allows >1 workspace; with an active open dispute, creating workspace #2 must still succeed.
    const second = await runOAuthFlow(testEnv, "google", sub, email);
    const create2 = await callApi(
      "/oauth/google/workspace",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `oauth_pending_google=${second.pending}`,
          origin: WEB,
        },
        body: JSON.stringify({ name: "Disputed Org 2", terms_accepted: true }),
      },
      testEnv,
    );
    expect(create2.status).toBe(201);
  });
});
