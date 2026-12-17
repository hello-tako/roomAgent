import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { createId, sha256Hex } from "@ai-company/domain";
import { describe, expect, it, vi } from "vitest";
import { generateGatewayToken } from "../src/gateway-auth";
import { COOKIE_SESSION_NAME, CSRF_COOKIE_NAME, resolveHttpPrincipal } from "../src/http-principal";
import worker from "../src/index";
import { clearPlatformControlCache, controls } from "../src/platform-control";
import {
  type AnalyticsEngineDataset,
  recordHttpRequest,
  recordObservabilityBucket,
} from "../src/telemetry";
import { ULTRA_FLAGS, isUltraFlagEnabled } from "../src/ultra-flags";
import { type CloudflareRateLimitBinding, clearRateLimitPolicyCache } from "../src/w1-rate-limit";
import { agentStub, createStudio, hire, organizationStub, roomStub } from "./helpers";

function createTestExecutionContext(): {
  ctx: ExecutionContext;
  flush: () => Promise<void>;
} {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    async flush() {
      await Promise.allSettled(pending.splice(0, pending.length));
    },
  };
}

describe("Wave N0 Edge Cost & Latency Optimization + True WebSocket Hibernation", () => {
  it("registers V9 feature flags defaulting strictly to '0'", () => {
    expect(ULTRA_FLAGS.V9_EDGE_PERF_ENABLED).toBe("0");
    expect(ULTRA_FLAGS.V9_STREAMING_ENABLED).toBe("0");
    expect(ULTRA_FLAGS.V9_STARTER_AGENT_ENABLED).toBe("0");
    expect(isUltraFlagEnabled({}, "V9_EDGE_PERF_ENABLED")).toBe(false);
    expect(isUltraFlagEnabled({ V9_EDGE_PERF_ENABLED: "0" }, "V9_EDGE_PERF_ENABLED")).toBe(false);
    expect(isUltraFlagEnabled({ V9_EDGE_PERF_ENABLED: "1" }, "V9_EDGE_PERF_ENABLED")).toBe(true);
  });

  it("applies migration 0116 edge performance indexes on hosted_runner_runs and rate_limit_policies", async () => {
    const indexes = await env.DB.prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'index'
         AND name IN (
           'idx_hosted_runner_runs_org_room_period',
           'idx_hosted_runner_runs_org_emp_period',
           'idx_rate_limit_policies_scope_active'
         )`,
    ).all<{ name: string }>();
    const names = new Set((indexes.results ?? []).map((r) => r.name));
    expect(names.has("idx_hosted_runner_runs_org_room_period")).toBe(true);
    expect(names.has("idx_hosted_runner_runs_org_emp_period")).toBe(true);
    expect(names.has("idx_rate_limit_policies_scope_active")).toBe(true);
  });

  it("emits literal 'ping' frames and parses edge-native 'pong' plus legacy JSON pong frames", async () => {
    (globalThis as Record<string, unknown>).__KUMIRO_ORIGINS__ ??= {
      SITE_URL: "https://kumiro.test",
      CONSOLE_URL: "https://console.kumiro.test",
      ADMIN_URL: "https://admin.kumiro.test",
      API_URL: "https://api.kumiro.test",
    };
    const useRoomSocketModulePath = new URL(
      "../../web/src/console/useRoomSocket.ts",
      import.meta.url,
    ).pathname;
    const { buildPingFrame, parseRoomSocketFrame } = (await import(useRoomSocketModulePath)) as {
      buildPingFrame: () => string;
      parseRoomSocketFrame: (
        raw: string,
        roomId: string,
      ) => { kind: string; event?: unknown; reason?: string };
    };
    expect(buildPingFrame()).toBe("ping");
    expect(parseRoomSocketFrame("pong", "r1")).toEqual({ kind: "pong" });
    expect(parseRoomSocketFrame(JSON.stringify({ v: 1, type: "pong" }), "r1")).toEqual({
      kind: "pong",
    });
  });

  it("performs 0 writes to system_request_metrics and rate_limit_events on allowed requests when V9_EDGE_PERF_ENABLED='1' and blocks 429 when RL_* denies", async () => {
    clearRateLimitPolicyCache();
    clearPlatformControlCache();

    const { store, org } = await createStudio("V9 N0 Zero D1 Write Org");
    const room = await store.createRoom(org.id, { name: "Zero D1 Room", departmentId: null });
    const issued = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });

    const dataPoints: Array<{
      indexes?: string[];
      blobs?: string[];
      doubles?: number[];
    }> = [];
    const mockMetrics: AnalyticsEngineDataset = {
      writeDataPoint(event) {
        dataPoints.push(event ?? {});
      },
    };

    let allowIp = true;
    let allowToken = true;
    let allowOrg = true;
    const ipBurstCalls: string[] = [];
    const ipCalls: string[] = [];
    const tokenCalls: string[] = [];
    const orgCalls: string[] = [];

    const rlIpBurst: CloudflareRateLimitBinding = {
      async limit({ key }) {
        ipBurstCalls.push(key);
        return { success: true };
      },
    };
    const rlIp: CloudflareRateLimitBinding = {
      async limit({ key }) {
        ipCalls.push(key);
        return { success: allowIp };
      },
    };
    const rlToken: CloudflareRateLimitBinding = {
      async limit({ key }) {
        tokenCalls.push(key);
        return { success: allowToken };
      },
    };
    const rlOrg: CloudflareRateLimitBinding = {
      async limit({ key }) {
        orgCalls.push(key);
        return { success: allowOrg };
      },
    };

    let systemMetricsWrites = 0;
    let rateLimitEventWrites = 0;
    let rateLimitPolicyReads = 0;
    let platformControlReads = 0;

    const realDb = env.DB;
    const instrumentedDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const normalized = sql.replace(/\s+/g, " ").trim().toLowerCase();
            if (
              normalized.includes("system_request_metrics") &&
              (normalized.startsWith("insert") || normalized.startsWith("update"))
            ) {
              systemMetricsWrites += 1;
            }
            if (
              normalized.includes("rate_limit_events") &&
              (normalized.startsWith("insert") || normalized.startsWith("update"))
            ) {
              rateLimitEventWrites += 1;
            }
            if (
              normalized.includes("from rate_limit_policies") &&
              normalized.startsWith("select")
            ) {
              rateLimitPolicyReads += 1;
            }
            if (
              normalized.includes("from platform_org_controls") &&
              normalized.startsWith("select")
            ) {
              platformControlReads += 1;
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    const v9Env = {
      ...env,
      DB: instrumentedDb,
      V7_GATEWAY_ENABLED: "1",
      W1_OBSERVABILITY_ADMIN_ENABLED: "1",
      W1_RATE_LIMIT_ENABLED: "1",
      V9_EDGE_PERF_ENABLED: "1",
      METRICS: mockMetrics,
      RL_IP_BURST_10S: rlIpBurst,
      RL_IP_60S: rlIp,
      RL_TOKEN_60S: rlToken,
      RL_ORG_60S: rlOrg,
    } as unknown as Env;

    const { ctx, flush } = createTestExecutionContext();

    // 1st allowed request warms up 30s policy cache & 10s platform_org_controls cache, 0 D1 writes!
    const res1 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/snapshot`, {
        headers: {
          authorization: `Bearer ${issued.token}`,
          "cf-connecting-ip": "198.51.100.42",
        },
      }),
      v9Env,
      ctx,
    );
    await flush();
    expect(res1.status).toBe(200);
    expect(systemMetricsWrites).toBe(0);
    expect(rateLimitEventWrites).toBe(0);
    expect(ipBurstCalls.length).toBe(1);
    expect(ipCalls.length).toBe(1);
    expect(tokenCalls.length).toBe(1);
    expect(orgCalls).toEqual([org.id]);
    expect(dataPoints.length).toBe(1);
    expect(dataPoints[0]?.indexes).toEqual(["rooms"]);
    expect(dataPoints[0]?.blobs?.[0]).toBe("rooms");
    expect(dataPoints[0]?.blobs?.[1]).toBe("GET");
    expect(rateLimitPolicyReads).toBe(1);
    expect(platformControlReads).toBe(1);

    // 2nd allowed request hits both in-isolate caches: 0 policy SELECTs, 0 control SELECTs, 0 D1 writes!
    const res2 = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/snapshot`, {
        headers: {
          authorization: `Bearer ${issued.token}`,
          "cf-connecting-ip": "198.51.100.43",
        },
      }),
      v9Env,
      ctx,
    );
    await flush();
    expect(res2.status).toBe(200);
    expect(systemMetricsWrites).toBe(0);
    expect(rateLimitEventWrites).toBe(0);
    expect(rateLimitPolicyReads).toBe(1);
    expect(platformControlReads).toBe(1);
    expect(dataPoints.length).toBe(2);

    // Deny via RL_TOKEN_60S -> returns 429 RATE_LIMITED with Retry-After and scope="token"
    allowToken = false;
    const blockedToken = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/snapshot`, {
        headers: {
          authorization: `Bearer ${issued.token}`,
          "cf-connecting-ip": "198.51.100.42",
        },
      }),
      v9Env,
      ctx,
    );
    await flush();
    expect(blockedToken.status).toBe(429);
    expect(Number(blockedToken.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(blockedToken.headers.get("x-ratelimit-remaining")).toBe("0");
    const blockedTokenBody = (await blockedToken.json()) as {
      error?: { code?: string; scope?: string };
    };
    expect(blockedTokenBody.error?.code).toBe("RATE_LIMITED");
    expect(blockedTokenBody.error?.scope).toBe("token");

    // Deny via RL_IP_60S -> returns 429 RATE_LIMITED with scope="ip"
    allowToken = true;
    allowIp = false;
    const blockedIp = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/snapshot`, {
        headers: {
          authorization: `Bearer ${issued.token}`,
          "cf-connecting-ip": "198.51.100.42",
        },
      }),
      v9Env,
      ctx,
    );
    await flush();
    expect(blockedIp.status).toBe(429);
    const blockedIpBody = (await blockedIp.json()) as {
      error?: { code?: string; scope?: string };
    };
    expect(blockedIpBody.error?.scope).toBe("ip");

    // Deny via RL_ORG_60S -> returns 429 RATE_LIMITED with scope="org"
    allowIp = true;
    allowOrg = false;
    const blockedOrg = await worker.fetch(
      new Request(`https://placeholder-api.test/orgs/${org.id}/rooms/${room.id}/snapshot`, {
        headers: {
          authorization: `Bearer ${issued.token}`,
          "cf-connecting-ip": "198.51.100.42",
        },
      }),
      v9Env,
      ctx,
    );
    await flush();
    expect(blockedOrg.status).toBe(429);
    const blockedOrgBody = (await blockedOrg.json()) as {
      error?: { code?: string; scope?: string };
    };
    expect(blockedOrgBody.error?.scope).toBe("org");
    expect(systemMetricsWrites).toBe(0);
  });

  it("samples 2xx/3xx request logs at 10% and logs 100% of >=400 when V9_EDGE_PERF_ENABLED='1'", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const randomSpy = vi.spyOn(Math, "random");
    try {
      const perfEnv = {
        OBSERVABILITY_LOGS: "enabled",
        V9_EDGE_PERF_ENABLED: "1",
      };

      // Math.random() = 0.5 (>= 0.1): 200 skipped, 500 still logged!
      randomSpy.mockReturnValue(0.5);
      await recordHttpRequest(perfEnv, {
        requestId: "req_sample_skip",
        correlationId: "corr_sample_1",
        method: "GET",
        path: "/healthz",
        status: 200,
        durationMs: 2,
      });
      expect(logSpy).toHaveBeenCalledTimes(0);

      await recordHttpRequest(perfEnv, {
        requestId: "req_err_always",
        correlationId: "corr_sample_2",
        method: "GET",
        path: "/healthz",
        status: 500,
        durationMs: 5,
      });
      expect(logSpy).toHaveBeenCalledTimes(1);

      // Math.random() = 0.05 (< 0.1): 200 logged!
      randomSpy.mockReturnValue(0.05);
      await recordHttpRequest(perfEnv, {
        requestId: "req_sample_hit",
        correlationId: "corr_sample_3",
        method: "GET",
        path: "/healthz",
        status: 200,
        durationMs: 1,
      });
      expect(logSpy).toHaveBeenCalledTimes(2);
    } finally {
      randomSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("memoizes resolveHttpPrincipal via WeakMap<Request, ...> so D1 / OrganizationDO is queried only once per Request", async () => {
    const { org } = await createStudio("V9 N0 Principal WeakMap Org");

    // 1. Cookie session test: D1 human_cookie_sessions queried strictly ONCE across repeated calls for the same Request
    const rawSessionToken = ["cses", "a".repeat(48)].join("_");
    const rawCsrfToken = ["csrf", "b".repeat(48)].join("_");
    const sessionHash = await sha256Hex(rawSessionToken);
    const csrfHash = await sha256Hex(rawCsrfToken);
    await env.DB.prepare(
      `INSERT INTO human_cookie_sessions (session_id, org_id, user_id, csrf_token_hash, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
      .bind(sessionHash, org.id, org.createdByUserId, csrfHash, new Date().toISOString())
      .run();

    let cookieDbSelects = 0;
    const countingDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("human_cookie_sessions")) {
              cookieDbSelects += 1;
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    const cookieEnv = {
      ...env,
      DB: countingDb,
      W1_SECURITY_HARDENING_ENABLED: "1",
    } as unknown as Env;

    const cookieHeader = `${COOKIE_SESSION_NAME}=${rawSessionToken}; ${CSRF_COOKIE_NAME}=${rawCsrfToken}`;
    const sameReq = new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
      method: "GET",
      headers: { cookie: cookieHeader },
    });

    const [c1, c2, c3] = await Promise.all([
      resolveHttpPrincipal(cookieEnv, org.id, undefined, undefined, "room.read", {
        cookieHeader,
        method: "GET",
        request: sameReq,
      }),
      resolveHttpPrincipal(cookieEnv, org.id, undefined, undefined, "task.assign", {
        cookieHeader,
        method: "GET",
        request: sameReq,
      }),
      resolveHttpPrincipal(cookieEnv, org.id, undefined, undefined, "", sameReq),
    ]);

    expect(c1).toEqual({
      decision: "ALLOW",
      reason: "ALLOWED",
      actorType: "human",
      actorId: org.createdByUserId,
    });
    expect(c2).toEqual(c1);
    expect(c3).toEqual(c1);
    expect(cookieDbSelects).toBe(1);

    // Distinct Request object performs a fresh lookup
    const otherReq = new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
      method: "GET",
      headers: { cookie: cookieHeader },
    });
    await resolveHttpPrincipal(cookieEnv, org.id, undefined, undefined, "room.read", otherReq);
    expect(cookieDbSelects).toBe(2);

    // 2. Gateway Bot PAT test: D1 gateway_tokens queried strictly ONCE across multiple scopes on the same Request
    const workerEmp = await hire((await import("./helpers")).testStore(), org.id, "Pat Memo Agent");
    const roleRow = await env.DB.prepare(
      `SELECT id FROM roles WHERE org_id = ? AND code = 'employee'`,
    )
      .bind(org.id)
      .first<{ id: string }>();
    await organizationStub(org.id).adoptEmployee({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: workerEmp.id,
    });
    await organizationStub(org.id).assignRole({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      employeeId: workerEmp.id,
      roleId: roleRow!.id,
    });
    const pat = await generateGatewayToken("bot_pat");
    const nowIso = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO gateway_tokens
         (id, org_id, actor_type, actor_id, name, token_kind, token_prefix, token_hash, scopes_json, created_at)
       VALUES (?, ?, 'employee', ?, 'Memo PAT', 'bot_pat', ?, ?, ?, ?)`,
    )
      .bind(
        createId("tok"),
        org.id,
        workerEmp.id,
        pat.prefix,
        pat.hash,
        JSON.stringify(["room.read"]),
        nowIso,
      )
      .run();

    let gatewayTokenSelects = 0;
    const patCountingDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("FROM gateway_tokens")) {
              gatewayTokenSelects += 1;
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    const patEnv = {
      ...env,
      DB: patCountingDb,
      V7_GATEWAY_ENABLED: "1",
    } as unknown as Env;
    const patReq = new Request(`https://placeholder-api.test/orgs/${org.id}/rooms`, {
      headers: { authorization: `Bearer ${pat.raw}` },
    });

    const pAllow = await resolveHttpPrincipal(
      patEnv,
      org.id,
      `Bearer ${pat.raw}`,
      undefined,
      "room.read",
      { request: patReq },
    );
    const pDenyScope = await resolveHttpPrincipal(
      patEnv,
      org.id,
      `Bearer ${pat.raw}`,
      undefined,
      "agent.remove",
      { request: patReq },
    );
    expect(pAllow.decision).toBe("ALLOW");
    expect(pDenyScope).toEqual({
      decision: "DENY",
      reason: "NO_SCOPE",
      actorType: null,
      actorId: null,
    });
    expect(gatewayTokenSelects).toBe(1);
  });

  it("RoomDO does NOT schedule a 60s polling alarm for authenticated sockets without expiresAt and lazily revokes expired sockets with 4401", async () => {
    const { store, org } = await createStudio("V9 N0 RoomDO Hibernation Org");
    const room = await store.createRoom(org.id, { name: "Hibernation Room", departmentId: null });
    const issued = await organizationStub(org.id).issueHumanSession({
      orgId: org.id,
      actorType: "human",
      actorId: org.createdByUserId,
      ttlSeconds: 3600,
    });

    const wsRes = await exports.default.fetch(
      `https://company.local/orgs/${org.id}/rooms/${room.id}/socket`,
      {
        headers: { Upgrade: "websocket" },
      },
    );
    expect(wsRes.status).toBe(101);
    const clientWs = wsRes.webSocket!;
    clientWs.accept();

    const frames: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
      clientWs.addEventListener("close", (ev) => {
        const ce = ev as CloseEvent;
        resolve({ code: ce.code, reason: ce.reason });
      });
    });
    clientWs.addEventListener("message", (ev) => {
      if (typeof ev.data === "string" && ev.data !== "pong") {
        frames.push(JSON.parse(ev.data) as { type: string; data?: Record<string, unknown> });
      }
    });

    clientWs.send(
      JSON.stringify({
        v: 1,
        type: "session.hello",
        last_seen_seq: 0,
        data: { actor_type: "human", token: issued.token },
      }),
    );
    await vi.waitFor(() => {
      expect(frames.some((f) => f.type === "session.ready")).toBe(true);
    });

    const stub = roomStub(org.id, room.id);

    // 1. With real 1h session expiresAt, alarm is NOT clamped to 60s (scheduled > 50m in the future)
    // 2. When authenticated attachment has no expiresAt, alarm is completely deleted (null -> 0 GB-s hibernation!)
    await runInDurableObject(stub, async (instance, state) => {
      const alarmWith1hExpiry = await state.storage.getAlarm();
      expect(alarmWith1hExpiry).not.toBeNull();
      expect(alarmWith1hExpiry!).toBeGreaterThan(Date.now() + 50 * 60_000);

      const serverWs = state.getWebSockets()[0]!;
      const current = serverWs.deserializeAttachment() as Record<string, unknown>;
      const withoutExpiresAt = { ...current };
      delete withoutExpiresAt.expiresAt;
      serverWs.serializeAttachment(withoutExpiresAt);

      await (instance as unknown as { refreshAuthAlarm: () => Promise<void> }).refreshAuthAlarm();
      const hibernatableAlarm = await state.storage.getAlarm();
      expect(hibernatableAlarm).toBeNull();

      // 3. Set expiresAt in the past and verify incoming webSocketMessage lazily closes with 4401
      serverWs.serializeAttachment({
        ...withoutExpiresAt,
        expiresAt: Date.now() - 1_000,
      });
    });

    clientWs.send(
      JSON.stringify({
        v: 1,
        type: "message.send",
        data: { body: "after expiry", idempotency_key: "v9_expired_msg_01" },
      }),
    );

    const closed = await closedPromise;
    expect(closed.code).toBe(4401);
    expect(
      frames.some((f) => f.type === "session.revoked" && f.data?.reason === "SESSION_EXPIRED"),
    ).toBe(true);
  });

  it("AgentDO /stream omits recurring 30s heartbeat alarms when V9_EDGE_PERF_ENABLED='1'", async () => {
    const { store, org } = await createStudio("V9 N0 AgentDO Stream Hibernation");
    const emp = await hire(store, org.id, "Hibernating Stream Worker");
    const roleRow = await env.DB.prepare(
      `SELECT id FROM roles WHERE org_id = ? AND code = 'employee'`,
    )
      .bind(org.id)
      .first<{ id: string }>();
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    await organizationStub(org.id).adoptEmployee({ ...owner, employeeId: emp.id });
    await organizationStub(org.id).assignRole({
      ...owner,
      employeeId: emp.id,
      roleId: roleRow!.id,
    });
    const join = await organizationStub(org.id).issueJoinCode({
      ...owner,
      employeeId: emp.id,
      scopes: ["room.read", "room.message.send", "task.read"],
      ttlSeconds: 600,
    });
    const aStub = agentStub(org.id, emp.id);
    const redeemed = await aStub.redeem({
      orgId: org.id,
      employeeId: emp.id,
      code: join.code!,
    });
    expect(redeemed.decision).toBe("ALLOW");

    await runInDurableObject(aStub, async (instance, state) => {
      const doEnv = (instance as unknown as { env: { V9_EDGE_PERF_ENABLED?: string } }).env;
      const prev = doEnv.V9_EDGE_PERF_ENABLED;
      doEnv.V9_EDGE_PERF_ENABLED = "1";
      try {
        const upgradeRes = await instance.fetch(
          new Request(`https://agent.internal/orgs/${org.id}/agents/${emp.id}/stream`, {
            headers: {
              Upgrade: "websocket",
              authorization: `Bearer ${redeemed.token}`,
              "x-employee-id": emp.id,
            },
          }),
        );
        expect(upgradeRes.status).toBe(101);
        const clientSocket = upgradeRes.webSocket!;
        clientSocket.accept();
        try {
          const alarm = await state.storage.getAlarm();
          expect(alarm).toBeNull();
        } finally {
          clientSocket.close();
        }
      } finally {
        doEnv.V9_EDGE_PERF_ENABLED = prev;
      }
    });
  });

  it("caches platform_org_controls for 10s under V9_EDGE_PERF_ENABLED='1' and blocks abuse-locked orgs on /join", async () => {
    clearPlatformControlCache();
    const { store, org } = await createStudio("V9 N0 Control Cache & Abuse Lock");
    let selects = 0;
    const countingDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (sql.includes("platform_org_controls")) {
              selects += 1;
            }
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as D1Database;

    const perfEnv = { V9_EDGE_PERF_ENABLED: "1" };
    await controls(countingDb, org.id, perfEnv);
    await controls(countingDb, org.id, perfEnv);
    expect(selects).toBe(1);
    clearPlatformControlCache(org.id);
    await controls(countingDb, org.id, perfEnv);
    expect(selects).toBe(2);

    // Verify abuse-locked org is blocked with 403 ORG_ABUSE_LOCKED in index.ts join path
    const emp = await hire(store, org.id, "Abuse Locked Joiner");
    const role = await store.getRoleByCode(org.id, "employee");
    const owner = { orgId: org.id, actorType: "human" as const, actorId: org.createdByUserId };
    await organizationStub(org.id).adoptEmployee({ ...owner, employeeId: emp.id });
    await organizationStub(org.id).assignRole({
      ...owner,
      employeeId: emp.id,
      roleId: role!.id,
    });
    const join = await organizationStub(org.id).issueJoinCode({
      ...owner,
      employeeId: emp.id,
      scopes: ["room.read"],
      ttlSeconds: 600,
    });
    await env.DB.prepare(
      `INSERT INTO w7_org_abuse_locks (org_id, locked, reason, locked_by, locked_at)
       VALUES (?, 1, 'chargeback_fraud', 'ops@kumiro.example', ?)`,
    )
      .bind(org.id, new Date().toISOString())
      .run();

    const joinRes = await worker.fetch(
      new Request(`https://placeholder-api.test/j/${join.code}`, {
        method: "POST",
      }),
      { ...env, W7_ENTITLEMENTS_V2_ENABLED: "1" } as unknown as Env,
      createTestExecutionContext().ctx,
    );
    expect(joinRes.status).toBe(403);
    const joinBody = (await joinRes.json()) as { error?: { code?: string } };
    expect(joinBody.error?.code).toBe("ORG_ABUSE_LOCKED");

    await recordObservabilityBucket({ ...env, V9_EDGE_PERF_ENABLED: "1" } as unknown as Env, {
      routeGroup: "public",
      status: 200,
      durationMs: 4,
    });
  });
});
