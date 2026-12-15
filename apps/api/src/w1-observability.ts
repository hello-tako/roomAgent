import { createId, redactSecrets } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { randomHex } from "./gateway-auth";
import { securityHeaders } from "./http-guard";
import { verifyPlatformAdmin } from "./platform-admin";
import { requireUltraFlag } from "./ultra-flags";
import { assertSafeWebhookUrl, protectSigningSecret } from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

const WEBHOOK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,79}$/;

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
  app.use("/admin/w1/telemetry", requireUltraFlag("W1_OBSERVABILITY_ADMIN_ENABLED"));
  app.use("/admin/w1/alert-webhooks", requireUltraFlag("W1_OBSERVABILITY_ADMIN_ENABLED"));
  app.use("/admin/w1/alert-webhooks/*", requireUltraFlag("W1_OBSERVABILITY_ADMIN_ENABLED"));

  app.get("/admin/w1/telemetry", async (c) => {
    const admin = await requireAdmin(c);
    if (!admin) return forbidden(c);

    const rows = await c.env.DB.prepare(
      `SELECT bucket_minute, route_group, request_count, error_5xx_count, do_busy_count,
              queue_depth, max_latency_ms, total_latency_ms, updated_at
       FROM system_request_metrics
       ORDER BY bucket_minute DESC, route_group ASC
       LIMIT 60`,
    ).all<SystemMetricRow>();

    const buckets = rows.results ?? [];
    let totalRequests = 0;
    let errors5xx = 0;
    let doBusy = 0;
    let maxLatencyMs = 0;
    let totalLatencyMs = 0;

    for (const row of buckets) {
      totalRequests += row.request_count;
      errors5xx += row.error_5xx_count;
      doBusy += row.do_busy_count;
      totalLatencyMs += row.total_latency_ms;
      if (row.max_latency_ms > maxLatencyMs) {
        maxLatencyMs = row.max_latency_ms;
      }
    }

    const avgLatencyMs =
      totalRequests > 0 ? Math.round((totalLatencyMs / totalRequests) * 100) / 100 : 0;

    return c.json({
      total_requests: totalRequests,
      errors_5xx: errors5xx,
      do_busy: doBusy,
      max_latency_ms: maxLatencyMs,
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

    const id = createId("whk");
    const signingSecret = `whsec_${randomHex(24)}`;
    const urlEnc = await protectSigningSecret(c.env, urlCheck.url.toString());
    const secretEnc = await protectSigningSecret(c.env, signingSecret);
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
}
