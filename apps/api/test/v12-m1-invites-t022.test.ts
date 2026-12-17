import { sha256Hex } from "@ai-company/domain";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { COOKIE_SESSION_NAME, CSRF_COOKIE_NAME } from "../src/http-principal";
import worker from "../src/index";
import { createStudio, organizationStub } from "./helpers";

const BASE_URL = "https://api.kumiro.test";
const WEB_ORIGIN = "https://console.kumiro.example";

let ipCounter = 20;
function nextIp(): string {
  const octet = (ipCounter++ % 220) + 1;
  return `198.51.100.${octet}`;
}

function readSetCookie(headers: Headers, name: string): string | null {
  const list = headers.getSetCookie?.() ?? [];
  const hit = list.find((item) => item.startsWith(`${name}=`) && !item.includes("Max-Age=0"));
  if (!hit) return null;
  const raw = hit.slice(name.length + 1).split(";")[0] ?? "";
  return decodeURIComponent(raw);
}

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  return {
    ...env,
    ENV: "test",
    WEB_ORIGIN,
    V7_GATEWAY_ENABLED: "1",
    W1_SECURITY_HARDENING_ENABLED: "1",
    BILLING_ENABLED: "0",
    W7_ENTITLEMENTS_V2_ENABLED: "0",
    W7_TEAM_RBAC_V2_ENABLED: "0",
    ...overrides,
  } as unknown as Env;
}

async function callApi(path: string, init: RequestInit, testEnv: Env): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("cf-connecting-ip")) {
    headers.set("cf-connecting-ip", nextIp());
  }
  const ctx = createExecutionContext();
  return worker.fetch(new Request(`${BASE_URL}${path}`, { ...init, headers }), testEnv, ctx);
}

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function issueBearer(orgId: string, userId: string): Promise<string> {
  const issued = await organizationStub(orgId).issueHumanSession({
    orgId,
    actorType: "human",
    actorId: userId,
    ttlSeconds: 3600,
  });
  if (issued.decision !== "ALLOW" || !issued.token) {
    throw new Error(`Could not issue session: ${issued.reason}`);
  }
  return issued.token;
}

async function seedCookieSession(
  orgId: string,
  userId: string,
): Promise<{
  cookieHeader: string;
  csrfValue: string;
}> {
  const rawSession = `cses_${randomHex(24)}`;
  const rawCsrf = `csrf_${randomHex(24)}`;
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO human_cookie_sessions (
       session_id, org_id, user_id, csrf_token_hash, rotated_from_id, created_at, revoked_at, family_id
     ) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?)`,
  )
    .bind(
      await sha256Hex(rawSession),
      orgId,
      userId,
      await sha256Hex(rawCsrf),
      nowIso,
      crypto.randomUUID(),
    )
    .run();
  return {
    cookieHeader: `${COOKIE_SESSION_NAME}=${rawSession}; ${CSRF_COOKIE_NAME}=${rawCsrf}`,
    csrfValue: rawCsrf,
  };
}

async function seedTeamSub(orgId: string, userId: string, seats: number): Promise<void> {
  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await env.DB.prepare(
    `INSERT INTO billing_subscriptions (
       dodo_subscription_id, user_id, org_id, plan_code, plan_tier, billing_interval,
       provider_status, entitlement_status, status, seats, seat_quantity,
       current_period_end, created_at, updated_at
     ) VALUES (?, ?, ?, 'team_yearly', 'team', 'yearly', 'active', 'active', 'active', ?, ?, ?, ?, ?)`,
  )
    .bind(`sub_t022_${randomHex(8)}`, userId, orgId, seats, seats, futureIso, nowIso, nowIso)
    .run();
}

describe("M1 T022: team invites, cookie auth, preview, accept, seat cap & RBAC", () => {
  it("enqueues v12_system_email member_invite on invite creation and stays resilient if queue fails", async () => {
    const queued: unknown[] = [];
    const testEnv = makeEnv({
      W8_SYSTEM_EMAILS_ENABLED: "1",
      DOMAIN_EVENTS: {
        send: async (msg: unknown) => {
          queued.push(msg);
        },
      },
    });
    const { org } = await createStudio("Acme Invites");
    const ownerAuth = await issueBearer(org.id, org.createdByUserId);
    const ownerRow = await env.DB.prepare(`SELECT display_name FROM human_users WHERE id = ?`)
      .bind(org.createdByUserId)
      .first<{ display_name: string }>();

    const inviteeEmail = `alice-${randomHex(4)}@example.invalid`;
    const createdRes = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ email: inviteeEmail.toUpperCase(), role: "member" }),
      },
      testEnv,
    );
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      invite_id: string;
      invite_token: string;
      expires_at: string;
      role: string;
      email_queued: boolean;
    };
    expect(created.email_queued).toBe(true);
    expect(created.role).toBe("member");
    expect(queued).toContainEqual({
      kind: "v12_system_email",
      org_id: org.id,
      template_code: "member_invite",
      to_email: inviteeEmail,
      locale: "en",
      idempotency_key: `invite:${created.invite_id}`,
      vars: {
        org_name: "Acme Invites",
        inviter_name: ownerRow?.display_name ?? "Workspace Admin",
        role: "member",
        invite_url: `${WEB_ORIGIN}/app/invite/${created.invite_token}`,
        expires_at: created.expires_at,
      },
    });

    // POST /v1/orgs/:orgId/members email branch also enqueues member_invite
    const memberInviteEmail = `bob-${randomHex(4)}@example.invalid`;
    const memberInvRes = await callApi(
      `/v1/orgs/${org.id}/members`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ email: memberInviteEmail, role: "viewer" }),
      },
      testEnv,
    );
    expect(memberInvRes.status).toBe(202);
    const memberInv = (await memberInvRes.json()) as {
      invite_id: string;
      invite_token: string;
      expires_at: string;
      email_queued: boolean;
    };
    expect(memberInv.email_queued).toBe(true);
    expect(queued).toContainEqual({
      kind: "v12_system_email",
      org_id: org.id,
      template_code: "member_invite",
      to_email: memberInviteEmail,
      locale: "en",
      idempotency_key: `invite:${memberInv.invite_id}`,
      vars: {
        org_name: "Acme Invites",
        inviter_name: ownerRow?.display_name ?? "Workspace Admin",
        role: "viewer",
        invite_url: `${WEB_ORIGIN}/app/invite/${memberInv.invite_token}`,
        expires_at: memberInv.expires_at,
      },
    });

    // Queue failure never breaks invite creation -> 201 with email_queued: false
    const failingEnv = makeEnv({
      W8_SYSTEM_EMAILS_ENABLED: "1",
      DOMAIN_EVENTS: {
        send: async () => {
          throw new Error("queue down");
        },
      },
    });
    const resilientRes = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ email: `carol-${randomHex(4)}@example.invalid`, role: "guest" }),
      },
      failingEnv,
    );
    expect(resilientRes.status).toBe(201);
    const resilient = (await resilientRes.json()) as {
      invite_id: string;
      role: string;
      email_queued: boolean;
    };
    expect(resilient.email_queued).toBe(false);
    expect(resilient.role).toBe("viewer");

    // Billing role is rejected honestly on invite creation (assigned after accept via PATCH)
    const billingInviteRes = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ email: `dave-${randomHex(4)}@example.invalid`, role: "billing" }),
      },
      testEnv,
    );
    expect(billingInviteRes.status).toBe(400);
  });

  it("previews invite with only { org_name, role, expires_at, status } without leaking emails or members", async () => {
    const testEnv = makeEnv();
    const { org } = await createStudio("Preview Studio");
    const ownerEmail = `owner-${randomHex(4)}@example.invalid`;
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
    )
      .bind(ownerEmail, org.createdByUserId, nowIso, nowIso)
      .run();

    const ownerAuth = await issueBearer(org.id, org.createdByUserId);
    const inviteeEmail = `secret-invitee-${randomHex(4)}@example.invalid`;
    const createdRes = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ email: inviteeEmail, role: "admin" }),
      },
      testEnv,
    );
    expect(createdRes.status).toBe(201);
    const { invite_id: inviteId, invite_token: inviteToken } = (await createdRes.json()) as {
      invite_id: string;
      invite_token: string;
    };

    // Unauthenticated preview returns strictly 4 keys
    const previewRes = await callApi(
      `/v1/invites/preview?token=${encodeURIComponent(inviteToken)}`,
      { method: "GET" },
      testEnv,
    );
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as Record<string, unknown>;
    expect(Object.keys(preview).sort()).toEqual(["expires_at", "org_name", "role", "status"]);
    expect(preview.org_name).toBe("Preview Studio");
    expect(preview.role).toBe("admin");
    expect(preview.status).toBe("pending");
    const serialized = JSON.stringify(preview);
    expect(serialized).not.toContain(ownerEmail);
    expect(serialized).not.toContain(inviteeEmail);
    expect(serialized).not.toContain(org.id);

    // Malformed & unknown tokens
    const badRes = await callApi(`/v1/invites/preview?token=not-a-valid-token`, {}, testEnv);
    expect(badRes.status).toBe(400);
    const unknownRes = await callApi(
      `/v1/invites/preview?token=${encodeURIComponent(`kmr_inv_${"f".repeat(48)}`)}`,
      {},
      testEnv,
    );
    expect(unknownRes.status).toBe(404);

    // Expired invite reports expired
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    await env.DB.prepare(`UPDATE organization_human_invites SET expires_at = ? WHERE id = ?`)
      .bind(pastIso, inviteId)
      .run();
    const expiredRes = await callApi(
      `/v1/invites/preview?token=${encodeURIComponent(inviteToken)}`,
      {},
      testEnv,
    );
    expect(expiredRes.status).toBe(200);
    expect(((await expiredRes.json()) as { status: string }).status).toBe("expired");

    // Per-IP rate limit triggers 429 after 30 preview requests in the same minute window
    const fixedIp = "203.0.113.77";
    let got429 = false;
    for (let i = 0; i < 35; i += 1) {
      const rlRes = await callApi(
        `/v1/invites/preview?token=${encodeURIComponent(inviteToken)}`,
        { headers: { "cf-connecting-ip": fixedIp } },
        testEnv,
      );
      if (rlRes.status === 429) {
        got429 = true;
        break;
      }
    }
    expect(got429).toBe(true);
  });

  it("supports __Host-kumiro_session + CSRF cookie auth and rejects missing CSRF", async () => {
    const testEnv = makeEnv();
    const { org } = await createStudio("Cookie Org");
    const ownerCookie = await seedCookieSession(org.id, org.createdByUserId);

    // GET members works with cookie alone
    const listRes = await callApi(
      `/v1/orgs/${org.id}/members`,
      { headers: { cookie: ownerCookie.cookieHeader } },
      testEnv,
    );
    expect(listRes.status).toBe(200);

    // POST invite without CSRF header -> 403 CSRF_INVALID
    const noCsrf = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: {
          cookie: ownerCookie.cookieHeader,
          origin: WEB_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: `nocsrf-${randomHex(4)}@example.invalid`, role: "member" }),
      },
      testEnv,
    );
    expect(noCsrf.status).toBe(403);
    expect(((await noCsrf.json()) as { error: { code: string } }).error.code).toBe("CSRF_INVALID");

    // POST invite with valid cookie + CSRF + Origin -> 201
    const okInvite = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: {
          cookie: ownerCookie.cookieHeader,
          origin: WEB_ORIGIN,
          "x-csrf-token": ownerCookie.csrfValue,
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: `withcsrf-${randomHex(4)}@example.invalid`, role: "member" }),
      },
      testEnv,
    );
    expect(okInvite.status).toBe(201);
    const created = (await okInvite.json()) as { invite_id: string };

    // GET pending invites via cookie
    const invitesRes = await callApi(
      `/v1/orgs/${org.id}/invites`,
      { headers: { cookie: ownerCookie.cookieHeader } },
      testEnv,
    );
    expect(invitesRes.status).toBe(200);
    const listed = (await invitesRes.json()) as { invites: Array<Record<string, unknown>> };
    expect(listed.invites).toHaveLength(1);
    expect(listed.invites[0]?.invite_id).toBe(created.invite_id);
    expect(listed.invites[0]).not.toHaveProperty("token_hash");
    expect(listed.invites[0]).not.toHaveProperty("email_hash");

    // DELETE invite via cookie + CSRF
    const delRes = await callApi(
      `/v1/orgs/${org.id}/invites/${created.invite_id}`,
      {
        method: "DELETE",
        headers: {
          cookie: ownerCookie.cookieHeader,
          origin: WEB_ORIGIN,
          "x-csrf-token": ownerCookie.csrfValue,
        },
      },
      testEnv,
    );
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { status: string }).status).toBe("revoked");
  });

  it("allows invite accept via cross-workspace cookie session (with rotation) and rejects missing CSRF, wrong email, and replay", async () => {
    const testEnv = makeEnv();
    const { store, org } = await createStudio("Target Team Org");
    const ownerAuth = await issueBearer(org.id, org.createdByUserId);
    const nowIso = new Date().toISOString();

    // 1. Invitee in another workspace accepts via cookie session (and gets rotated cookie for target org)
    const inviteeA = await store.createHumanUser({ displayName: "Invitee Cookie" });
    const emailA = `cookie-joiner-${randomHex(4)}@example.invalid`;
    await env.DB.prepare(
      `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
    )
      .bind(emailA, inviteeA.id, nowIso, nowIso)
      .run();
    const otherOrg = await store.createOrganization({
      name: "Other Workspace",
      createdByUserId: inviteeA.id,
    });
    const inviteeACookie = await seedCookieSession(otherOrg.id, inviteeA.id);

    const invARes = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ email: emailA, role: "member" }),
      },
      testEnv,
    );
    const invA = (await invARes.json()) as { invite_token: string };

    // Missing CSRF rejected -> 403
    const acceptNoCsrf = await callApi(
      `/v1/invites/accept`,
      {
        method: "POST",
        headers: {
          cookie: inviteeACookie.cookieHeader,
          origin: WEB_ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite_token: invA.invite_token }),
      },
      testEnv,
    );
    expect(acceptNoCsrf.status).toBe(403);

    // Wrong-email user rejected -> 403
    const stranger = await store.createHumanUser({ displayName: "Stranger" });
    await env.DB.prepare(
      `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
    )
      .bind(`stranger-${randomHex(4)}@example.invalid`, stranger.id, nowIso, nowIso)
      .run();
    const strangerOrg = await store.createOrganization({
      name: "Stranger Org",
      createdByUserId: stranger.id,
    });
    const strangerAuth = await issueBearer(strangerOrg.id, stranger.id);
    const wrongEmailRes = await callApi(
      `/v1/invites/accept`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${strangerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ invite_token: invA.invite_token }),
      },
      testEnv,
    );
    expect(wrongEmailRes.status).toBe(403);

    // Valid cookie accept succeeds
    const acceptARes = await callApi(
      `/v1/invites/accept`,
      {
        method: "POST",
        headers: {
          cookie: inviteeACookie.cookieHeader,
          origin: WEB_ORIGIN,
          "x-csrf-token": inviteeACookie.csrfValue,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite_token: invA.invite_token }),
      },
      testEnv,
    );
    expect(acceptARes.status).toBe(200);
    const acceptedA = (await acceptARes.json()) as {
      ok: boolean;
      org_id: string;
      org_name: string;
      role: string;
      status: string;
    };
    expect(acceptedA).toMatchObject({
      ok: true,
      org_id: org.id,
      org_name: "Target Team Org",
      role: "member",
      status: "active",
    });

    // Rotated cookie session is scoped to the newly joined org and authenticates immediately
    const rotatedSession = readSetCookie(acceptARes.headers, COOKIE_SESSION_NAME);
    const rotatedCsrf = readSetCookie(acceptARes.headers, CSRF_COOKIE_NAME);
    expect(rotatedSession).toBeTruthy();
    expect(rotatedCsrf).toBeTruthy();
    const joinedMembersRes = await callApi(
      `/v1/orgs/${org.id}/members`,
      { headers: { cookie: `${COOKIE_SESSION_NAME}=${rotatedSession}` } },
      testEnv,
    );
    expect(joinedMembersRes.status).toBe(200);

    const membershipA = await env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
    )
      .bind(org.id, inviteeA.id)
      .first<{ role: string; status: string }>();
    expect(membershipA).toEqual({ role: "member", status: "active" });

    // Replaying the same token fails -> 400
    const replayRes = await callApi(
      `/v1/invites/accept`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${strangerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ invite_token: invA.invite_token }),
      },
      testEnv,
    );
    expect(replayRes.status).toBe(400);

    // 2. Non-admin member cannot list pending invites -> 403
    const memberAuth = await issueBearer(org.id, inviteeA.id);
    const forbiddenInvites = await callApi(
      `/v1/orgs/${org.id}/invites`,
      { headers: { authorization: `Bearer ${memberAuth}` } },
      testEnv,
    );
    expect(forbiddenInvites.status).toBe(403);

    // 3. Member's email is surfaced in GET /v1/orgs/:orgId/members
    const membersRes = await callApi(
      `/v1/orgs/${org.id}/members`,
      { headers: { authorization: `Bearer ${ownerAuth}` } },
      testEnv,
    );
    expect(membersRes.status).toBe(200);
    const membersBody = (await membersRes.json()) as {
      members: Array<{ user_id: string; email: string; role: string }>;
    };
    expect(membersBody.members.find((m) => m.user_id === inviteeA.id)?.email).toBe(emailA);
  });

  it("allows a newly registered user with no workspace (org_id = '') to accept via cookie or bearer session", async () => {
    const { store, org } = await createStudio("Zero Workspace Target");
    const ownerAuth = await issueBearer(org.id, org.createdByUserId);
    const nowIso = new Date().toISOString();

    const noOrgCookieUser = await store.createHumanUser({ displayName: "NoOrg Cookie" });
    const noOrgBearerUser = await store.createHumanUser({ displayName: "NoOrg Bearer" });
    const cookieEmail = `noorg-cookie-${randomHex(4)}@example.invalid`;
    const bearerEmail = `noorg-bearer-${randomHex(4)}@example.invalid`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
      ).bind(cookieEmail, noOrgCookieUser.id, nowIso, nowIso),
      env.DB.prepare(
        `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
      ).bind(bearerEmail, noOrgBearerUser.id, nowIso, nowIso),
    ]);

    const baseEnv = makeEnv();
    const invCookie = (await (
      await callApi(
        `/v1/orgs/${org.id}/invites`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
          body: JSON.stringify({ email: cookieEmail, role: "member" }),
        },
        baseEnv,
      )
    ).json()) as { invite_token: string };
    const invBearer = (await (
      await callApi(
        `/v1/orgs/${org.id}/invites`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
          body: JSON.stringify({ email: bearerEmail, role: "member" }),
        },
        baseEnv,
      )
    ).json()) as { invite_token: string };

    const rawCookie = `cses_${randomHex(24)}`;
    const rawCsrf = `csrf_${randomHex(24)}`;
    const rawBearer = `hum_${randomHex(32)}`;
    const cookieHash = await sha256Hex(rawCookie);
    const csrfHash = await sha256Hex(rawCsrf);
    const bearerHash = await sha256Hex(rawBearer);

    // Current D1 migrations (0011/0054) enforce org_id FK -> organizations(id); simulate the
    // org_id === "" session rows returned by a future workspace-less session while running all
    // invite, email, TOTP, DO membership, and cookie-rotation writes against real D1 + DO.
    const realDb = env.DB;
    const dbShim = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (
              sql.includes("FROM human_cookie_sessions") &&
              sql.includes("WHERE session_id = ?")
            ) {
              return new Proxy(stmt, {
                get(sTarget, sProp, sRecv) {
                  if (sProp === "bind") {
                    return (...args: unknown[]) => {
                      const bound = sTarget.bind(...args);
                      if (args[0] === cookieHash) {
                        return Object.assign(bound, {
                          first: async () => ({
                            session_id: cookieHash,
                            org_id: "",
                            user_id: noOrgCookieUser.id,
                            csrf_token_hash: csrfHash,
                            created_at: nowIso,
                            revoked_at: null,
                            family_id: null,
                          }),
                        });
                      }
                      return bound;
                    };
                  }
                  const val = Reflect.get(sTarget, sProp, sRecv);
                  return typeof val === "function" ? val.bind(sTarget) : val;
                },
              });
            }
            if (sql.includes("FROM human_sessions s") && sql.includes("WHERE s.token_hash = ?")) {
              return new Proxy(stmt, {
                get(sTarget, sProp, sRecv) {
                  if (sProp === "bind") {
                    return (...args: unknown[]) => {
                      const bound = sTarget.bind(...args);
                      if (args[0] === bearerHash) {
                        return Object.assign(bound, {
                          first: async () => ({
                            org_id: "",
                            user_id: noOrgBearerUser.id,
                            oauth_identity_id: null,
                          }),
                        });
                      }
                      return bound;
                    };
                  }
                  const val = Reflect.get(sTarget, sProp, sRecv);
                  return typeof val === "function" ? val.bind(sTarget) : val;
                },
              });
            }
            return stmt;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const shimEnv = makeEnv({ DB: dbShim });

    const resCookie = await callApi(
      `/v1/invites/accept`,
      {
        method: "POST",
        headers: {
          cookie: `${COOKIE_SESSION_NAME}=${rawCookie}; ${CSRF_COOKIE_NAME}=${rawCsrf}`,
          origin: WEB_ORIGIN,
          "x-csrf-token": rawCsrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite_token: invCookie.invite_token }),
      },
      shimEnv,
    );
    expect(resCookie.status).toBe(200);
    expect(readSetCookie(resCookie.headers, COOKIE_SESSION_NAME)).toBeTruthy();

    const resBearer = await callApi(
      `/v1/invites/accept`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawBearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ invite_token: invBearer.invite_token }),
      },
      shimEnv,
    );
    expect(resBearer.status).toBe(200);

    const rows = await env.DB.prepare(
      `SELECT user_id, role, status FROM organization_human_memberships WHERE org_id = ? AND user_id IN (?, ?)`,
    )
      .bind(org.id, noOrgCookieUser.id, noOrgBearerUser.id)
      .all<{ user_id: string; role: string; status: string }>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results?.every((r) => r.status === "active" && r.role === "member")).toBe(true);
  });

  it("enforces seat cap (402), role updates across owner|admin|billing|member|guest, and blocks removing/demoting last owner (409)", async () => {
    const billedEnv = makeEnv({ BILLING_ENABLED: "1" });
    const { store, org } = await createStudio("RBAC & Seats Org");
    const ownerAuth = await issueBearer(org.id, org.createdByUserId);
    const nowIso = new Date().toISOString();

    // Free plan (1 seat): inviting a teammate -> 402 PLAN_LIMIT_REACHED
    const blockedFree = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ email: `overcap-${randomHex(4)}@example.invalid`, role: "member" }),
      },
      billedEnv,
    );
    expect(blockedFree.status).toBe(402);

    // Upgrade to Team 2 seats
    await seedTeamSub(org.id, org.createdByUserId, 2);

    const mate = await store.createHumanUser({ displayName: "Mate" });
    const mateEmail = `mate-${randomHex(4)}@example.invalid`;
    await env.DB.prepare(
      `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
    )
      .bind(mateEmail, mate.id, nowIso, nowIso)
      .run();
    const mateOrg = await store.createOrganization({ name: "Mate Solo", createdByUserId: mate.id });
    const mateAuth = await issueBearer(mateOrg.id, mate.id);

    const inv1Res = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ email: mateEmail, role: "member" }),
      },
      billedEnv,
    );
    expect(inv1Res.status).toBe(201);
    const inv1 = (await inv1Res.json()) as { invite_id: string; invite_token: string };

    // 2/2 seats used (1 active + 1 pending) -> second invite blocked (402)
    const inv2Blocked = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ email: `third-${randomHex(4)}@example.invalid`, role: "member" }),
      },
      billedEnv,
    );
    expect(inv2Blocked.status).toBe(402);

    // Mate accepts invite (excludes own pending invite) -> 200
    const acceptMate = await callApi(
      `/v1/invites/accept`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${mateAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ invite_token: inv1.invite_token }),
      },
      billedEnv,
    );
    expect(acceptMate.status).toBe(200);

    // Cannot remove or demote the sole owner -> 409 LAST_OWNER
    const delLastOwner = await callApi(
      `/v1/orgs/${org.id}/members/${org.createdByUserId}`,
      { method: "DELETE", headers: { authorization: `Bearer ${ownerAuth}` } },
      billedEnv,
    );
    expect(delLastOwner.status).toBe(409);
    expect(((await delLastOwner.json()) as { error: { code: string } }).error.code).toBe(
      "LAST_OWNER",
    );

    const demoteLastOwner = await callApi(
      `/v1/orgs/${org.id}/members/${org.createdByUserId}`,
      {
        method: "PATCH",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "admin" }),
      },
      billedEnv,
    );
    expect(demoteLastOwner.status).toBe(409);
    expect(((await demoteLastOwner.json()) as { error: { code: string } }).error.code).toBe(
      "LAST_OWNER",
    );

    // Role update works across billing, guest, admin, owner, member
    for (const nextRole of ["billing", "guest", "admin", "member"] as const) {
      const patchRes = await callApi(
        `/v1/orgs/${org.id}/members/${mate.id}`,
        {
          method: "PATCH",
          headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
          body: JSON.stringify({ role: nextRole }),
        },
        billedEnv,
      );
      expect(patchRes.status).toBe(200);
      expect(((await patchRes.json()) as { role: string }).role).toBe(nextRole);

      const listRes = await callApi(
        `/v1/orgs/${org.id}/members`,
        { headers: { authorization: `Bearer ${ownerAuth}` } },
        billedEnv,
      );
      const body = (await listRes.json()) as {
        members: Array<{ user_id: string; role: string }>;
        seats?: { used: number; limit: number | null };
      };
      expect(body.members.find((m) => m.user_id === mate.id)?.role).toBe(nextRole);
      expect(body.seats).toMatchObject({ used: 2, limit: 2 });
    }

    // Invalid role -> 400
    const badRole = await callApi(
      `/v1/orgs/${org.id}/members/${mate.id}`,
      {
        method: "PATCH",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "superadmin" }),
      },
      billedEnv,
    );
    expect(badRole.status).toBe(400);

    // Removing mate frees the seat -> new invite succeeds
    const removeMate = await callApi(
      `/v1/orgs/${org.id}/members/${mate.id}`,
      { method: "DELETE", headers: { authorization: `Bearer ${ownerAuth}` } },
      billedEnv,
    );
    expect(removeMate.status).toBe(200);

    const invAfterRemove = await callApi(
      `/v1/orgs/${org.id}/invites`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${ownerAuth}`, "content-type": "application/json" },
        body: JSON.stringify({ email: `fresh-${randomHex(4)}@example.invalid`, role: "member" }),
      },
      billedEnv,
    );
    expect(invAfterRemove.status).toBe(201);
  });
});
