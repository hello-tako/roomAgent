import { isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono, MiddlewareHandler, Next } from "hono";
import { isGatewayBearerToken, randomHex } from "./gateway-auth";
import { securityHeaders } from "./http-guard";
import { extractCookieSessionToken, resolveHttpPrincipalDetails } from "./http-principal";
import { verifyPlatformAdmin } from "./platform-admin";
import { bumped } from "./platform-control";
import { type AnalyticsEngineDataset, tenantIdFromPath } from "./telemetry";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { getActiveAdminTenantThrottle, type AdminTenantThrottleRow } from "./v9-dpop-merkle-admin2";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export type RateLimitScopeType = "org" | "token" | "ip";

export interface ConsumeRateLimitOptions {
  scopeType: RateLimitScopeType;
  scopeId: string;
  aliasScopeIds?: string[];
  windowKey?: string;
  defaultRpm?: number;
  nowMs?: number;
}

export interface ConsumeRateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

interface PolicyRow {
  id: string;
  scope_type: RateLimitScopeType;
  scope_id: string;
  rpm_limit: number;
  burst_limit: number;
  blocked_until: string | null;
  updated_by: string;
  updated_at: string;
}

interface EventRow {
  window_key: string;
  scope_type: RateLimitScopeType;
  scope_id: string;
  hits: number;
  blocked_hits: number;
  updated_at: string;
}

function applyAdminSecurityHeaders(c: Ctx): void {
  securityHeaders(c);
  c.header("cache-control", "no-store");
}

function secondsUntilNextMinute(nowMs: number): number {
  const elapsedMs = ((nowMs % 60_000) + 60_000) % 60_000;
  return Math.max(1, Math.ceil((60_000 - elapsedMs) / 1000));
}

function secondsUntilNextBurstWindow(nowMs: number): number {
  const elapsedMs = ((nowMs % 10_000) + 10_000) % 10_000;
  return Math.max(1, Math.ceil((10_000 - elapsedMs) / 1000));
}

export interface CloudflareRateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

type NativeRateLimitBindings = {
  RL_IP_BURST_10S?: CloudflareRateLimitBinding;
  RL_IP_60S?: CloudflareRateLimitBinding;
  RL_TOKEN_60S?: CloudflareRateLimitBinding;
  RL_ORG_60S?: CloudflareRateLimitBinding;
  METRICS?: AnalyticsEngineDataset;
};

interface CachedPolicyEntry {
  scope_type: RateLimitScopeType;
  scope_id: string;
  rpm_limit: number;
  burst_limit: number;
  blocked_until: string | null;
}

const POLICY_CACHE_TTL_MS = 30_000;
const POLICY_SNAPSHOT_MAX_ROWS = 2_000;
const POLICY_CACHE_MAX_ENTRIES = 16;
let policyCacheGeneration = 0;

interface PolicySnapshotCacheState {
  generation: number;
  expiresAt: number;
  complete: boolean;
  byKey: Record<string, CachedPolicyEntry>;
}

const policySnapshotCache = new Map<string, PolicySnapshotCacheState>();

function resolveCacheNamespace(env: unknown): string {
  const rec = env && typeof env === "object" ? (env as Record<string, unknown>) : null;
  const envName =
    (typeof rec?.ENV === "string" && rec.ENV.trim()) ||
    (typeof rec?.ENVIRONMENT === "string" && rec.ENVIRONMENT.trim()) ||
    "default";
  const dbName =
    (typeof rec?.D1_DATABASE_NAME === "string" && rec.D1_DATABASE_NAME.trim()) ||
    (typeof rec?.DATABASE_NAME === "string" && rec.DATABASE_NAME.trim()) ||
    (typeof rec?.DB_NAME === "string" && rec.DB_NAME.trim()) ||
    (typeof rec?.D1_DATABASE_ID === "string" && rec.D1_DATABASE_ID.trim()) ||
    (typeof rec?.DATABASE_ID === "string" && rec.DATABASE_ID.trim()) ||
    "DB";
  return `${envName}:${dbName}`;
}

/** Immediately invalidates the 30-second in-isolate rate_limit_policies cache. */
export function clearRateLimitPolicyCache(): void {
  policyCacheGeneration += 1;
  policySnapshotCache.clear();
}

const ADMIN_TENANT_THROTTLE_CACHE_TTL_MS = 5_000;
const ADMIN_TENANT_THROTTLE_CACHE_MAX_ENTRIES = 500;
const adminTenantThrottleCache = new Map<
  string,
  { value: AdminTenantThrottleRow | null; expiresAtMs: number }
>();

/** Immediately invalidates the 5-second in-isolate v9_admin_tenant_throttles cache. */
export function clearAdminTenantThrottleCache(orgId?: string): void {
  if (orgId !== undefined) {
    const suffix = `\0${orgId}`;
    for (const key of [...adminTenantThrottleCache.keys()]) {
      if (key.endsWith(suffix)) {
        adminTenantThrottleCache.delete(key);
      }
    }
    return;
  }
  adminTenantThrottleCache.clear();
}

async function getCachedActiveAdminTenantThrottle(
  db: D1Database,
  orgId: string,
  cacheNamespace: string,
  nowMs = Date.now(),
): Promise<AdminTenantThrottleRow | null> {
  const nowIso = new Date(nowMs).toISOString();
  const cacheKey = `${cacheNamespace}\0${orgId}`;
  const cached = adminTenantThrottleCache.get(cacheKey);
  if (cached && cached.expiresAtMs > nowMs) {
    if (cached.value && cached.value.expires_at <= nowIso) {
      adminTenantThrottleCache.delete(cacheKey);
    } else {
      return cached.value ? { ...cached.value } : null;
    }
  } else if (cached) {
    adminTenantThrottleCache.delete(cacheKey);
  }
  const active = await getActiveAdminTenantThrottle(db, orgId, nowIso).catch(() => null);
  const snapshot = active ? { ...active } : null;
  if (
    adminTenantThrottleCache.size >= ADMIN_TENANT_THROTTLE_CACHE_MAX_ENTRIES &&
    !adminTenantThrottleCache.has(cacheKey)
  ) {
    const oldestKey = adminTenantThrottleCache.keys().next().value;
    if (oldestKey !== undefined) {
      adminTenantThrottleCache.delete(oldestKey);
    }
  }
  adminTenantThrottleCache.set(cacheKey, {
    value: snapshot,
    expiresAtMs: nowMs + ADMIN_TENANT_THROTTLE_CACHE_TTL_MS,
  });
  return snapshot ? { ...snapshot } : null;
}

async function lookupMatchedPolicies(
  db: D1Database,
  scopeType: RateLimitScopeType,
  candidateIds: string[],
  useCache: boolean,
  nowMs: number,
  cacheNamespace: string,
): Promise<CachedPolicyEntry[]> {
  if (useCache) {
    let state = policySnapshotCache.get(cacheNamespace);
    if (state && (state.generation !== policyCacheGeneration || state.expiresAt <= nowMs)) {
      policySnapshotCache.delete(cacheNamespace);
      state = undefined;
    }
    if (!state) {
      const gen = policyCacheGeneration;
      // Each request runs its own D1 query on cache miss so no pending I/O crosses requests.
      const rows = await db
        .prepare(
          `SELECT scope_type, scope_id, rpm_limit, burst_limit, blocked_until
           FROM rate_limit_policies
           LIMIT ?`,
        )
        .bind(POLICY_SNAPSHOT_MAX_ROWS)
        .all<CachedPolicyEntry>();
      const list = rows.results ?? [];
      const byKey = Object.create(null) as Record<string, CachedPolicyEntry>;
      for (const row of list) {
        byKey[`${row.scope_type}:${row.scope_id}`] = {
          scope_type: row.scope_type,
          scope_id: row.scope_id,
          rpm_limit: row.rpm_limit,
          burst_limit: row.burst_limit,
          blocked_until: row.blocked_until,
        };
      }
      const loaded: PolicySnapshotCacheState = {
        generation: gen,
        expiresAt: nowMs + POLICY_CACHE_TTL_MS,
        complete: list.length < POLICY_SNAPSHOT_MAX_ROWS,
        byKey,
      };
      if (policyCacheGeneration === gen) {
        if (
          policySnapshotCache.size >= POLICY_CACHE_MAX_ENTRIES &&
          !policySnapshotCache.has(cacheNamespace)
        ) {
          const oldestKey = policySnapshotCache.keys().next().value;
          if (oldestKey !== undefined) {
            policySnapshotCache.delete(oldestKey);
          }
        }
        policySnapshotCache.set(cacheNamespace, loaded);
        state = loaded;
      } else {
        state = loaded;
      }
    }
    if (state.complete) {
      const matched: CachedPolicyEntry[] = [];
      for (const id of candidateIds) {
        const hit = state.byKey[`${scopeType}:${id}`];
        if (hit) {
          matched.push({ ...hit });
        }
      }
      return matched;
    }
  }

  const placeholders = candidateIds.map(() => "?").join(", ");
  const policiesRes = await db
    .prepare(
      `SELECT scope_id, rpm_limit, burst_limit, blocked_until
       FROM rate_limit_policies
       WHERE scope_type = ? AND scope_id IN (${placeholders})`,
    )
    .bind(scopeType, ...candidateIds)
    .all<{
      scope_id: string;
      rpm_limit: number;
      burst_limit: number;
      blocked_until: string | null;
    }>();
  return (policiesRes.results ?? []).map((row) => ({
    scope_type: scopeType,
    ...row,
  }));
}

async function recordBlockedHitAudit(
  db: D1Database,
  env: unknown,
  windowKey: string,
  scopeType: RateLimitScopeType,
  scopeId: string,
  limit: number,
  nowIso: string,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<void> {
  const rlEnv = env as NativeRateLimitBindings | null | undefined;
  if (typeof rlEnv?.METRICS?.writeDataPoint === "function") {
    try {
      rlEnv.METRICS.writeDataPoint({
        indexes: ["rate_limit_block"],
        blobs: ["rate_limit_block", scopeType, scopeId],
        doubles: [1, limit, 0, 0, 0],
      });
    } catch {
      // Best-effort WAE block audit.
    }
  }
  const writeD1Audit = db
    .prepare(
      `INSERT INTO rate_limit_events (window_key, scope_type, scope_id, hits, blocked_hits, updated_at)
       VALUES (?, ?, ?, 1, 1, ?)
       ON CONFLICT(window_key, scope_type, scope_id) DO UPDATE SET
         hits = hits + 1,
         blocked_hits = blocked_hits + 1,
         updated_at = excluded.updated_at`,
    )
    .bind(windowKey, scopeType, scopeId, nowIso)
    .run()
    .catch(() => undefined);
  if (waitUntil) {
    waitUntil(writeD1Audit);
  } else {
    await writeD1Audit;
  }
}

/**
 * Checks configured rate_limit_policies (supporting rpm_limit + 10s burst_limit)
 * and evaluates either native in-PoP Cloudflare Rate Limit bindings (when
 * V9_EDGE_PERF_ENABLED="1" and no custom policy overrides the scope) or D1 rate_limit_events.
 */
export async function consumeRateLimit(
  db: D1Database,
  opts: ConsumeRateLimitOptions,
  env?: unknown,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<ConsumeRateLimitResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const windowKey = opts.windowKey ?? nowIso.slice(0, 16);
  const burstSubWindow = Math.floor(new Date(nowMs).getUTCSeconds() / 10);
  const burstWindowKey = `${windowKey}:b${burstSubWindow}`;
  const fallbackRpm =
    opts.defaultRpm !== undefined && Number.isFinite(opts.defaultRpm)
      ? Math.max(1, Math.floor(opts.defaultRpm))
      : 120;

  const candidateIds = [opts.scopeId, ...(opts.aliasScopeIds ?? [])].filter(
    (v, idx, arr) => v.trim().length > 0 && arr.indexOf(v) === idx,
  );
  if (candidateIds.length === 0) {
    return {
      allowed: true,
      limit: fallbackRpm,
      remaining: fallbackRpm,
      retryAfterSeconds: 0,
    };
  }

  const edgePerf = isUltraFlagEnabled(env, "V9_EDGE_PERF_ENABLED");
  const cacheNamespace = resolveCacheNamespace(env);
  const matchedPolicies = await lookupMatchedPolicies(
    db,
    opts.scopeType,
    candidateIds,
    edgePerf,
    nowMs,
    cacheNamespace,
  );
  const policy =
    matchedPolicies.find((p) => p.scope_id === opts.scopeId) ?? matchedPolicies[0] ?? null;

  const limit = policy ? Math.max(1, policy.rpm_limit) : fallbackRpm;
  const burstLimit = policy ? Math.max(1, policy.burst_limit) : limit;
  const effectiveScopeId = policy?.scope_id ?? opts.scopeId;
  const blockedUntilMs = policy?.blocked_until ? Date.parse(policy.blocked_until) : Number.NaN;

  if (Number.isFinite(blockedUntilMs) && blockedUntilMs > nowMs) {
    await recordBlockedHitAudit(
      db,
      env,
      windowKey,
      opts.scopeType,
      effectiveScopeId,
      limit,
      nowIso,
      edgePerf ? waitUntil : undefined,
    );
    return {
      allowed: false,
      limit,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((blockedUntilMs - nowMs) / 1000)),
    };
  }

  if (edgePerf && !policy) {
    const rlEnv = env as NativeRateLimitBindings | null | undefined;
    if (opts.scopeType === "ip") {
      const hasIpBurst = typeof rlEnv?.RL_IP_BURST_10S?.limit === "function";
      const hasIp60s = typeof rlEnv?.RL_IP_60S?.limit === "function";
      if (hasIpBurst || hasIp60s) {
        if (hasIpBurst) {
          const burstOutcome = await rlEnv!.RL_IP_BURST_10S!.limit({ key: effectiveScopeId });
          if (!burstOutcome.success) {
            await recordBlockedHitAudit(
              db,
              env,
              burstWindowKey,
              opts.scopeType,
              effectiveScopeId,
              limit,
              nowIso,
              waitUntil,
            );
            return {
              allowed: false,
              limit,
              remaining: 0,
              retryAfterSeconds: secondsUntilNextBurstWindow(nowMs),
            };
          }
        }
        if (hasIp60s) {
          const rpmOutcome = await rlEnv!.RL_IP_60S!.limit({ key: effectiveScopeId });
          if (!rpmOutcome.success) {
            await recordBlockedHitAudit(
              db,
              env,
              windowKey,
              opts.scopeType,
              effectiveScopeId,
              limit,
              nowIso,
              waitUntil,
            );
            return {
              allowed: false,
              limit,
              remaining: 0,
              retryAfterSeconds: secondsUntilNextMinute(nowMs),
            };
          }
        }
        return {
          allowed: true,
          limit,
          remaining: Math.max(0, limit - 1),
          retryAfterSeconds: 0,
        };
      }
    } else if (opts.scopeType === "token" && typeof rlEnv?.RL_TOKEN_60S?.limit === "function") {
      const outcome = await rlEnv.RL_TOKEN_60S.limit({ key: effectiveScopeId });
      if (!outcome.success) {
        await recordBlockedHitAudit(
          db,
          env,
          windowKey,
          opts.scopeType,
          effectiveScopeId,
          limit,
          nowIso,
          waitUntil,
        );
        return {
          allowed: false,
          limit,
          remaining: 0,
          retryAfterSeconds: secondsUntilNextMinute(nowMs),
        };
      }
      return {
        allowed: true,
        limit,
        remaining: Math.max(0, limit - 1),
        retryAfterSeconds: 0,
      };
    } else if (opts.scopeType === "org" && typeof rlEnv?.RL_ORG_60S?.limit === "function") {
      const outcome = await rlEnv.RL_ORG_60S.limit({ key: effectiveScopeId });
      if (!outcome.success) {
        await recordBlockedHitAudit(
          db,
          env,
          windowKey,
          opts.scopeType,
          effectiveScopeId,
          limit,
          nowIso,
          waitUntil,
        );
        return {
          allowed: false,
          limit,
          remaining: 0,
          retryAfterSeconds: secondsUntilNextMinute(nowMs),
        };
      }
      return {
        allowed: true,
        limit,
        remaining: Math.max(0, limit - 1),
        retryAfterSeconds: 0,
      };
    }
  }

  const event = await db
    .prepare(
      `INSERT INTO rate_limit_events (window_key, scope_type, scope_id, hits, blocked_hits, updated_at)
       VALUES (?, ?, ?, 1, CASE WHEN 1 > ? THEN 1 ELSE 0 END, ?)
       ON CONFLICT(window_key, scope_type, scope_id) DO UPDATE SET
         hits = hits + 1,
         blocked_hits = blocked_hits + CASE WHEN hits + 1 > ? THEN 1 ELSE 0 END,
         updated_at = excluded.updated_at
       RETURNING hits`,
    )
    .bind(windowKey, opts.scopeType, effectiveScopeId, limit, nowIso, limit)
    .first<{ hits: number }>();

  const hits = event?.hits ?? 1;
  const rpmAllowed = hits <= limit;
  const hasDistinctBurst = Boolean(policy && burstLimit < limit);
  const effectiveBurst = hasDistinctBurst ? burstLimit : limit;
  let burstHits = hits;
  let burstAllowed = true;
  if (hasDistinctBurst) {
    const burstEvent = await db
      .prepare(
        `INSERT INTO rate_limit_events (window_key, scope_type, scope_id, hits, blocked_hits, updated_at)
         VALUES (?, ?, ?, 1, CASE WHEN 1 > ? THEN 1 ELSE 0 END, ?)
         ON CONFLICT(window_key, scope_type, scope_id) DO UPDATE SET
           hits = hits + 1,
           blocked_hits = blocked_hits + CASE WHEN hits + 1 > ? THEN 1 ELSE 0 END,
           updated_at = excluded.updated_at
         RETURNING hits`,
      )
      .bind(burstWindowKey, opts.scopeType, effectiveScopeId, burstLimit, nowIso, burstLimit)
      .first<{ hits: number }>();
    burstHits = burstEvent?.hits ?? 1;
    burstAllowed = burstHits <= burstLimit;
  }

  const allowed = rpmAllowed && burstAllowed;
  const remaining = allowed
    ? Math.min(Math.max(0, limit - hits), Math.max(0, effectiveBurst - burstHits))
    : 0;
  const retryAfterSeconds = !rpmAllowed
    ? secondsUntilNextMinute(nowMs)
    : !burstAllowed
      ? secondsUntilNextBurstWindow(nowMs)
      : 0;

  return {
    allowed,
    limit,
    remaining,
    retryAfterSeconds,
  };
}

function extractRequestedOrgId(c: Ctx): string | null {
  const paramOrg = c.req.param("orgId");
  if (paramOrg && isId(paramOrg, "org")) {
    return paramOrg;
  }
  const pathOrg =
    tenantIdFromPath(c.req.path) ?? /^\/v1\/orgs\/(org_[0-9a-f]{32})(?:\/|$)/.exec(c.req.path)?.[1];
  return pathOrg && isId(pathOrg, "org") ? pathOrg : null;
}

async function resolveAuthenticatedTokenAndOrg(
  c: Ctx,
  candidateOrgId: string | null,
): Promise<{ tokenScopeId: string | null; tokenAliases: string[]; verifiedOrgId: string | null }> {
  const auth = c.req.header("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const cookieHeader = c.req.header("cookie");
  const cookieSession = bearer.length === 0 ? extractCookieSessionToken(cookieHeader) : null;

  if (!c.env?.DB) {
    return { tokenScopeId: null, tokenAliases: [], verifiedOrgId: null };
  }
  const dpopEttMatch = /^DPoP\s+(kmr_ett_[0-9a-f]{48})$/i.exec(auth.trim());
  if (dpopEttMatch?.[1] && isUltraFlagEnabled(c.env, "V9_DPOP_MERKLE_ADMIN2_ENABLED")) {
    const ettHash = await sha256Hex(dpopEttMatch[1]);
    const ettRow = await c.env.DB.prepare(
      `SELECT id, org_id FROM v9_ephemeral_task_tokens
       WHERE token_sha256 = ? AND status = 'active' AND revoked_at IS NULL
       LIMIT 1`,
    )
      .bind(ettHash)
      .first<{ id: string; org_id: string }>()
      .catch(() => null);
    if (ettRow) {
      return {
        tokenScopeId: ettHash.slice(0, 32),
        tokenAliases: [ettRow.id],
        verifiedOrgId: !candidateOrgId || ettRow.org_id === candidateOrgId ? ettRow.org_id : null,
      };
    }
    return { tokenScopeId: null, tokenAliases: [], verifiedOrgId: null };
  }
  const isKnownBearerFormat =
    bearer.length > 0 &&
    (isGatewayBearerToken(bearer) ||
      /^hum_[0-9a-f]{64}$/.test(bearer) ||
      /^[0-9a-f]{64}$/.test(bearer));
  if (!isKnownBearerFormat && !cookieSession) {
    return { tokenScopeId: null, tokenAliases: [], verifiedOrgId: null };
  }

  if (
    isUltraFlagEnabled(c.env, "V9_EDGE_PERF_ENABLED") &&
    (candidateOrgId !== null || isGatewayBearerToken(bearer))
  ) {
    const memoized = await resolveHttpPrincipalDetails(
      c.env,
      candidateOrgId ?? "",
      auth || undefined,
      c.req.header("x-employee-id"),
      "",
      {
        cookieHeader,
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token"),
        request: c.req.raw,
      },
    );
    if (memoized.tokenRecordId) {
      const tokenScopeId =
        bearer.length > 0
          ? (await sha256Hex(bearer)).slice(0, 32)
          : memoized.tokenRecordId.slice(0, 32);
      const verifiedOrgId =
        memoized.verifiedOrgId && (!candidateOrgId || memoized.verifiedOrgId === candidateOrgId)
          ? memoized.verifiedOrgId
          : null;
      return {
        tokenScopeId,
        tokenAliases: [memoized.tokenRecordId],
        verifiedOrgId,
      };
    }
  }

  if (bearer.length > 0 && c.env?.DB) {
    const tokenHash = await sha256Hex(bearer);
    const tokenPrefixHash = tokenHash.slice(0, 32);
    const aliases: string[] = [];
    let verifiedOrgId: string | null = null;
    let matched = false;

    if (bearer.startsWith("kmr_bot_") || bearer.startsWith("kmr_at_")) {
      const row = await c.env.DB.prepare(
        `SELECT id, org_id FROM gateway_tokens WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1`,
      )
        .bind(tokenHash)
        .first<{ id: string; org_id: string }>();
      if (row) {
        matched = true;
        aliases.push(row.id);
        if (!candidateOrgId || row.org_id === candidateOrgId) {
          verifiedOrgId = row.org_id;
        }
      }
    } else if (/^hum_[0-9a-f]{64}$/.test(bearer)) {
      const row = await c.env.DB.prepare(
        `SELECT id, org_id FROM human_sessions WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1`,
      )
        .bind(tokenHash)
        .first<{ id: string; org_id: string }>();
      if (row) {
        matched = true;
        aliases.push(row.id);
        if (!candidateOrgId || row.org_id === candidateOrgId) {
          verifiedOrgId = row.org_id;
        }
      }
    } else if (/^[0-9a-f]{64}$/.test(bearer)) {
      const row = await c.env.DB.prepare(
        `SELECT id, org_id FROM runtime_sessions WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1`,
      )
        .bind(tokenHash)
        .first<{ id: string; org_id: string }>();
      if (row) {
        matched = true;
        aliases.push(row.id);
        if (!candidateOrgId || row.org_id === candidateOrgId) {
          verifiedOrgId = row.org_id;
        }
      }
    }

    if (matched) {
      return { tokenScopeId: tokenPrefixHash, tokenAliases: aliases, verifiedOrgId };
    }
    return { tokenScopeId: null, tokenAliases: [], verifiedOrgId: null };
  }

  if (cookieSession && c.env?.DB) {
    const cookieSessionHash = await sha256Hex(cookieSession);
    const row = await c.env.DB.prepare(
      `SELECT session_id, org_id FROM human_cookie_sessions WHERE session_id = ? AND revoked_at IS NULL LIMIT 1`,
    )
      .bind(cookieSessionHash)
      .first<{ session_id: string; org_id: string }>();
    if (row) {
      return {
        tokenScopeId: row.session_id.slice(0, 32),
        tokenAliases: [row.session_id],
        verifiedOrgId: !candidateOrgId || row.org_id === candidateOrgId ? row.org_id : null,
      };
    }
  }

  return { tokenScopeId: null, tokenAliases: [], verifiedOrgId: null };
}

/**
 * Hono rate-limiting middleware active only when W1_RATE_LIMIT_ENABLED === "1".
 * Evaluates IP, token, and verified org scopes (never letting unauthenticated
 * requests exhaust a victim org's bucket) and skips health/admin control endpoints.
 */
export function rateLimitMiddleware(defaultRpm = 120): MiddlewareHandler<EnvVars> {
  return async (c: Ctx, next: Next): Promise<Response | void> => {
    const w1RlEnabled = isUltraFlagEnabled(c.env, "W1_RATE_LIMIT_ENABLED");
    const admin2ThrottleEnabled = isUltraFlagEnabled(c.env, "V9_DPOP_MERKLE_ADMIN2_ENABLED");
    if (
      (!w1RlEnabled && !admin2ThrottleEnabled) ||
      !c.env?.DB ||
      c.req.path === "/health" ||
      c.req.path === "/healthz" ||
      c.req.path === "/admin" ||
      c.req.path.startsWith("/admin/")
    ) {
      await next();
      return;
    }

    const cacheNamespace = resolveCacheNamespace(c.env);
    const enforceSurgicalAdminThrottle = async (orgId: string): Promise<Response | null> => {
      const activeThrottle = await getCachedActiveAdminTenantThrottle(
        c.env.DB,
        orgId,
        cacheNamespace,
      );
      if (!activeThrottle) {
        return null;
      }
      const exceeded = await bumped(
        c.env.DB,
        `v9_admin_throttle:${orgId}`,
        activeThrottle.max_rpm,
        1,
      );
      if (!exceeded) {
        return null;
      }
      c.header("X-RateLimit-Limit", String(activeThrottle.max_rpm));
      c.header("X-RateLimit-Remaining", "0");
      c.header("Retry-After", "60");
      return c.json(
        {
          error: {
            code: "RATE_LIMITED",
            message: "Organization request rate exceeded active platform throttle.",
            scope: "org",
            retry_after_seconds: 60,
            request_id: c.get("requestId"),
          },
        },
        429,
      );
    };

    if (!w1RlEnabled) {
      // Only V9_DPOP_MERKLE_ADMIN2_ENABLED is active: check surgical tenant throttle with minimal overhead.
      const requestedOrgId = extractRequestedOrgId(c);
      if (requestedOrgId) {
        const candidateThrottle = await getCachedActiveAdminTenantThrottle(
          c.env.DB,
          requestedOrgId,
          cacheNamespace,
        );
        if (candidateThrottle) {
          const resolved = await resolveAuthenticatedTokenAndOrg(c, requestedOrgId);
          if (resolved.verifiedOrgId === requestedOrgId) {
            const blockedResponse = await enforceSurgicalAdminThrottle(resolved.verifiedOrgId);
            if (blockedResponse) {
              return blockedResponse;
            }
          }
        }
      } else if (c.req.header("authorization") || c.req.header("cookie")) {
        const resolved = await resolveAuthenticatedTokenAndOrg(c, null);
        if (resolved.verifiedOrgId) {
          const blockedResponse = await enforceSurgicalAdminThrottle(resolved.verifiedOrgId);
          if (blockedResponse) {
            return blockedResponse;
          }
        }
      }
      await next();
      return;
    }

    const checks: Array<{
      scopeType: RateLimitScopeType;
      scopeId: string;
      aliasScopeIds?: string[];
    }> = [];

    const rawIp = c.req.header("cf-connecting-ip")?.split(",", 1)[0]?.trim() || "";
    if (rawIp.length > 0) {
      const ipHash = await sha256Hex(rawIp);
      checks.push({
        scopeType: "ip",
        scopeId: ipHash,
        aliasScopeIds: [rawIp],
      });
    }

    const requestedOrgId = extractRequestedOrgId(c);
    const resolved = await resolveAuthenticatedTokenAndOrg(c, requestedOrgId);
    if (admin2ThrottleEnabled && resolved.verifiedOrgId) {
      const blockedResponse = await enforceSurgicalAdminThrottle(resolved.verifiedOrgId);
      if (blockedResponse) {
        return blockedResponse;
      }
    }
    if (resolved.tokenScopeId) {
      checks.push({
        scopeType: "token",
        scopeId: resolved.tokenScopeId,
        aliasScopeIds: resolved.tokenAliases,
      });
    }
    if (resolved.verifiedOrgId) {
      checks.push({ scopeType: "org", scopeId: resolved.verifiedOrgId });
    }

    let waitUntilFn: ((promise: Promise<unknown>) => void) | undefined;
    if (isUltraFlagEnabled(c.env, "V9_EDGE_PERF_ENABLED")) {
      try {
        const execCtx = c.executionCtx;
        if (execCtx && typeof execCtx.waitUntil === "function") {
          waitUntilFn = execCtx.waitUntil.bind(execCtx);
        }
      } catch {
        waitUntilFn = undefined;
      }
    }

    let summaryResult: ConsumeRateLimitResult | null = null;
    for (const check of checks) {
      const result = await consumeRateLimit(
        c.env.DB,
        {
          scopeType: check.scopeType,
          scopeId: check.scopeId,
          aliasScopeIds: check.aliasScopeIds,
          defaultRpm,
        },
        c.env,
        waitUntilFn,
      );
      if (
        !summaryResult ||
        result.remaining < summaryResult.remaining ||
        (result.remaining === summaryResult.remaining && result.limit < summaryResult.limit)
      ) {
        summaryResult = result;
      }
      if (!result.allowed) {
        c.header("X-RateLimit-Limit", String(result.limit));
        c.header("X-RateLimit-Remaining", String(result.remaining));
        c.header("Retry-After", String(result.retryAfterSeconds));
        return c.json(
          {
            error: {
              code: "RATE_LIMITED",
              scope: check.scopeType,
              retry_after_seconds: result.retryAfterSeconds,
              request_id: c.get("requestId"),
            },
          },
          429,
        );
      }
    }

    if (summaryResult) {
      c.header("X-RateLimit-Limit", String(summaryResult.limit));
      c.header("X-RateLimit-Remaining", String(summaryResult.remaining));
    }

    await next();
  };
}

/** Registers W1 rate limit administration routes. */
export function registerW1RateLimitRoutes(app: ApiApp): void {
  const requireAdminGuard: MiddlewareHandler<EnvVars> = async (c, next) => {
    applyAdminSecurityHeaders(c);
    const admin = await verifyPlatformAdmin(c);
    if (!admin) {
      return c.json(
        { error: { code: "FORBIDDEN", message: "Access denied.", request_id: c.get("requestId") } },
        403,
      );
    }
    await next();
  };
  const requireRlFlag = requireUltraFlag("W1_RATE_LIMIT_ENABLED");

  app.use("/admin/w1/rate-limits", requireAdminGuard, requireRlFlag);
  app.use("/admin/w1/rate-limits/*", requireAdminGuard, requireRlFlag);

  app.get("/admin/w1/rate-limits", async (c) => {
    applyAdminSecurityHeaders(c);
    const admin = await verifyPlatformAdmin(c);
    if (!admin) {
      return c.json(
        { error: { code: "FORBIDDEN", message: "Access denied.", request_id: c.get("requestId") } },
        403,
      );
    }

    const [policies, events] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, scope_type, scope_id, rpm_limit, burst_limit, blocked_until, updated_by, updated_at
         FROM rate_limit_policies
         ORDER BY updated_at DESC, id ASC
         LIMIT 200`,
      ).all<PolicyRow>(),
      c.env.DB.prepare(
        `SELECT window_key, scope_type, scope_id, hits, blocked_hits, updated_at
         FROM rate_limit_events
         WHERE window_key != 'totp_lockout_v1'
         ORDER BY updated_at DESC, blocked_hits DESC
         LIMIT 100`,
      ).all<EventRow>(),
    ]);

    return c.json({
      policies: policies.results ?? [],
      events: events.results ?? [],
    });
  });

  app.post("/admin/w1/rate-limits/policies", async (c) => {
    applyAdminSecurityHeaders(c);
    const admin = await verifyPlatformAdmin(c);
    if (!admin) {
      return c.json(
        { error: { code: "FORBIDDEN", message: "Access denied.", request_id: c.get("requestId") } },
        403,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Invalid JSON body.",
            request_id: c.get("requestId"),
          },
        },
        400,
      );
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Expected JSON object body.",
            request_id: c.get("requestId"),
          },
        },
        400,
      );
    }

    const body = rawBody as Record<string, unknown>;
    const scopeType = body.scope_type;
    if (scopeType !== "org" && scopeType !== "token" && scopeType !== "ip") {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "scope_type must be one of org, token, ip.",
            request_id: c.get("requestId"),
          },
        },
        400,
      );
    }

    const scopeId = typeof body.scope_id === "string" ? body.scope_id.trim() : "";
    if (
      scopeId.length < 1 ||
      scopeId.length > 200 ||
      Array.from(scopeId).some((ch) => ch.charCodeAt(0) < 32)
    ) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Valid scope_id is required.",
            request_id: c.get("requestId"),
          },
        },
        400,
      );
    }

    const rpmLimit = body.rpm_limit;
    if (
      typeof rpmLimit !== "number" ||
      !Number.isSafeInteger(rpmLimit) ||
      rpmLimit < 1 ||
      rpmLimit > 100_000
    ) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "rpm_limit must be an integer between 1 and 100000.",
            request_id: c.get("requestId"),
          },
        },
        400,
      );
    }

    const burstLimit = body.burst_limit === undefined ? rpmLimit : body.burst_limit;
    if (
      typeof burstLimit !== "number" ||
      !Number.isSafeInteger(burstLimit) ||
      burstLimit < 1 ||
      burstLimit > 100_000
    ) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "burst_limit must be an integer between 1 and 100000.",
            request_id: c.get("requestId"),
          },
        },
        400,
      );
    }
    if (burstLimit > rpmLimit) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "burst_limit cannot exceed rpm_limit.",
            request_id: c.get("requestId"),
          },
        },
        400,
      );
    }

    let blockedUntil: string | null = null;
    if (
      body.blocked_until !== undefined &&
      body.blocked_until !== null &&
      body.blocked_until !== ""
    ) {
      if (typeof body.blocked_until !== "string") {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "blocked_until must be an ISO timestamp string or null.",
              request_id: c.get("requestId"),
            },
          },
          400,
        );
      }
      const parsedMs = Date.parse(body.blocked_until);
      if (!Number.isFinite(parsedMs)) {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "blocked_until is not a valid timestamp.",
              request_id: c.get("requestId"),
            },
          },
          400,
        );
      }
      blockedUntil = new Date(parsedMs).toISOString();
    }

    const id = `rlp_${randomHex(16)}`;
    const now = new Date().toISOString();
    const policy = await c.env.DB.prepare(
      `INSERT INTO rate_limit_policies
         (id, scope_type, scope_id, rpm_limit, burst_limit, blocked_until, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_type, scope_id) DO UPDATE SET
         rpm_limit = excluded.rpm_limit,
         burst_limit = excluded.burst_limit,
         blocked_until = excluded.blocked_until,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at
       RETURNING id, scope_type, scope_id, rpm_limit, burst_limit, blocked_until, updated_by, updated_at`,
    )
      .bind(id, scopeType, scopeId, rpmLimit, burstLimit, blockedUntil, admin.email, now)
      .first<PolicyRow>();

    clearRateLimitPolicyCache();

    return c.json({ policy });
  });
}
