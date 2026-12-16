import { isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono, MiddlewareHandler, Next } from "hono";
import { randomHex } from "./gateway-auth";
import { securityHeaders } from "./http-guard";
import { extractCookieSessionToken } from "./http-principal";
import { verifyPlatformAdmin } from "./platform-admin";
import { tenantIdFromPath } from "./telemetry";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";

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

/**
 * Checks configured rate_limit_policies (supporting rpm_limit + 10s burst_limit)
 * and atomically updates rate_limit_events for the given scope and window.
 */
export async function consumeRateLimit(
  db: D1Database,
  opts: ConsumeRateLimitOptions,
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
  const placeholders = candidateIds.map(() => "?").join(", ");
  const policiesRes = await db
    .prepare(
      `SELECT scope_id, rpm_limit, burst_limit, blocked_until
       FROM rate_limit_policies
       WHERE scope_type = ? AND scope_id IN (${placeholders})`,
    )
    .bind(opts.scopeType, ...candidateIds)
    .all<{
      scope_id: string;
      rpm_limit: number;
      burst_limit: number;
      blocked_until: string | null;
    }>();

  const matchedPolicies = policiesRes.results ?? [];
  const policy =
    matchedPolicies.find((p) => p.scope_id === opts.scopeId) ?? matchedPolicies[0] ?? null;

  const limit = policy ? Math.max(1, policy.rpm_limit) : fallbackRpm;
  const burstLimit = policy ? Math.max(1, policy.burst_limit) : limit;
  const effectiveScopeId = policy?.scope_id ?? opts.scopeId;
  const blockedUntilMs = policy?.blocked_until ? Date.parse(policy.blocked_until) : Number.NaN;

  if (Number.isFinite(blockedUntilMs) && blockedUntilMs > nowMs) {
    await db
      .prepare(
        `INSERT INTO rate_limit_events (window_key, scope_type, scope_id, hits, blocked_hits, updated_at)
         VALUES (?, ?, ?, 1, 1, ?)
         ON CONFLICT(window_key, scope_type, scope_id) DO UPDATE SET
           hits = hits + 1,
           blocked_hits = blocked_hits + 1,
           updated_at = excluded.updated_at`,
      )
      .bind(windowKey, opts.scopeType, effectiveScopeId, nowIso)
      .run();

    return {
      allowed: false,
      limit,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((blockedUntilMs - nowMs) / 1000)),
    };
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

  const cookieSession = extractCookieSessionToken(c.req.header("cookie"));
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
    if (
      !isUltraFlagEnabled(c.env, "W1_RATE_LIMIT_ENABLED") ||
      !c.env?.DB ||
      c.req.path === "/health" ||
      c.req.path === "/healthz" ||
      c.req.path === "/admin" ||
      c.req.path.startsWith("/admin/")
    ) {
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

    let summaryResult: ConsumeRateLimitResult | null = null;
    for (const check of checks) {
      const result = await consumeRateLimit(c.env.DB, {
        scopeType: check.scopeType,
        scopeId: check.scopeId,
        aliasScopeIds: check.aliasScopeIds,
        defaultRpm,
      });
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

    return c.json({ policy });
  });
}
