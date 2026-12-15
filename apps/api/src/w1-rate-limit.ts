import { isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono, MiddlewareHandler, Next } from "hono";
import { randomHex } from "./gateway-auth";
import { securityHeaders } from "./http-guard";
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

/**
 * Checks configured rate_limit_policies and atomically updates rate_limit_events
 * for the given scope and minute window.
 */
export async function consumeRateLimit(
  db: D1Database,
  opts: ConsumeRateLimitOptions,
): Promise<ConsumeRateLimitResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const windowKey = opts.windowKey ?? nowIso.slice(0, 16);
  const fallbackRpm =
    opts.defaultRpm !== undefined && Number.isFinite(opts.defaultRpm)
      ? Math.max(1, Math.floor(opts.defaultRpm))
      : 120;

  const policy = await db
    .prepare(
      `SELECT rpm_limit, burst_limit, blocked_until
       FROM rate_limit_policies
       WHERE scope_type = ? AND scope_id = ?`,
    )
    .bind(opts.scopeType, opts.scopeId)
    .first<{ rpm_limit: number; burst_limit: number; blocked_until: string | null }>();

  const limit = policy ? Math.max(1, policy.rpm_limit) : fallbackRpm;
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
      .bind(windowKey, opts.scopeType, opts.scopeId, nowIso)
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
    .bind(windowKey, opts.scopeType, opts.scopeId, limit, nowIso, limit)
    .first<{ hits: number }>();

  const hits = event?.hits ?? 1;
  const allowed = hits <= limit;
  const remaining = Math.max(0, limit - hits);
  const retryAfterSeconds = allowed ? 0 : secondsUntilNextMinute(nowMs);

  return {
    allowed,
    limit,
    remaining,
    retryAfterSeconds,
  };
}

async function resolveScope(c: Ctx): Promise<{ scopeType: RateLimitScopeType; scopeId: string }> {
  const paramOrg = c.req.param("orgId");
  if (paramOrg && /^[A-Za-z0-9_-]{3,80}$/.test(paramOrg)) {
    return { scopeType: "org", scopeId: paramOrg };
  }
  const pathOrg =
    tenantIdFromPath(c.req.path) ?? /^\/v1\/orgs\/(org_[0-9a-f]{32})(?:\/|$)/.exec(c.req.path)?.[1];
  if (pathOrg && isId(pathOrg, "org")) {
    return { scopeType: "org", scopeId: pathOrg };
  }

  const auth = c.req.header("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (bearer.length > 0) {
    const tokenPrefixHash = (await sha256Hex(bearer)).slice(0, 32);
    return { scopeType: "token", scopeId: tokenPrefixHash };
  }

  const rawIp = c.req.header("cf-connecting-ip")?.split(",", 1)[0]?.trim() || "unknown";
  const ipHash = await sha256Hex(rawIp);
  return { scopeType: "ip", scopeId: ipHash };
}

/**
 * Hono rate-limiting middleware active only when W1_RATE_LIMIT_ENABLED === "1".
 * Sets X-RateLimit-Limit and X-RateLimit-Remaining, returning 429 + Retry-After when exceeded.
 */
export function rateLimitMiddleware(defaultRpm = 120): MiddlewareHandler<EnvVars> {
  return async (c: Ctx, next: Next): Promise<Response | void> => {
    if (!isUltraFlagEnabled(c.env, "W1_RATE_LIMIT_ENABLED") || !c.env?.DB) {
      await next();
      return;
    }

    const scope = await resolveScope(c);
    const result = await consumeRateLimit(c.env.DB, {
      scopeType: scope.scopeType,
      scopeId: scope.scopeId,
      defaultRpm,
    });

    c.header("X-RateLimit-Limit", String(result.limit));
    c.header("X-RateLimit-Remaining", String(result.remaining));

    if (!result.allowed) {
      c.header("Retry-After", String(result.retryAfterSeconds));
      return c.json(
        {
          error: {
            code: "RATE_LIMITED",
            retry_after_seconds: result.retryAfterSeconds,
            request_id: c.get("requestId"),
          },
        },
        429,
      );
    }

    await next();
  };
}

/** Registers W1 rate limit administration routes. */
export function registerW1RateLimitRoutes(app: ApiApp): void {
  app.use("/admin/w1/rate-limits", requireUltraFlag("W1_RATE_LIMIT_ENABLED"));
  app.use("/admin/w1/rate-limits/*", requireUltraFlag("W1_RATE_LIMIT_ENABLED"));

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
