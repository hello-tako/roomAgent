import { createId, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { randomHex } from "./gateway-auth";
import { securityHeaders } from "./http-guard";
import { verifyPlatformAdmin } from "./platform-admin";
import type { AnalyticsEngineDataset } from "./telemetry";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { registerV9OtelEvalGateRoutes } from "./v9-otel-eval-gate";
import {
  assertSafeWebhookUrl,
  fetchWithTimeout,
  hmacSha256Hex,
  protectSigningSecret,
  resolveAndAssertSafeWebhookUrl,
  revealSigningSecret,
  signWebhookPayload,
} from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

const WEBHOOK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,79}$/;
const ALERT_COOLDOWN_MS = 60_000;
const TELEMETRY_WINDOW_MS = 60 * 60_000;

interface SystemMetricRow {
  bucket_minute: string;
  route_group: string;
  request_count: number;
  error_5xx_count: number;
  do_busy_count: number;
  queue_depth: number;
  max_latency_ms: number;
  total_latency_ms: number;
  updated_at: string;
}

interface AlertWebhookRow {
  id: string;
  name: string;
  min_5xx_per_min: number;
  min_p95_ms: number;
  enabled: number;
  last_fired_at: string | null;
  created_at: string;
}

interface AlertWebhookDispatchRow extends AlertWebhookRow {
  url_enc: string;
  secret_enc: string;
}

/**
 * Evaluates recent telemetry buckets against enabled admin alert webhooks and
 * dispatches signed SSRF-checked alert payloads when thresholds breach.
 */
export async function evaluateAndDispatchW1Alerts(
  env: Env,
  nowMs: number = Date.now(),
  fetchImpl: typeof fetch = fetch,
): Promise<{ evaluated: number; fired: number; failed: number }> {
  if (!isUltraFlagEnabled(env, "W1_OBSERVABILITY_ADMIN_ENABLED") || !env?.DB) {
    return { evaluated: 0, fired: 0, failed: 0 };
  }

  const hooksRes = await env.DB.prepare(
    `SELECT id, name, url_enc, secret_enc, min_5xx_per_min, min_p95_ms, enabled, last_fired_at, created_at
     FROM admin_alert_webhooks
     WHERE enabled = 1`,
  ).all<AlertWebhookDispatchRow>();
  const hooks = hooksRes.results ?? [];
  if (hooks.length === 0) {
    return { evaluated: 0, fired: 0, failed: 0 };
  }

  const recentCutoff = new Date(nowMs - 5 * 60_000).toISOString().slice(0, 16);
  const currentMinute = new Date(nowMs).toISOString().slice(0, 16);
  const minuteAgg = await env.DB.prepare(
    `SELECT bucket_minute,
            SUM(request_count) AS requests,
            SUM(error_5xx_count) AS errors_5xx,
            SUM(do_busy_count) AS do_busy,
            MAX(queue_depth) AS max_queue_depth,
            MAX(max_latency_ms) AS max_latency_ms
     FROM system_request_metrics
     WHERE bucket_minute >= ?
     GROUP BY bucket_minute
     ORDER BY CASE WHEN bucket_minute < ? THEN 0 ELSE 1 END, bucket_minute DESC
     LIMIT 1`,
  )
    .bind(recentCutoff, currentMinute)
    .first<{
      bucket_minute: string;
      requests: number;
      errors_5xx: number;
      do_busy: number;
      max_queue_depth: number;
      max_latency_ms: number;
    }>();

  if (!minuteAgg) {
    return { evaluated: hooks.length, fired: 0, failed: 0 };
  }

  const cooldownCutoffIso = new Date(nowMs - ALERT_COOLDOWN_MS).toISOString();
  const nowIso = new Date(nowMs).toISOString();
  let fired = 0;
  let failed = 0;

  for (const hook of hooks) {
    if (hook.last_fired_at && hook.last_fired_at > cooldownCutoffIso) {
      continue;
    }
    const breach5xx = (minuteAgg.errors_5xx ?? 0) >= hook.min_5xx_per_min;
    const breachLatency = (minuteAgg.max_latency_ms ?? 0) >= hook.min_p95_ms;
    if (!breach5xx && !breachLatency) {
      continue;
    }

    try {
      const targetUrl = await revealSigningSecret(env, hook.url_enc);
      const signingSecret = await revealSigningSecret(env, hook.secret_enc);
      const safeUrl = await resolveAndAssertSafeWebhookUrl(targetUrl, fetchImpl);
      if (!safeUrl.ok) {
        failed += 1;
        continue;
      }

      const body = JSON.stringify({
        event: "kumiro.w1.alert_threshold_breach",
        webhook_id: hook.id,
        bucket_minute: minuteAgg.bucket_minute,
        metrics: {
          requests: minuteAgg.requests,
          errors_5xx: minuteAgg.errors_5xx,
          do_busy: minuteAgg.do_busy,
          queue_depth: minuteAgg.max_queue_depth,
          max_latency_ms: minuteAgg.max_latency_ms,
        },
        thresholds: {
          min_5xx_per_min: hook.min_5xx_per_min,
          min_p95_ms: hook.min_p95_ms,
        },
        triggered_at: nowIso,
      });
      const unixSec = Math.floor(nowMs / 1000);
      const standardSignature = await signWebhookPayload(signingSecret, unixSec, body);
      const signature = await hmacSha256Hex(signingSecret, `${nowIso}.${body}`);
      const res = await fetchWithTimeout(
        fetchImpl,
        safeUrl.url.toString(),
        {
          method: "POST",
          redirect: "manual",
          headers: {
            "content-type": "application/json",
            "x-kumiro-timestamp": nowIso,
            "x-kumiro-signature": standardSignature,
            "x-kumiro-signature-256": `sha256=${signature}`,
          },
          body,
        },
        5_000,
      );
      if (res.ok) {
        await env.DB.prepare(
          `UPDATE admin_alert_webhooks SET last_fired_at = ?, updated_at = ? WHERE id = ?`,
        )
          .bind(nowIso, nowIso, hook.id)
          .run();
        fired += 1;
      } else {
        failed += 1;
      }
    } catch {
      failed += 1;
    }
  }

  return { evaluated: hooks.length, fired, failed };
}

function applyAdminSecurityHeaders(c: Ctx): void {
  securityHeaders(c);
  c.header("cache-control", "no-store");
}

async function requireAdmin(c: Ctx): Promise<{ email: string } | null> {
  applyAdminSecurityHeaders(c);
  return verifyPlatformAdmin(c);
}

function forbidden(c: Ctx): Response {
  return c.json(
    {
      error: {
        code: "FORBIDDEN",
        message: "Access denied.",
        request_id: c.get("requestId"),
      },
    },
    403,
  );
}

function invalidInput(c: Ctx, message: string, code = "INVALID_INPUT"): Response {
  return c.json(
    {
      error: {
        code,
        message,
        request_id: c.get("requestId"),
      },
    },
    400,
  );
}

/** Registers W1 platform observability and alert webhook admin routes. */
export function registerW1ObservabilityRoutes(app: ApiApp): void {
  const requireAdminGuard: MiddlewareHandler<EnvVars> = async (c, next) => {
    const admin = await requireAdmin(c);
    if (!admin) {
      return forbidden(c);
    }
    await next();
  };
  const requireObsFlag = requireUltraFlag("W1_OBSERVABILITY_ADMIN_ENABLED");

  app.use("/admin/w1/telemetry", requireAdminGuard, requireObsFlag);
  app.use("/admin/w1/alert-webhooks", requireAdminGuard, requireObsFlag);
  app.use("/admin/w1/alert-webhooks/*", requireAdminGuard, requireObsFlag);

  app.get("/admin/w1/telemetry", async (c) => {
    const admin = await requireAdmin(c);
    if (!admin) return forbidden(c);

    const sinceMinute = new Date(Date.now() - TELEMETRY_WINDOW_MS).toISOString().slice(0, 16);
    const rows = await c.env.DB.prepare(
      `SELECT bucket_minute, route_group, request_count, error_5xx_count, do_busy_count,
              queue_depth, max_latency_ms, total_latency_ms, updated_at
       FROM system_request_metrics
       WHERE bucket_minute >= ?
       ORDER BY bucket_minute DESC, route_group ASC
       LIMIT 500`,
    )
      .bind(sinceMinute)
      .all<SystemMetricRow>();

    const buckets = rows.results ?? [];
    let totalRequests = 0;
    let errors5xx = 0;
    let doBusy = 0;
    let maxLatencyMs = 0;
    let totalLatencyMs = 0;
    const weightedMaxSamples: number[] = [];

    for (const row of buckets) {
      totalRequests += row.request_count;
      errors5xx += row.error_5xx_count;
      doBusy += row.do_busy_count;
      totalLatencyMs += row.total_latency_ms;
      if (row.max_latency_ms > maxLatencyMs) {
        maxLatencyMs = row.max_latency_ms;
      }
      weightedMaxSamples.push(row.max_latency_ms);
    }

    weightedMaxSamples.sort((a, b) => a - b);
    const p95LatencyMs =
      weightedMaxSamples.length > 0
        ? (weightedMaxSamples[Math.ceil(weightedMaxSamples.length * 0.95) - 1] ?? maxLatencyMs)
        : 0;
    const avgLatencyMs =
      totalRequests > 0 ? Math.round((totalLatencyMs / totalRequests) * 100) / 100 : 0;

    const waeBinding = (c.env as Env & { METRICS?: AnalyticsEngineDataset }).METRICS;
    const telemetryBackend =
      isUltraFlagEnabled(c.env, "V9_EDGE_PERF_ENABLED") &&
      typeof waeBinding?.writeDataPoint === "function"
        ? "analytics_engine"
        : "d1";

    return c.json({
      telemetry_backend: telemetryBackend,
      total_requests: totalRequests,
      errors_5xx: errors5xx,
      do_busy: doBusy,
      max_latency_ms: maxLatencyMs,
      p95_latency_ms: p95LatencyMs,
      avg_latency_ms: avgLatencyMs,
      buckets,
    });
  });

  app.get("/admin/w1/alert-webhooks", async (c) => {
    const admin = await requireAdmin(c);
    if (!admin) return forbidden(c);

    const rows = await c.env.DB.prepare(
      `SELECT id, name, min_5xx_per_min, min_p95_ms, enabled, last_fired_at, created_at
       FROM admin_alert_webhooks
       ORDER BY created_at DESC, id ASC
       LIMIT 100`,
    ).all<AlertWebhookRow>();

    return c.json({
      webhooks: (rows.results ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        min_5xx_per_min: row.min_5xx_per_min,
        min_p95_ms: row.min_p95_ms,
        enabled: row.enabled === 1,
        last_fired_at: row.last_fired_at,
        created_at: row.created_at,
      })),
    });
  });

  app.post("/admin/w1/alert-webhooks", async (c) => {
    const admin = await requireAdmin(c);
    if (!admin) return forbidden(c);

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return invalidInput(c, "Invalid JSON body.");
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return invalidInput(c, "Expected JSON object body.");
    }
    const body = rawBody as Record<string, unknown>;

    const rawName = typeof body.name === "string" ? body.name.trim() : "";
    if (
      rawName.length < 1 ||
      rawName.length > 100 ||
      redactSecrets(rawName) !== rawName ||
      Array.from(rawName).some((ch) => ch.charCodeAt(0) < 32)
    ) {
      return invalidInput(c, "Valid webhook name (1-100 printable chars) is required.");
    }

    const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
    const urlCheck = assertSafeWebhookUrl(rawUrl);
    if (!urlCheck.ok) {
      return invalidInput(c, "Webhook URL was rejected by security policy.", urlCheck.reason);
    }

    const min5xx = body.min_5xx_per_min === undefined ? 5 : body.min_5xx_per_min;
    if (
      typeof min5xx !== "number" ||
      !Number.isSafeInteger(min5xx) ||
      min5xx < 1 ||
      min5xx > 1_000_000
    ) {
      return invalidInput(c, "min_5xx_per_min must be an integer >= 1.");
    }

    const minP95 = body.min_p95_ms === undefined ? 1000 : body.min_p95_ms;
    if (
      typeof minP95 !== "number" ||
      !Number.isSafeInteger(minP95) ||
      minP95 < 50 ||
      minP95 > 300_000
    ) {
      return invalidInput(c, "min_p95_ms must be an integer >= 50.");
    }

    const enabledBool = body.enabled === undefined ? true : body.enabled;
    if (typeof enabledBool !== "boolean") {
      return invalidInput(c, "enabled must be a boolean.");
    }

    const encSecret =
      (c.env as Env & { WEBHOOK_ENCRYPTION_KEY?: string }).WEBHOOK_ENCRYPTION_KEY?.trim() ?? "";
    if (encSecret.length < 16) {
      return c.json(
        {
          error: {
            code: "WEBHOOK_ENCRYPTION_KEY_MISSING",
            message: "WEBHOOK_ENCRYPTION_KEY (>=16 chars) is required for alert webhooks.",
            request_id: c.get("requestId"),
          },
        },
        503,
      );
    }

    const idemKey =
      (c.req.header("x-idempotency-key") ?? c.req.header("idempotency-key"))?.trim() ?? "";
    const id =
      idemKey.length > 0
        ? `whk_${(await sha256Hex(`alert:${idemKey}`)).slice(0, 28)}`
        : createId("whk");

    if (idemKey.length > 0) {
      const existing = await c.env.DB.prepare(
        `SELECT id, name, min_5xx_per_min, min_p95_ms, enabled, last_fired_at, created_at
         FROM admin_alert_webhooks WHERE id = ?`,
      )
        .bind(id)
        .first<AlertWebhookRow>();
      if (existing) {
        return c.json(
          {
            id: existing.id,
            name: existing.name,
            min_5xx_per_min: existing.min_5xx_per_min,
            min_p95_ms: existing.min_p95_ms,
            enabled: existing.enabled === 1,
            last_fired_at: existing.last_fired_at,
            created_at: existing.created_at,
            replayed: true,
          },
          200,
        );
      }
    }

    const signingSecret = `whsec_${randomHex(24)}`;
    const urlEnc = await protectSigningSecret(c.env, urlCheck.url.toString());
    const secretEnc = await protectSigningSecret(c.env, signingSecret);
    if (!urlEnc.startsWith("enc:v1:") || !secretEnc.startsWith("enc:v1:")) {
      return c.json(
        {
          error: {
            code: "WEBHOOK_ENCRYPTION_KEY_MISSING",
            message: "Refusing unencrypted alert webhook storage.",
            request_id: c.get("requestId"),
          },
        },
        503,
      );
    }
    const now = new Date().toISOString();
    const enabledVal = enabledBool ? 1 : 0;

    await c.env.DB.prepare(
      `INSERT INTO admin_alert_webhooks
         (id, name, url_enc, secret_enc, min_5xx_per_min, min_p95_ms, enabled, created_by, last_fired_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    )
      .bind(id, rawName, urlEnc, secretEnc, min5xx, minP95, enabledVal, admin.email, now, now)
      .run();

    return c.json(
      {
        id,
        name: rawName,
        min_5xx_per_min: min5xx,
        min_p95_ms: minP95,
        enabled: enabledBool,
        last_fired_at: null,
        created_at: now,
        signing_secret: signingSecret,
      },
      201,
    );
  });

  app.post("/admin/w1/alert-webhooks/evaluate", async (c) => {
    const admin = await requireAdmin(c);
    if (!admin) return forbidden(c);
    const result = await evaluateAndDispatchW1Alerts(c.env);
    return c.json(result);
  });

  app.delete("/admin/w1/alert-webhooks/:id", async (c) => {
    const admin = await requireAdmin(c);
    if (!admin) return forbidden(c);

    const id = c.req.param("id");
    if (!WEBHOOK_ID_RE.test(id)) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Alert webhook was not found.",
            request_id: c.get("requestId"),
          },
        },
        404,
      );
    }

    const res = await c.env.DB.prepare(`DELETE FROM admin_alert_webhooks WHERE id = ?`)
      .bind(id)
      .run();

    if ((res.meta?.changes ?? 0) !== 1) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Alert webhook was not found.",
            request_id: c.get("requestId"),
          },
        },
        404,
      );
    }

    return c.json({ id, deleted: true });
  });

  registerV9OtelEvalGateRoutes(app);
}
