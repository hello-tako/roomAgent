import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setTestOtpDeliveryHook } from "../src/email-otp-route";
import { generateGatewayToken } from "../src/gateway-auth";
import { isDeployedEnv, verifyCookieMutationOrigin } from "../src/http-principal";
import worker from "../src/index";
import { registerOAuthRoutes } from "../src/oauth-route";
import { clearPlatformControlCache, controls } from "../src/platform-control";
import platformControlSource from "../src/platform-control.ts?raw";
import {
  clearAdminTenantThrottleCache,
  clearRateLimitPolicyCache,
  consumeRateLimit,
  getCachedActiveAdminTenantThrottle,
} from "../src/w1-rate-limit";
import w1RateLimitSource from "../src/w1-rate-limit.ts?raw";
import {
  base32Decode,
  claimTotpAttempt,
  generateTotpCode,
  releaseTotpAttemptSlot,
} from "../src/w1-security";
import type { OrganizationDO } from "@ai-company/organization";
import { createStudio, hire, organizationStub, roomStub } from "./helpers";

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

const WEB_ORIGIN = "https://console.example.test";
const TOTP_TEST_KEY = ["placeholder", "t005", "totp", "key", "0123456789abcdef"].join("-");
const OTP_TEST_KEY = ["placeholder", "t005", "otp", "hmac", "0123456789abcdef"].join("-");
const OAUTH_TEST_KEY = ["placeholder", "t005", "oauth", "hmac", "0123456789abcdef"].join("-");

function bearer(value: string): string {
  return ["Bearer", value].join(" ");
}

function makeEnv(overrides: Record<string, unknown> = {}): Env {
  const descriptors: PropertyDescriptorMap = {
    V7_GATEWAY_ENABLED: { value: "1", enumerable: true, configurable: true },
    W1_SECURITY_HARDENING_ENABLED: { value: "1", enumerable: true, configurable: true },
    W1_RATE_LIMIT_ENABLED: { value: "0", enumerable: true, configurable: true },
    TOTP_ENCRYPTION_KEY: { value: TOTP_TEST_KEY, enumerable: true, configurable: true },
  };
  for (const [key, value] of Object.entries(overrides)) {
    descriptors[key] = { value, enumerable: true, configurable: true };
  }
  return Object.create(env, descriptors) as Env;
}

function extractSetCookieVal(res: Response, name: string): string {
  const cookies = res.headers.getSetCookie?.() ?? [];
  for (const header of cookies) {
    const first = header.split(";")[0]?.trim() ?? "";
    const eq = first.indexOf("=");
    if (eq > 0 && first.slice(0, eq) === name) {
      return first.slice(eq + 1);
    }
  }
  return "";
}

function wrapDbWithFault(
  baseDb: D1Database,
  onPrepare: (sql: string) => Error | null,
  observedSql: string[] = [],
): D1Database {
  return new Proxy(baseDb, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          observedSql.push(sql);
          const fault = onPrepare(sql);
          const stmt = target.prepare(sql);
          if (!fault) return stmt;
          return new Proxy(stmt, {
            get(sTarget, sProp, sReceiver) {
              if (sProp === "bind") {
                return (...args: unknown[]) => {
                  const bound = sTarget.bind(...args);
                  return new Proxy(bound, {
                    get(bTarget, bProp, bReceiver) {
                      if (bProp === "first" || bProp === "all" || bProp === "run") {
                        return async () => {
                          throw fault;
                        };
                      }
                      const bVal = Reflect.get(bTarget, bProp, bReceiver);
                      return typeof bVal === "function" ? bVal.bind(bTarget) : bVal;
                    },
                  });
                };
              }
              if (sProp === "first" || sProp === "all" || sProp === "run") {
                return async () => {
                  throw fault;
                };
              }
              const sVal = Reflect.get(sTarget, sProp, sReceiver);
              return typeof sVal === "function" ? sVal.bind(sTarget) : sVal;
            },
          });
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  }) as D1Database;
}

afterEach(() => {
  setTestOtpDeliveryHook(null);
  vi.restoreAllMocks();
});

describe("V12 M0-T005 security hardening", () => {
  it("C1: fails closed on D1 errors in verifyHumanSession and authorize, restricting no-such-table fallback to explicit local test ENV and using deterministic ORDER BY", async () => {
    const { store, org } = await createStudio("T005 C1 FailClosed");
    const member = await store.createHumanUser({ displayName: "T005 Member" });
    const stub = organizationStub(org.id);
    const added = await stub.upsertHumanMember({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      targetUserId: member.id,
      role: "member",
    });
    expect(added.decision).toBe("ALLOW");

    const ownerSess = await stub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    expect(ownerSess.decision).toBe("ALLOW");
    const ownerCred = ownerSess.token!;

    const room = await store.createRoom(org.id, { name: "T005 Room", departmentId: null });

    await runInDurableObject(stub, async (instance: OrganizationDO) => {
      const holder = instance as unknown as {
        env: { DB: D1Database; ENV?: string; W7_TEAM_RBAC_V2_ENABLED?: string };
      };
      const origEnv = holder.env;
      const origDb = origEnv.DB;
      try {
        // 1. TOTP D1 error with unset ENV (defaults to deployed) -> DENY TOTP_CHECK_FAILED
        holder.env = {
          ...origEnv,
          ENV: undefined,
          DB: wrapDbWithFault(origDb, (sql) =>
            sql.includes("human_totp_factors") ? new Error("D1_ERROR: database is locked") : null,
          ),
        };
        expect(
          await instance.verifyHumanSession({ orgId: org.id, token: ownerCred }),
        ).toMatchObject({ decision: "DENY", reason: "TOTP_CHECK_FAILED" });

        // 2. TOTP no-such-table with unset ENV -> DENY TOTP_CHECK_FAILED (never fail-open!)
        holder.env = {
          ...origEnv,
          ENV: "",
          DB: wrapDbWithFault(origDb, (sql) =>
            sql.includes("human_totp_factors")
              ? new Error("SQLITE_ERROR: no such table: human_totp_factors")
              : null,
          ),
        };
        expect(
          await instance.verifyHumanSession({ orgId: org.id, token: ownerCred }),
        ).toMatchObject({ decision: "DENY", reason: "TOTP_CHECK_FAILED" });

        // 3. TOTP with ENV="test": no-such-table allowed, real D1 error still denied
        holder.env = {
          ...origEnv,
          ENV: "test",
          DB: wrapDbWithFault(origDb, (sql) =>
            sql.includes("human_totp_factors")
              ? new Error("SQLITE_ERROR: no such table: human_totp_factors")
              : null,
          ),
        };
        expect(
          await instance.verifyHumanSession({ orgId: org.id, token: ownerCred }),
        ).toMatchObject({ decision: "ALLOW" });

        holder.env = {
          ...origEnv,
          ENV: "test",
          DB: wrapDbWithFault(origDb, (sql) =>
            sql.includes("human_totp_factors") ? new Error("D1_ERROR: query timeout") : null,
          ),
        };
        expect(
          await instance.verifyHumanSession({ orgId: org.id, token: ownerCred }),
        ).toMatchObject({ decision: "DENY", reason: "TOTP_CHECK_FAILED" });

        // 4. W7 RBAC v2 D1 error & no-such-table with unset ENV -> DENY RBAC_CHECK_FAILED
        const observedSql: string[] = [];
        holder.env = {
          ...origEnv,
          ENV: undefined,
          W7_TEAM_RBAC_V2_ENABLED: "1",
          DB: wrapDbWithFault(
            origDb,
            (sql) =>
              sql.includes("w7_org_role_bindings") ? new Error("D1_ERROR: internal failure") : null,
            observedSql,
          ),
        };
        expect(
          await instance.authorize({
            orgId: org.id,
            actorType: "human",
            actorId: member.id,
            action: "room.read",
            resourceType: "room",
            resourceId: room.id,
          }),
        ).toMatchObject({ decision: "DENY", reason: "RBAC_CHECK_FAILED" });

        const rbacSql = observedSql.find((s) => s.includes("w7_org_role_bindings")) ?? "";
        expect(rbacSql.replace(/\s+/g, " ")).toContain("ORDER BY updated_at DESC, id ASC");

        holder.env = {
          ...origEnv,
          ENV: "   ",
          W7_TEAM_RBAC_V2_ENABLED: "1",
          DB: wrapDbWithFault(origDb, (sql) =>
            sql.includes("w7_org_role_bindings")
              ? new Error("SQLITE_ERROR: no such table: w7_org_role_bindings")
              : null,
          ),
        };
        expect(
          await instance.authorize({
            orgId: org.id,
            actorType: "human",
            actorId: member.id,
            action: "room.read",
            resourceType: "room",
            resourceId: room.id,
          }),
        ).toMatchObject({ decision: "DENY", reason: "RBAC_CHECK_FAILED" });

        // 5. W7 RBAC v2 with ENV="test" allows no-such-table fallback only
        holder.env = {
          ...origEnv,
          ENV: "test",
          W7_TEAM_RBAC_V2_ENABLED: "1",
          DB: wrapDbWithFault(origDb, (sql) =>
            sql.includes("w7_org_role_bindings")
              ? new Error("SQLITE_ERROR: no such table: w7_org_role_bindings")
              : null,
          ),
        };
        expect(
          await instance.authorize({
            orgId: org.id,
            actorType: "human",
            actorId: member.id,
            action: "room.read",
            resourceType: "room",
            resourceId: room.id,
          }),
        ).toMatchObject({ decision: "ALLOW" });

        // 6. Guest W7 role task room lookup failure -> DENY RBAC_CHECK_FAILED
        const nowIso = new Date().toISOString();
        await origDb
          .prepare(
            `INSERT INTO w7_org_role_bindings (id, org_id, user_id, role, room_scope_json, granted_by, status, created_at, updated_at)
             VALUES (?, ?, ?, 'guest', ?, ?, 'active', ?, ?)`,
          )
          .bind(
            `rb_${crypto.randomUUID().replaceAll("-", "")}`,
            org.id,
            member.id,
            JSON.stringify([room.id]),
            org.createdByUserId,
            nowIso,
            nowIso,
          )
          .run();
        holder.env = {
          ...origEnv,
          ENV: "prod-kumiro",
          W7_TEAM_RBAC_V2_ENABLED: "1",
          DB: wrapDbWithFault(origDb, (sql) =>
            sql.includes("FROM tasks") ? new Error("D1_ERROR: transient io error") : null,
          ),
        };
        expect(
          await instance.authorize({
            orgId: org.id,
            actorType: "human",
            actorId: member.id,
            action: "task.read",
            resourceType: "task",
            resourceId: `task_${"1".repeat(32)}`,
          }),
        ).toMatchObject({ decision: "DENY", reason: "RBAC_CHECK_FAILED" });
      } finally {
        holder.env = origEnv;
      }
    });
  });

  it("C3: w1-rate-limit has no module-level shared pending Promise or WeakMap<D1Database> and caches only plain-data resolved snapshots", async () => {
    const forbiddenToken = ["in", "flight"].join("");
    expect(w1RateLimitSource.toLowerCase()).not.toContain(forbiddenToken);
    expect(w1RateLimitSource).not.toMatch(/WeakMap\s*<\s*D1Database/);
    expect(w1RateLimitSource).not.toMatch(/interface\s+PolicySnapshotCacheState\s*\{[^}]*Promise/);

    clearRateLimitPolicyCache();
    let policyQueries = 0;
    const delayedDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!sql.includes("FROM rate_limit_policies")) return stmt;
            policyQueries += 1;
            return new Proxy(stmt, {
              get(sTarget, sProp, sReceiver) {
                if (sProp === "bind") {
                  return (...args: unknown[]) => {
                    const bound = sTarget.bind(...args);
                    return new Proxy(bound, {
                      get(bTarget, bProp, bReceiver) {
                        if (bProp === "all") {
                          return async <T>() => {
                            await new Promise((r) => setTimeout(r, 20));
                            return bTarget.all<T>();
                          };
                        }
                        const bVal = Reflect.get(bTarget, bProp, bReceiver);
                        return typeof bVal === "function" ? bVal.bind(bTarget) : bVal;
                      },
                    });
                  };
                }
                const sVal = Reflect.get(sTarget, sProp, sReceiver);
                return typeof sVal === "function" ? sVal.bind(sTarget) : sVal;
              },
            });
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as D1Database;

    const rlEnvA = {
      V9_EDGE_PERF_ENABLED: "1",
      ENV: "test",
      D1_DATABASE_NAME: "t005-c3-db-a",
      RL_IP_60S: { limit: async () => ({ success: true }) },
    };

    // 8 concurrent cold-cache requests must NOT share a pending D1 Promise.
    const burst = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        consumeRateLimit(delayedDb, { scopeType: "ip", scopeId: `t005_ip_${idx}` }, rlEnvA),
      ),
    );
    expect(burst.every((r) => r.allowed)).toBe(true);
    expect(policyQueries).toBe(8);

    // Subsequent call hits resolved plain-data snapshot with 0 additional D1 queries.
    const cached = await consumeRateLimit(
      delayedDb,
      { scopeType: "ip", scopeId: "t005_ip_cached" },
      rlEnvA,
    );
    expect(cached.allowed).toBe(true);
    expect(policyQueries).toBe(8);

    // Distinct ENV/DB key does not reuse another namespace's snapshot.
    const rlEnvB = { ...rlEnvA, D1_DATABASE_NAME: "t005-c3-db-b" };
    await consumeRateLimit(delayedDb, { scopeType: "ip", scopeId: "t005_ip_b" }, rlEnvB);
    expect(policyQueries).toBe(9);
  });

  it("H3: rejects kmr_at_, kmr_bot_, kmr_oa_, and DPoP tokens with 403 on /human-sessions/cookie and /me/2fa/totp/*", async () => {
    const { org } = await createStudio("T005 H3 Scope");
    const oauthAccess = await generateGatewayToken("oauth_access");
    const botPat = await generateGatewayToken("bot_pat");
    const nowIso = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO gateway_tokens (
           id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
           scopes_json, name, created_at, created_by_user_id
         ) VALUES (?, ?, 'human', ?, 'oauth_access', ?, ?, '["org.manage","room.read"]', 'T005 OAuth', ?, ?)`,
      ).bind(
        `tok_${"1".repeat(32)}`,
        org.id,
        org.createdByUserId,
        oauthAccess.prefix,
        oauthAccess.hash,
        nowIso,
        org.createdByUserId,
      ),
      env.DB.prepare(
        `INSERT INTO gateway_tokens (
           id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
           scopes_json, name, created_at, created_by_user_id
         ) VALUES (?, ?, 'human', ?, 'bot_pat', ?, ?, '["org.manage","room.read"]', 'T005 Bot', ?, ?)`,
      ).bind(
        `tok_${"2".repeat(32)}`,
        org.id,
        org.createdByUserId,
        botPat.prefix,
        botPat.hash,
        nowIso,
        org.createdByUserId,
      ),
    ]);

    const syntheticOa = ["kmr", "oa", "a".repeat(64)].join("_");
    const syntheticEtt = ["kmr", "ett", "b".repeat(48)].join("_");
    const disallowedHeaders = [
      bearer(oauthAccess.raw),
      bearer(botPat.raw),
      bearer(syntheticOa),
      ["DPoP", syntheticEtt].join(" "),
    ];

    const targets: Array<{ method: string; path: string; body?: string }> = [
      { method: "POST", path: `/orgs/${org.id}/human-sessions/cookie` },
      { method: "GET", path: `/orgs/${org.id}/human-sessions/cookie` },
      { method: "POST", path: `/orgs/${org.id}/human-sessions/cookie/logout` },
      { method: "POST", path: "/me/2fa/totp/setup" },
      { method: "POST", path: "/me/2fa/totp/verify", body: JSON.stringify({ code: "123456" }) },
      { method: "GET", path: "/me/2fa/totp/status" },
      { method: "POST", path: "/me/2fa/totp/disable", body: JSON.stringify({ code: "123456" }) },
    ];

    const onEnv = makeEnv();
    for (const authVal of disallowedHeaders) {
      for (const target of targets) {
        const res = await worker.fetch(
          new Request(`https://api.example.test${target.path}`, {
            method: target.method,
            headers: {
              authorization: authVal,
              ...(target.body ? { "content-type": "application/json" } : {}),
            },
            body: target.body,
          }),
          onEnv,
          ctx,
        );
        expect(res.status, `${target.method} ${target.path}`).toBe(403);
        const payload = (await res.json()) as { error?: { code?: string } };
        expect(payload.error?.code).toBe("HUMAN_SESSION_REQUIRED");
        expect(res.headers.getSetCookie?.() ?? []).toEqual([]);
      }
    }

    // Genuine TOTP-pending hum_ session is blocked on /human-sessions/cookie without code (401 TOTP_REQUIRED),
    // can still complete /me/2fa/totp/status + /me/2fa/totp/verify, and can then mint a cookie session.
    const bootstrap = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const setupRes = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/setup", {
        method: "POST",
        headers: {
          authorization: bearer(bootstrap.token!),
          "cf-connecting-ip": "198.51.100.170",
        },
      }),
      onEnv,
      ctx,
    );
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as { secret_base32: string };
    const nowSec = Math.floor(Date.now() / 1000);
    const activateCode = await generateTotpCode(base32Decode(setup.secret_base32), nowSec - 30);
    const activateRes = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: bearer(bootstrap.token!),
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.171",
        },
        body: JSON.stringify({ code: activateCode }),
      }),
      onEnv,
      ctx,
    );
    expect(activateRes.status).toBe(200);

    const pendingSess = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const pendingCookie = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: {
          authorization: bearer(pendingSess.token!),
          "cf-connecting-ip": "198.51.100.172",
        },
      }),
      onEnv,
      ctx,
    );
    expect(pendingCookie.status).toBe(401);
    expect(((await pendingCookie.json()) as { error?: { code?: string } }).error?.code).toBe(
      "TOTP_REQUIRED",
    );

    const pendingStatus = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/status", {
        headers: { authorization: bearer(pendingSess.token!) },
      }),
      onEnv,
      ctx,
    );
    expect(pendingStatus.status).toBe(200);

    const curCode = await generateTotpCode(base32Decode(setup.secret_base32), nowSec);
    const pendingVerify = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: bearer(pendingSess.token!),
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.173",
        },
        body: JSON.stringify({ code: curCode }),
      }),
      onEnv,
      ctx,
    );
    expect(pendingVerify.status).toBe(200);

    const verifiedCookie = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: {
          authorization: bearer(pendingSess.token!),
          "cf-connecting-ip": "198.51.100.174",
        },
      }),
      onEnv,
      ctx,
    );
    expect(verifiedCookie.status).toBe(200);
  });

  it("H7a: concurrent TOTP wrong-code burst claims slots atomically before verify and locks out strictly after 5 failures (blocking attempt 6+ pre-verify)", async () => {
    const { org } = await createStudio("T005 H7a TOTP Burst");
    const sess = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const humCred = sess.token!;
    const onEnv = makeEnv();

    const setupRes = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/setup", {
        method: "POST",
        headers: { authorization: bearer(humCred), "cf-connecting-ip": "198.51.100.10" },
      }),
      onEnv,
      ctx,
    );
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as { secret_base32: string };
    const nowSec = Math.floor(Date.now() / 1000);
    const prevCode = await generateTotpCode(base32Decode(setup.secret_base32), nowSec - 30);
    const curCode = await generateTotpCode(base32Decode(setup.secret_base32), nowSec);
    const nextCode = await generateTotpCode(base32Decode(setup.secret_base32), nowSec + 30);

    const activateRes = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: bearer(humCred),
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.11",
        },
        body: JSON.stringify({ code: prevCode }),
      }),
      onEnv,
      ctx,
    );
    expect(activateRes.status).toBe(200);

    const wrongCode = ["000000", "111111", "222222", "333333"].find(
      (c) => c !== prevCode && c !== curCode && c !== nextCode,
    )!;

    const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");
    const burst = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        worker.fetch(
          new Request("https://api.example.test/me/2fa/totp/verify", {
            method: "POST",
            headers: {
              authorization: bearer(humCred),
              "content-type": "application/json",
              "cf-connecting-ip": `198.51.100.${20 + idx}`,
            },
            body: JSON.stringify({ code: wrongCode }),
          }),
          onEnv,
          ctx,
        ),
      ),
    );
    const statuses = burst.map((r) => r.status);
    // TOTP_MAX_FAILURES = 5: attempts 1..4 return 401, attempt 5 triggers lockout (429), attempts 6..12 rejected pre-verify (429).
    expect(statuses.filter((s) => s === 401)).toHaveLength(4);
    expect(statuses.filter((s) => s === 429)).toHaveLength(8);
    expect(decryptSpy).toHaveBeenCalledTimes(5);

    const row = await env.DB.prepare(
      `SELECT hits FROM rate_limit_events WHERE window_key = 'totp_lockout_v1' AND scope_type = 'token' AND scope_id = ?`,
    )
      .bind(`totp_user:${org.createdByUserId}`)
      .first<{ hits: number }>();
    expect(row?.hits).toBe(5);

    // Valid code is also rejected pre-verify (429 TOTP_LOCKED) without decrypting or incrementing hits.
    const validWhileLocked = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: bearer(humCred),
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.99",
        },
        body: JSON.stringify({ code: curCode }),
      }),
      onEnv,
      ctx,
    );
    expect(validWhileLocked.status).toBe(429);
    expect(decryptSpy).toHaveBeenCalledTimes(5);
  });

  it("H7f: 403 CSRF_INVALID preserves session cookie and enforces Origin/Referer === WEB_ORIGIN on cookie mutations only", async () => {
    const { org } = await createStudio("T005 H7f CSRF");
    const sess = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const humCred = sess.token!;
    const onEnv = makeEnv({ WEB_ORIGIN, ENV: "test" });

    // Mint cookie session using bearer header (no Origin required on bearer-only request).
    const issueRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: bearer(humCred), "cf-connecting-ip": "198.51.100.120" },
      }),
      onEnv,
      ctx,
    );
    expect(issueRes.status).toBe(200);
    const { csrf_token: csrfVal } = (await issueRes.json()) as { csrf_token: string };
    const sessionCookie = extractSetCookieVal(issueRes, "__Host-kumiro_session");
    const cookieHeader = `__Host-kumiro_session=${sessionCookie}; __Host-kumiro_csrf=${csrfVal}`;

    // 1. Missing CSRF header -> 403 CSRF_INVALID and NO Set-Cookie clearing header.
    const noCsrf = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie/logout`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          origin: WEB_ORIGIN,
          "cf-connecting-ip": "198.51.100.121",
        },
      }),
      onEnv,
      ctx,
    );
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.headers.getSetCookie?.() ?? []).toEqual([]);

    // 2. Absent Origin & Referer on cookie logout -> 403 CSRF_INVALID and NO Set-Cookie clearing.
    const absentOriginLogout = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie/logout`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "x-csrf-token": csrfVal,
          "cf-connecting-ip": "198.51.100.122",
        },
      }),
      onEnv,
      ctx,
    );
    expect(absentOriginLogout.status).toBe(403);
    expect(absentOriginLogout.headers.getSetCookie?.() ?? []).toEqual([]);

    // Session cookie is still alive after failed CSRF attempts.
    const stillAlive = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie`, {
        headers: { cookie: `__Host-kumiro_session=${sessionCookie}` },
      }),
      onEnv,
      ctx,
    );
    expect(stillAlive.status).toBe(200);

    // 3. Absent Origin on cookie-authenticated /me/2fa/totp/setup -> 403 CSRF_INVALID; matching Referer -> 200.
    const absentOriginSetup = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/setup", {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "x-csrf-token": csrfVal,
          "cf-connecting-ip": "198.51.100.123",
        },
      }),
      onEnv,
      ctx,
    );
    expect(absentOriginSetup.status).toBe(403);
    expect(absentOriginSetup.headers.getSetCookie?.() ?? []).toEqual([]);

    const refererSetup = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/setup", {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "x-csrf-token": csrfVal,
          referer: `${WEB_ORIGIN}/app/settings`,
          "cf-connecting-ip": "198.51.100.124",
        },
      }),
      onEnv,
      ctx,
    );
    expect(refererSetup.status).toBe(200);

    // 4. Matching Origin + valid CSRF logs out cleanly and clears cookies.
    const okLogout = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie/logout`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "x-csrf-token": csrfVal,
          origin: WEB_ORIGIN,
          "cf-connecting-ip": "198.51.100.125",
        },
      }),
      onEnv,
      ctx,
    );
    expect(okLogout.status).toBe(200);
    expect((okLogout.headers.getSetCookie?.() ?? []).some((c) => c.includes("Max-Age=0"))).toBe(
      true,
    );

    // 5. OAuth /auth/logout with mismatched Origin preserves kumiro_human_session cookie.
    const oauthApp = new Hono<{ Bindings: Env; Variables: { requestId: string } }>();
    registerOAuthRoutes(oauthApp);
    const evilLogout = await oauthApp.request(
      "/auth/logout",
      {
        method: "POST",
        headers: {
          cookie: `kumiro_human_session=${encodeURIComponent(`${org.id}.${humCred}`)}`,
          origin: "https://evil.example.invalid",
          "cf-connecting-ip": "198.51.100.126",
        },
      },
      onEnv,
    );
    expect(evilLogout.status).toBe(403);
    expect(evilLogout.headers.getSetCookie?.() ?? []).toEqual([]);

    // 6. /auth/switch-workspace rejects __Host- cookie auth with absent Origin, allows bearer-only without Origin.
    // Re-issue a fresh session because okLogout above revoked the prior session family (T019).
    const freshSess = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const freshHum = freshSess.token!;
    const freshCookieRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: bearer(freshHum), "cf-connecting-ip": "198.51.100.129" },
      }),
      onEnv,
      ctx,
    );
    const { csrf_token: freshCsrf } = (await freshCookieRes.json()) as { csrf_token: string };
    const freshCookie = extractSetCookieVal(freshCookieRes, "__Host-kumiro_session");
    const cookieSwitch = await oauthApp.request(
      "/auth/switch-workspace",
      {
        method: "POST",
        headers: {
          cookie: `__Host-kumiro_session=${freshCookie}; __Host-kumiro_csrf=${freshCsrf}`,
          "x-csrf-token": freshCsrf,
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.127",
        },
        body: JSON.stringify({ workspace_id: org.id }),
      },
      onEnv,
    );
    expect(cookieSwitch.status).toBe(403);

    const bearerSwitch = await oauthApp.request(
      "/auth/switch-workspace",
      {
        method: "POST",
        headers: {
          authorization: bearer(freshHum),
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.128",
        },
        body: JSON.stringify({ from_org_id: org.id, workspace_id: org.id }),
      },
      onEnv,
    );
    expect(bearerSwitch.status).toBe(200);
  });

  it("H7c/d/e: defaults isDeployedEnv to true when ENV is unset/blank, returns 413 on oversized bodies (including streaming), and rate-limits remaining OAuth/auth routes", async () => {
    expect(isDeployedEnv(undefined)).toBe(true);
    expect(isDeployedEnv("")).toBe(true);
    expect(isDeployedEnv("   ")).toBe(true);
    expect(isDeployedEnv("prod-kumiro")).toBe(true);
    expect(isDeployedEnv("staging-kumiro")).toBe(true);
    expect(isDeployedEnv("local")).toBe(false);
    expect(isDeployedEnv("test")).toBe(false);
    expect(isDeployedEnv("development")).toBe(false);
    expect(isDeployedEnv("vitest")).toBe(false);

    setTestOtpDeliveryHook(() => {});
    const otpUnsetEnv = makeEnv({
      ENV: "",
      EMAIL_OTP_ENABLED: "1",
      EMAIL_OTP_HMAC_SECRET: OTP_TEST_KEY,
      EMAIL_OTP_WEBHOOK_URL: "",
    });
    const hookBlocked = await worker.fetch(
      new Request("https://api.example.test/auth/email-otp/request", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.140" },
        body: JSON.stringify({ email: "unset-env@example.invalid" }),
      }),
      otpUnsetEnv,
      ctx,
    );
    expect(hookBlocked.status).toBe(503);

    const oversized = JSON.stringify({ email: "big@example.invalid", pad: "x".repeat(20_000) });
    const otpLocalEnv = makeEnv({
      ENV: "test",
      EMAIL_OTP_ENABLED: "1",
      EMAIL_OTP_HMAC_SECRET: OTP_TEST_KEY,
      OAUTH_ENABLED: "1",
      OAUTH_STATE_HMAC_KEY: OAUTH_TEST_KEY,
      WEB_ORIGIN,
    });

    const bigOtpReq = await worker.fetch(
      new Request("https://api.example.test/auth/email-otp/request", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.141" },
        body: oversized,
      }),
      otpLocalEnv,
      ctx,
    );
    expect(bigOtpReq.status).toBe(413);

    // Streaming body without Content-Length header -> 413
    const encodedBig = new TextEncoder().encode(oversized);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encodedBig.subarray(0, 10_000));
        controller.enqueue(encodedBig.subarray(10_000));
        controller.close();
      },
    });
    const streamReq = new Request("https://api.example.test/auth/email-otp/verify", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.142" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const bigStreamRes = await worker.fetch(streamReq, otpLocalEnv, ctx);
    expect(bigStreamRes.status).toBe(413);

    const bigOAuthRes = await worker.fetch(
      new Request("https://api.example.test/oauth/github/session", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: WEB_ORIGIN,
          "cf-connecting-ip": "198.51.100.143",
        },
        body: oversized,
      }),
      otpLocalEnv,
      ctx,
    );
    expect(bigOAuthRes.status).toBe(413);

    const { org } = await createStudio("T005 H7d Body");
    const sess = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const bigTotpRes = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: bearer(sess.token!),
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.144",
        },
        body: oversized,
      }),
      otpLocalEnv,
      ctx,
    );
    expect(bigTotpRes.status).toBe(413);

    // Rate limiting on /oauth/:provider/workspaces (cap 30) and /auth/logout (cap 30).
    let lastWsStatus = 0;
    for (let i = 0; i < 31; i += 1) {
      const r = await worker.fetch(
        new Request("https://api.example.test/oauth/github/workspaces", {
          headers: { "cf-connecting-ip": "198.51.100.150" },
        }),
        otpLocalEnv,
        ctx,
      );
      lastWsStatus = r.status;
    }
    expect(lastWsStatus).toBe(429);

    let lastLogoutStatus = 0;
    for (let i = 0; i < 31; i += 1) {
      const r = await worker.fetch(
        new Request("https://api.example.test/auth/logout", {
          method: "POST",
          headers: { "cf-connecting-ip": "198.51.100.151" },
        }),
        otpLocalEnv,
        ctx,
      );
      lastLogoutStatus = r.status;
    }
    expect(lastLogoutStatus).toBe(429);
  });

  it("H7b: enabling TOTP revokes all other human_sessions and human_cookie_sessions, bumps revocation timestamp, and closes open WS for revoked sessions", async () => {
    const { store, org } = await createStudio("T005 H7b Revoke");
    const otherOrg = await store.createOrganization({
      name: "T005 H7b Second Org",
      createdByUserId: org.createdByUserId,
    });
    const room = await store.createRoom(org.id, { name: "T005 WS Room", departmentId: null });
    const stub = organizationStub(org.id);

    const currentSess = await stub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const otherSess = await stub.issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const crossOrgSess = await organizationStub(otherOrg.id).issueHumanSession({
      orgId: otherOrg.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    expect(currentSess.decision).toBe("ALLOW");
    expect(otherSess.decision).toBe("ALLOW");
    expect(crossOrgSess.decision).toBe("ALLOW");

    const onEnv = makeEnv();
    const cookieIssue = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: bearer(otherSess.token!), "cf-connecting-ip": "198.51.100.160" },
      }),
      onEnv,
      ctx,
    );
    expect(cookieIssue.status).toBe(200);
    const otherCookie = extractSetCookieVal(cookieIssue, "__Host-kumiro_session");

    // Open a live room WS authenticated with otherSess.
    const wsRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/rooms/${room.id}/socket`, {
        headers: { upgrade: "WebSocket" },
      }),
      onEnv,
      ctx,
    );
    expect(wsRes.status).toBe(101);
    const socket = wsRes.webSocket!;
    socket.accept();
    const messages: Array<{ type: string }> = [];
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener("close", (ev) => resolve((ev as CloseEvent).code));
    });
    socket.addEventListener("message", (ev) => {
      messages.push(JSON.parse(String(ev.data)) as { type: string });
    });
    socket.send(
      JSON.stringify({
        v: 1,
        type: "session.hello",
        last_seen_seq: 0,
        data: { actor_type: "human", token: otherSess.token! },
      }),
    );
    await vi.waitFor(() => expect(messages.some((m) => m.type === "session.ready")).toBe(true));

    // Setup and activate TOTP using currentSess.
    const setupRes = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/setup", {
        method: "POST",
        headers: {
          authorization: bearer(currentSess.token!),
          "cf-connecting-ip": "198.51.100.161",
        },
      }),
      onEnv,
      ctx,
    );
    expect(setupRes.status).toBe(200);
    const setup = (await setupRes.json()) as { secret_base32: string };
    const code = await generateTotpCode(
      base32Decode(setup.secret_base32),
      Math.floor(Date.now() / 1000),
    );
    const verifyRes = await worker.fetch(
      new Request("https://api.example.test/me/2fa/totp/verify", {
        method: "POST",
        headers: {
          authorization: bearer(currentSess.token!),
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.162",
        },
        body: JSON.stringify({ code }),
      }),
      onEnv,
      ctx,
    );
    expect(verifyRes.status).toBe(200);

    // Current session stays valid; other bearer, cross-org bearer, and other cookie are revoked.
    expect(
      (await stub.verifyHumanSession({ orgId: org.id, token: currentSess.token! })).decision,
    ).toBe("ALLOW");
    expect(
      (await stub.verifyHumanSession({ orgId: org.id, token: otherSess.token! })).decision,
    ).toBe("DENY");
    expect(
      (
        await organizationStub(otherOrg.id).verifyHumanSession({
          orgId: otherOrg.id,
          token: crossOrgSess.token!,
        })
      ).decision,
    ).toBe("DENY");
    const cookieCheck = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie`, {
        headers: { cookie: `__Host-kumiro_session=${otherCookie}` },
      }),
      onEnv,
      ctx,
    );
    expect(cookieCheck.status).toBe(401);

    // Open WS for otherSess receives session.revoked and closes with 4001.
    await vi.waitFor(() => expect(messages.some((m) => m.type === "session.revoked")).toBe(true));
    expect(await closed).toBe(4001);

    // Even if D1 revoked_at were stale/null, bumped revocation timestamp rejects otherSess while allowing currentSess.
    await env.DB.prepare(`UPDATE human_sessions SET revoked_at = NULL WHERE id = ?`)
      .bind(otherSess.sessionId!)
      .run();
    expect(
      (
        await stub.humanSessionOpen({
          orgId: org.id,
          sessionId: otherSess.sessionId!,
          userId: org.createdByUserId,
        })
      ).decision,
    ).toBe("DENY");
    expect(
      (
        await stub.humanSessionOpen({
          orgId: org.id,
          sessionId: currentSess.sessionId!,
          userId: org.createdByUserId,
        })
      ).decision,
    ).toBe("ALLOW");
  });

  it("Gate E H1: verifyHumanSession exposes totpVerified and switchWorkspace never copies TOTP from pre-TOTP sessions or keeps sessions when source is revoked", async () => {
    const { store, org: orgA } = await createStudio("GateE H1 OrgA");
    const orgB = await store.createOrganization({
      name: "GateE H1 OrgB",
      createdByUserId: orgA.createdByUserId,
    });
    const stubA = organizationStub(orgA.id);
    const stubB = organizationStub(orgB.id);
    const preTotp = await stubA.issueHumanSession({
      orgId: orgA.id,
      actorType: "human",
      actorId: orgA.createdByUserId,
      ttlSeconds: 3600,
    });
    expect(preTotp.decision).toBe("ALLOW");
    const initialVerify = await stubA.verifyHumanSession({
      orgId: orgA.id,
      token: preTotp.token!,
    });
    expect(initialVerify).toMatchObject({ decision: "ALLOW", totpVerified: false });

    // Subcase 1: TOTP becomes active in D1 right after initial verify of pre-TOTP session ->
    // markHumanSessionTotpVerified is NOT called, new session in orgB is revoked, and 401 is returned.
    let markCalls = 0;
    let verifyCount = 0;
    let mintedInB: string | null = null;
    const nowIso = new Date().toISOString();
    const wrapOrgNs = (hooks: {
      onAfterFirstVerifyA?: () => Promise<void>;
      onAfterIssueB?: (sessionId: string) => Promise<void>;
    }) =>
      new Proxy(env.ORGANIZATION, {
        get(target, prop, receiver) {
          if (prop === "getByName") {
            return (name: string) => {
              const real = target.getByName(name);
              return new Proxy(real, {
                get(sTarget, sProp) {
                  if (name === `org:${orgA.id}` && sProp === "verifyHumanSession") {
                    return async (cmd: { orgId: string; token: string }) => {
                      verifyCount += 1;
                      const res = await sTarget.verifyHumanSession(cmd);
                      if (verifyCount === 1 && hooks.onAfterFirstVerifyA) {
                        await hooks.onAfterFirstVerifyA();
                      }
                      return res;
                    };
                  }
                  if (name === `org:${orgB.id}` && sProp === "issueHumanSession") {
                    return async (cmd: Parameters<typeof sTarget.issueHumanSession>[0]) => {
                      const res = await sTarget.issueHumanSession(cmd);
                      if (res.sessionId) {
                        mintedInB = res.sessionId;
                        if (hooks.onAfterIssueB) await hooks.onAfterIssueB(res.sessionId);
                      }
                      return res;
                    };
                  }
                  if (name === `org:${orgB.id}` && sProp === "markHumanSessionTotpVerified") {
                    return async (
                      cmd: Parameters<typeof sTarget.markHumanSessionTotpVerified>[0],
                    ) => {
                      markCalls += 1;
                      return sTarget.markHumanSessionTotpVerified(cmd);
                    };
                  }
                  if (name === `org:${orgB.id}` && sProp === "revokeHumanSessionToken") {
                    return async (cmd: Parameters<typeof sTarget.revokeHumanSessionToken>[0]) =>
                      sTarget.revokeHumanSessionToken(cmd);
                  }
                  if (sProp === "then") return undefined;
                  return Reflect.get(sTarget, sProp, sTarget);
                },
              });
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });

    const raceEnv = makeEnv({
      ORGANIZATION: wrapOrgNs({
        onAfterFirstVerifyA: async () => {
          await env.DB.prepare(
            `INSERT INTO human_totp_factors (user_id, secret_enc, recovery_codes_hash_json, status, verified_at, created_at, updated_at)
             VALUES (?, ?, '[]', 'active', ?, ?, ?)`,
          )
            .bind(orgA.createdByUserId, "totp:enc:v1:placeholder", nowIso, nowIso, nowIso)
            .run();
        },
      }),
    });
    const raceRes = await worker.fetch(
      new Request("https://api.example.test/auth/switch-workspace", {
        method: "POST",
        headers: {
          authorization: bearer(preTotp.token!),
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.180",
        },
        body: JSON.stringify({ from_org_id: orgA.id, workspace_id: orgB.id }),
      }),
      raceEnv,
      ctx,
    );
    expect(raceRes.status).toBe(401);
    expect(((await raceRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      "SESSION_INVALID",
    );
    expect(raceRes.headers.get("set-cookie")).toBeNull();
    expect(markCalls).toBe(0);
    expect(mintedInB).toBeTruthy();
    const revokedRaceRow = await env.DB.prepare(
      `SELECT revoked_at FROM human_sessions WHERE id = ?`,
    )
      .bind(mintedInB!)
      .first<{ revoked_at: string | null }>();
    expect(revokedRaceRow?.revoked_at).toBeTruthy();

    // Subcase 2: Verified TOTP session switches cleanly and carries totpVerified=true to orgB.
    await stubA.markHumanSessionTotpVerified({
      orgId: orgA.id,
      sessionId: preTotp.sessionId!,
      userId: orgA.createdByUserId,
    });
    expect(await stubA.verifyHumanSession({ orgId: orgA.id, token: preTotp.token! })).toMatchObject(
      { decision: "ALLOW", totpVerified: true },
    );
    verifyCount = 0;
    markCalls = 0;
    const okSwitchEnv = makeEnv({ ORGANIZATION: wrapOrgNs({}) });
    const okRes = await worker.fetch(
      new Request("https://api.example.test/auth/switch-workspace", {
        method: "POST",
        headers: {
          authorization: bearer(preTotp.token!),
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.181",
        },
        body: JSON.stringify({ from_org_id: orgA.id, workspace_id: orgB.id }),
      }),
      okSwitchEnv,
      ctx,
    );
    expect(okRes.status).toBe(200);
    expect(markCalls).toBe(1);
    const okBody = (await okRes.json()) as { token: string };
    expect(await stubB.verifyHumanSession({ orgId: orgB.id, token: okBody.token })).toMatchObject({
      decision: "ALLOW",
      totpVerified: true,
    });

    // Subcase 3: If S_old is revoked after issueHumanSession, switchWorkspace revokes S_new and returns 401.
    // Issue a fresh verified session because Subcase 2 revoked preTotp on switch (T019).
    const preRevoke = await stubA.issueHumanSession({
      orgId: orgA.id,
      actorType: "human",
      actorId: orgA.createdByUserId,
      ttlSeconds: 3600,
    });
    await stubA.markHumanSessionTotpVerified({
      orgId: orgA.id,
      sessionId: preRevoke.sessionId!,
      userId: orgA.createdByUserId,
    });
    verifyCount = 0;
    markCalls = 0;
    mintedInB = null;
    const revokeRaceEnv = makeEnv({
      ORGANIZATION: wrapOrgNs({
        onAfterIssueB: async () => {
          await env.DB.prepare(`UPDATE human_sessions SET revoked_at = ? WHERE id = ?`)
            .bind(new Date().toISOString(), preRevoke.sessionId!)
            .run();
        },
      }),
    });
    const revokeRes = await worker.fetch(
      new Request("https://api.example.test/auth/switch-workspace", {
        method: "POST",
        headers: {
          authorization: bearer(preRevoke.token!),
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.182",
        },
        body: JSON.stringify({ from_org_id: orgA.id, workspace_id: orgB.id }),
      }),
      revokeRaceEnv,
      ctx,
    );
    expect(revokeRes.status).toBe(401);
    expect(markCalls).toBe(0);
    expect(revokeRes.headers.get("set-cookie")).toBeNull();
    const revokedRow = await env.DB.prepare(`SELECT revoked_at FROM human_sessions WHERE id = ?`)
      .bind(mintedInB!)
      .first<{ revoked_at: string | null }>();
    expect(revokedRow?.revoked_at).toBeTruthy();
  });

  it("Gate E H2: verifyCookieMutationOrigin fails closed when both ENV and WEB_ORIGIN are unset or blank and Origin/Referer are absent", () => {
    expect(verifyCookieMutationOrigin({} as Env, {})).toBe(false);
    expect(verifyCookieMutationOrigin({ ENV: "", WEB_ORIGIN: "" } as unknown as Env, {})).toBe(
      false,
    );
    expect(verifyCookieMutationOrigin({ ENV: "   ", WEB_ORIGIN: "  " } as unknown as Env, {})).toBe(
      false,
    );
    expect(verifyCookieMutationOrigin({ ENV: "prod-kumiro" } as unknown as Env, {})).toBe(false);
    expect(verifyCookieMutationOrigin({ ENV: "dev" } as unknown as Env, {})).toBe(false);
    expect(verifyCookieMutationOrigin({ ENV: "test" } as unknown as Env, {})).toBe(true);
    expect(verifyCookieMutationOrigin({ ENV: "local" } as unknown as Env, {})).toBe(true);
  });

  it("Gate E M1/L1/L2: stale anchorIso release does not unlock newer lockout row, lowercase gateway/DPoP auth is rejected, and x-kumiro-csrf works on cookie logout", async () => {
    const { org } = await createStudio("GateE M1 L1 L2");
    const t0 = Date.parse("2026-12-17T15:00:00.000Z");
    const first = await claimTotpAttempt(env.DB, org.createdByUserId, t0);
    expect(first.claimed).toBe(true);
    if (!first.claimed) throw new Error("expected first claim");

    let lastAnchor = first.anchorIso;
    for (let i = 1; i < 5; i += 1) {
      const next = await claimTotpAttempt(env.DB, org.createdByUserId, t0 + i * 1000);
      expect(next.claimed).toBe(true);
      if (next.claimed) lastAnchor = next.anchorIso;
    }

    // Stale anchorIso must not decrement hits or clear lockout.
    await releaseTotpAttemptSlot(env.DB, org.createdByUserId, first.anchorIso);
    const lockedRow = await env.DB.prepare(
      `SELECT hits, blocked_hits FROM rate_limit_events WHERE window_key = 'totp_lockout_v1' AND scope_type = 'token' AND scope_id = ?`,
    )
      .bind(`totp_user:${org.createdByUserId}`)
      .first<{ hits: number; blocked_hits: number }>();
    expect(lockedRow).toEqual({ hits: 5, blocked_hits: 1 });
    expect((await claimTotpAttempt(env.DB, org.createdByUserId, t0 + 6000)).claimed).toBe(false);

    // Matching anchorIso decrements the slot.
    await releaseTotpAttemptSlot(env.DB, org.createdByUserId, lastAnchor);
    const releasedRow = await env.DB.prepare(
      `SELECT hits, blocked_hits FROM rate_limit_events WHERE window_key = 'totp_lockout_v1' AND scope_type = 'token' AND scope_id = ?`,
    )
      .bind(`totp_user:${org.createdByUserId}`)
      .first<{ hits: number; blocked_hits: number }>();
    expect(releasedRow).toEqual({ hits: 4, blocked_hits: 0 });

    // L1: case-insensitive Bearer / DPoP gateway credentials are rejected with 403 HUMAN_SESSION_REQUIRED.
    const onEnv = makeEnv({ ENV: "test", WEB_ORIGIN });
    for (const authHeader of [
      ["bearer", ["kmr", "at", "c".repeat(64)].join("_")].join(" "),
      ["dpop", ["kmr", "ett", "d".repeat(48)].join("_")].join(" "),
    ]) {
      const res = await worker.fetch(
        new Request("https://api.example.test/me/2fa/totp/status", {
          headers: { authorization: authHeader },
        }),
        onEnv,
        ctx,
      );
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe(
        "HUMAN_SESSION_REQUIRED",
      );
    }

    // L2: x-kumiro-csrf header is accepted on /human-sessions/cookie/logout.
    const sess = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });
    const issuedCookie = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie`, {
        method: "POST",
        headers: { authorization: bearer(sess.token!), "cf-connecting-ip": "198.51.100.185" },
      }),
      onEnv,
      ctx,
    );
    expect(issuedCookie.status).toBe(200);
    const { csrf_token: csrfVal } = (await issuedCookie.json()) as { csrf_token: string };
    const sessionCookie = extractSetCookieVal(issuedCookie, "__Host-kumiro_session");
    const logoutRes = await worker.fetch(
      new Request(`https://api.example.test/orgs/${org.id}/human-sessions/cookie/logout`, {
        method: "POST",
        headers: {
          cookie: `__Host-kumiro_session=${sessionCookie}; __Host-kumiro_csrf=${csrfVal}`,
          "x-kumiro-csrf": csrfVal,
          origin: WEB_ORIGIN,
          "cf-connecting-ip": "198.51.100.186",
        },
      }),
      onEnv,
      ctx,
    );
    expect(logoutRes.status).toBe(200);
  });

  it("Gate E M3: email-otp/verify 503 TOTP_CHECK_FAILED returns no Set-Cookie and inserts no human_sessions row", async () => {
    const { org } = await createStudio("GateE M3 EmailOTP");
    const email = "gate-e-m3@example.invalid";
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO email_verified_identities (email, user_id, verified_at, last_login_at) VALUES (?, ?, ?, ?)`,
    )
      .bind(email, org.createdByUserId, nowIso, nowIso)
      .run();

    let capturedCode = "";
    let capturedChallengeId = "";
    setTestOtpDeliveryHook((payload) => {
      capturedCode = payload.code;
      capturedChallengeId = payload.challengeId;
    });
    const otpEnv = makeEnv({
      ENV: "test",
      EMAIL_OTP_ENABLED: "1",
      EMAIL_OTP_HMAC_SECRET: OTP_TEST_KEY,
    });
    const reqRes = await worker.fetch(
      new Request("https://api.example.test/auth/email-otp/request", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.190" },
        body: JSON.stringify({ email }),
      }),
      otpEnv,
      ctx,
    );
    expect(reqRes.status).toBe(201);
    expect(capturedCode).toMatch(/^\d{6}$/);

    const faultEnv = makeEnv({
      ENV: "test",
      EMAIL_OTP_ENABLED: "1",
      EMAIL_OTP_HMAC_SECRET: OTP_TEST_KEY,
      DB: wrapDbWithFault(env.DB, (sql) =>
        sql.includes("human_totp_factors") ? new Error("D1_ERROR: transient timeout") : null,
      ),
    });
    const verifyRes = await worker.fetch(
      new Request("https://api.example.test/auth/email-otp/verify", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.191" },
        body: JSON.stringify({
          challenge_id: capturedChallengeId,
          email,
          code: capturedCode,
          workspace_id: org.id,
        }),
      }),
      faultEnv,
      ctx,
    );
    expect(verifyRes.status).toBe(503);
    expect(((await verifyRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      "TOTP_CHECK_FAILED",
    );
    expect(verifyRes.headers.get("set-cookie")).toBeNull();
    expect(verifyRes.headers.getSetCookie?.() ?? []).toEqual([]);

    const sessionCount = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM human_sessions WHERE user_id = ?`,
    )
      .bind(org.createdByUserId)
      .first<{ cnt: number }>();
    expect(sessionCount?.cnt ?? 0).toBe(0);
  });

  it("Gate E M16: getCachedActiveAdminTenantThrottle does not cache D1 errors as null and platformControlCache retains no D1Database", async () => {
    const { org } = await createStudio("GateE M16 Cache");
    const ns = "test:gate-e-m16";
    clearAdminTenantThrottleCache(org.id);

    const t0 = Date.parse("2026-12-17T15:10:00.000Z");
    const expiresAt = new Date(t0 + 60_000).toISOString();
    const updatedAt = new Date(t0).toISOString();
    let shouldFail = true;
    let queries = 0;
    const flakyDb = wrapDbWithFault(env.DB, (sql) => {
      if (sql.includes("v9_admin_tenant_throttles")) {
        queries += 1;
        if (shouldFail) return new Error("D1_ERROR: unavailable");
      }
      return null;
    });

    // D1 error returns null WITHOUT populating cache.
    expect(await getCachedActiveAdminTenantThrottle(flakyDb, org.id, ns, t0)).toBeNull();
    expect(queries).toBe(1);

    await env.DB.prepare(
      `INSERT INTO v9_admin_tenant_throttles (org_id, max_rpm, reason, expires_at, throttled_by_admin, updated_at)
       VALUES (?, 5, 'abuse', ?, 'ops@example.invalid', ?)`,
    )
      .bind(org.id, expiresAt, updatedAt)
      .run();

    // Next call retries D1 immediately and sees the active throttle.
    shouldFail = false;
    const loaded = await getCachedActiveAdminTenantThrottle(flakyDb, org.id, ns, t0 + 100);
    expect(loaded?.max_rpm).toBe(5);
    expect(queries).toBe(2);

    // After the 5s cache TTL expires, a D1 error retains the still-unexpired throttle fail-closed without extending TTL.
    shouldFail = true;
    const retained1 = await getCachedActiveAdminTenantThrottle(flakyDb, org.id, ns, t0 + 6_000);
    expect(retained1?.max_rpm).toBe(5);
    expect(queries).toBe(3);
    const retained2 = await getCachedActiveAdminTenantThrottle(flakyDb, org.id, ns, t0 + 7_000);
    expect(retained2?.max_rpm).toBe(5);
    expect(queries).toBe(4);

    // Once the throttle itself expires, it is no longer returned.
    expect(await getCachedActiveAdminTenantThrottle(flakyDb, org.id, ns, t0 + 65_000)).toBeNull();

    // platformControlCache does not store D1Database objects and isolates by namespace string.
    expect(platformControlSource).not.toMatch(/db:\s*D1Database;\s*value:\s*Controls/);
    clearPlatformControlCache();
    let ctrlQueries = 0;
    const countingDb = wrapDbWithFault(env.DB, (sql) => {
      if (sql.includes("platform_org_controls")) ctrlQueries += 1;
      return null;
    });
    await controls(countingDb, org.id, { V9_EDGE_PERF_ENABLED: "1", ENV: "ns-a" });
    await controls(countingDb, org.id, { V9_EDGE_PERF_ENABLED: "1", ENV: "ns-a" });
    expect(ctrlQueries).toBe(1);
    await controls(countingDb, org.id, { V9_EDGE_PERF_ENABLED: "1", ENV: "ns-b" });
    expect(ctrlQueries).toBe(2);
    clearPlatformControlCache(org.id);
    await controls(countingDb, org.id, { V9_EDGE_PERF_ENABLED: "1", ENV: "ns-a" });
    expect(ctrlQueries).toBe(3);
  });

  it("Gate E M17/M14/L12: prod-kumiro Access gate protects /v1, /me, /acp when !oauthOnly while exempting public /v1 paths; RoomDO delivery filter & webhook mentions work", async () => {
    const prodClosed = makeEnv({
      ENV: "prod-kumiro",
      OAUTH_ENABLED: "0",
      ACCESS_AUD: "",
      W8_PUBLIC_STATUS_ENABLED: "1",
      W8_DOCS_V2_ENABLED: "1",
      V9_PUBLIC_REPLAY_PLG_ENABLED: "1",
      W3_SHARE_EXPORT_ENABLED: "1",
    });

    for (const [method, path] of [
      ["GET", "/v1/rooms"],
      ["GET", "/v1/status"],
      ["POST", "/v1/invites/accept"],
      ["GET", "/me"],
      ["GET", "/me/2fa/totp/status"],
      ["GET", "/acp"],
      ["GET", "/acp/v1/capabilities"],
    ] as const) {
      const res = await worker.fetch(
        new Request(`https://api.example.test${path}`, { method }),
        prodClosed,
        ctx,
      );
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe(
        "ACCESS_REQUIRED",
      );
    }

    for (const path of [
      "/v1/public/replays/demo",
      "/v1/status/public",
      "/v1/changelog/public",
      "/v1/openapi.json",
      "/v1/shares/tok_demo",
    ]) {
      const res = await worker.fetch(
        new Request(`https://api.example.test${path}`),
        prodClosed,
        ctx,
      );
      const body = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
      expect(body.error?.code, path).not.toBe("ACCESS_REQUIRED");
    }

    // M14: listDeliveries validates employeeId and filters cleanly.
    const { store, org } = await createStudio("GateE RoomDO");
    const room = await store.createRoom(org.id, { name: "GateE Room", departmentId: null });
    const rStub = roomStub(org.id, room.id);
    const badDeliv = await rStub.listDeliveries({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: "not-an-employee",
    });
    expect(badDeliv.decision).toBe("DENY");
    expect(badDeliv.reason).toBe("INVALID_INPUT");

    const okDeliv = await rStub.listDeliveries({
      orgId: org.id,
      roomId: room.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: `emp_${"1".repeat(32)}`,
    });
    expect(okDeliv.decision).toBe("ALLOW");
    expect(okDeliv.deliveries).toEqual([]);

    // L12: postInboundWebhookMessage allows >10 resolved mentions without rejecting as INVALID_INPUT.
    const empIds: string[] = [];
    const joinedAt = new Date().toISOString();
    for (let i = 0; i < 11; i += 1) {
      const emp = await hire(store, org.id, `WebhookBot${i}`);
      await env.DB.prepare(
        `INSERT INTO room_memberships (id, org_id, room_id, employee_id, status, joined_at, left_at)
         VALUES (?, ?, ?, ?, 'active', ?, NULL)`,
      )
        .bind(`rmem_${i.toString(16).padStart(32, "a")}`, org.id, room.id, emp.id, joinedAt)
        .run();
      empIds.push(emp.id);
    }
    const webhookRes = await rStub.postInboundWebhookMessage({
      orgId: org.id,
      roomId: room.id,
      hookId: "hook_gatee_1",
      hookName: "CI",
      createdBy: org.createdByUserId,
      body: `[CI] hello ${empIds.map((id) => `@${id}`).join(" ")}`,
      messagePrefix: "[CI] ",
      mentionsJson: JSON.stringify(empIds),
      idempotencyKey: "gatee-l12-1",
    });
    expect(webhookRes.decision).toBe("ALLOW");
    const resolvedMentions = JSON.parse(String(webhookRes.event?.data.mentions_json)) as string[];
    expect(resolvedMentions).toHaveLength(11);
  });
});
