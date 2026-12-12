import type { Context, Hono } from "hono";
import { isId } from "@ai-company/domain";
import { resolveHttpPrincipal } from "./http-principal";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type App = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

const MAX_BODY = 128_000;
const DODO_API = "https://api.dodopayments.com";

export function registerBillingRoutes(app: App): void {
  app.post("/billing/checkout", (c) => checkout(c));
  app.post("/billing/webhook", (c) => webhook(c));
}

async function checkout(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  if ((c.env as Env & { BILLING_ENABLED?: string }).BILLING_ENABLED !== "1") {
    return c.json(errorBody(requestId, "BILLING_DISABLED", "Billing is not enabled."), 503);
  }
  const key = c.req.header("idempotency-key") ?? "";
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(key)) {
    return c.json(
      errorBody(requestId, "INVALID_IDEMPOTENCY_KEY", "A valid idempotency key is required."),
      400,
    );
  }
  const body = await readJson(c);
  if (!body) return c.json(errorBody(requestId, "INVALID_INPUT", "Checkout body is invalid."), 400);
  const orgId = typeof body.org_id === "string" ? body.org_id : "";
  const planCode = typeof body.plan_code === "string" ? body.plan_code : "";
  if (!isId(orgId, "org") || !/^[a-z][a-z0-9_.-]{1,31}$/.test(planCode)) {
    return c.json(errorBody(requestId, "INVALID_INPUT", "Workspace and plan are required."), 400);
  }
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    undefined,
    "billing.manage",
  );
  if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId) {
    return c.json(errorBody(requestId, "SESSION_INVALID", "An owner session is required."), 401);
  }
  const owner = await c.env.DB.prepare(
    "SELECT 1 AS ok FROM organizations WHERE id=? AND created_by_user_id=? AND status='active'",
  )
    .bind(orgId, principal.actorId)
    .first();
  if (!owner)
    return c.json(
      errorBody(requestId, "OWNER_REQUIRED", "Only the workspace owner can manage billing."),
      403,
    );
  const plan = await c.env.DB.prepare(
    "SELECT code,dodo_product_id FROM billing_plans WHERE code=? AND active=1",
  )
    .bind(planCode)
    .first<{ code: string; dodo_product_id: string }>();
  if (!plan) return c.json(errorBody(requestId, "PLAN_UNAVAILABLE", "Plan is unavailable."), 400);
  type CheckoutRow = {
    org_id: string;
    plan_code: string;
    status: string;
    checkout_url: string | null;
    provider_checkout_id: string | null;
    error_code: string | null;
  };
  let existing = await c.env.DB.prepare(
    "SELECT org_id,plan_code,status,checkout_url,provider_checkout_id,error_code FROM billing_checkout_requests WHERE user_id=? AND idempotency_key=?",
  )
    .bind(principal.actorId, key)
    .first<CheckoutRow>();
  const replay = (row: CheckoutRow) => {
    if (row.org_id !== orgId || row.plan_code !== planCode)
      return c.json(
        errorBody(
          requestId,
          "IDEMPOTENCY_CONFLICT",
          "The idempotency key was already used for another plan.",
        ),
        409,
      );
    return c.json({
      status: row.status,
      checkout_url: row.checkout_url,
      checkout_id: row.provider_checkout_id,
      error_code: row.error_code,
    });
  };
  if (existing) return replay(existing);
  const now = new Date().toISOString();
  try {
    await c.env.DB.prepare(
      "INSERT INTO billing_checkout_requests (user_id,org_id,idempotency_key,plan_code,status,created_at,updated_at) VALUES (?,?,?,?,'pending',?,?)",
    )
      .bind(principal.actorId, orgId, key, planCode, now, now)
      .run();
  } catch {
    // Another request may have claimed the key between the read and insert.
    existing = await c.env.DB.prepare(
      "SELECT org_id,plan_code,status,checkout_url,provider_checkout_id,error_code FROM billing_checkout_requests WHERE user_id=? AND idempotency_key=?",
    )
      .bind(principal.actorId, key)
      .first<CheckoutRow>();
    if (!existing) throw new Error("billing idempotency insert failed");
    return replay(existing);
  }
  const secret = (c.env as Env & { DODO_PAYMENTS_API_KEY?: string }).DODO_PAYMENTS_API_KEY;
  if (!secret) {
    await markCheckout(c, principal.actorId, key, "failed", null, null, "DODO_NOT_CONFIGURED");
    return c.json(
      errorBody(requestId, "DODO_NOT_CONFIGURED", "Billing provider is not configured."),
      503,
    );
  }
  let response: Response;
  try {
    response = await fetch(`${DODO_API}/checkouts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: JSON.stringify({
        product_cart: [{ product_id: plan.dodo_product_id, quantity: 1 }],
        metadata: {
          org_id: orgId,
          user_id: principal.actorId,
          plan_code: planCode,
        },
      }),
    });
  } catch {
    await markCheckout(c, principal.actorId, key, "failed", null, null, "DODO_UNREACHABLE");
    return c.json(
      errorBody(requestId, "DODO_UNREACHABLE", "Billing provider is unavailable."),
      502,
    );
  }
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const url =
    typeof payload.checkout_url === "string"
      ? payload.checkout_url
      : typeof payload.url === "string"
        ? payload.url
        : null;
  const checkoutId =
    typeof payload.checkout_id === "string"
      ? payload.checkout_id
      : typeof payload.id === "string"
        ? payload.id
        : null;
  if (!response.ok || !url || !isDodoCheckoutUrl(url)) {
    await markCheckout(
      c,
      principal.actorId,
      key,
      "failed",
      null,
      checkoutId,
      `DODO_HTTP_${response.status}`,
    );
    return c.json(
      errorBody(requestId, "DODO_CHECKOUT_FAILED", "Hosted checkout could not be created."),
      502,
    );
  }
  await markCheckout(c, principal.actorId, key, "created", url, checkoutId, null);
  return c.json({
    status: "created",
    checkout_url: url,
    checkout_id: checkoutId,
  });
}

async function webhook(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  const raw = await c.req.text();
  if (raw.length > MAX_BODY)
    return c.json(errorBody(requestId, "PAYLOAD_TOO_LARGE", "Webhook payload is too large."), 413);
  const env = c.env as Env & {
    BILLING_ENABLED?: string;
    DODO_PAYMENTS_WEBHOOK_KEY?: string;
  };
  if (env.BILLING_ENABLED !== "1")
    return c.json(errorBody(requestId, "BILLING_DISABLED", "Billing is not enabled."), 503);
  const eventId = c.req.header("webhook-id") ?? "";
  const signature = c.req.header("webhook-signature") ?? "";
  const timestamp = c.req.header("webhook-timestamp") ?? "";
  if (
    !eventId ||
    !signature ||
    !timestamp ||
    !validTimestamp(timestamp) ||
    !(await verifySignature(raw, eventId, timestamp, signature, env.DODO_PAYMENTS_WEBHOOK_KEY))
  ) {
    return c.json(
      errorBody(requestId, "WEBHOOK_UNAUTHORIZED", "Webhook signature was rejected."),
      401,
    );
  }
  const digest = await sha256(raw);
  const inserted = await c.env.DB.prepare(
    "INSERT OR IGNORE INTO billing_webhook_events (dodo_event_id,event_type,payload_sha256,received_at,status) VALUES (?,?,?,?,'received')",
  )
    .bind(eventId, "unknown", digest, new Date().toISOString())
    .run();
  if (inserted.meta?.changes === 0) return c.json({ ok: true, duplicate: true });
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    await failEvent(c, eventId, "MALFORMED_PAYLOAD");
    return c.json(errorBody(requestId, "MALFORMED_PAYLOAD", "Webhook payload is invalid."), 400);
  }
  const type =
    typeof event.type === "string"
      ? event.type
      : typeof event.event_type === "string"
        ? event.event_type
        : "unknown";
  await c.env.DB.prepare("UPDATE billing_webhook_events SET event_type=? WHERE dodo_event_id=?")
    .bind(type, eventId)
    .run();
  const data = (event.data && typeof event.data === "object" ? event.data : event) as Record<
    string,
    unknown
  >;
  const subId =
    typeof data.subscription_id === "string"
      ? data.subscription_id
      : typeof data.id === "string"
        ? data.id
        : "";
  const metadata =
    data.metadata && typeof data.metadata === "object"
      ? (data.metadata as Record<string, unknown>)
      : {};
  const userId = typeof metadata.user_id === "string" ? metadata.user_id : "";
  const orgId = typeof metadata.org_id === "string" ? metadata.org_id : null;
  const planCode = typeof metadata.plan_code === "string" ? metadata.plan_code : "";
  const providerStatus = typeof data.status === "string" ? data.status : type;
  if (!subId || !userId || !planCode) {
    await failEvent(c, eventId, "MISSING_SUBSCRIPTION_METADATA");
    return c.json(
      errorBody(requestId, "MALFORMED_PAYLOAD", "Subscription metadata is required."),
      400,
    );
  }
  const entitlement = entitlementFor(type, providerStatus);
  const now = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO billing_subscriptions (dodo_subscription_id,user_id,org_id,plan_code,provider_status,entitlement_status,current_period_end,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?, ?, ?)
       ON CONFLICT(dodo_subscription_id) DO UPDATE SET user_id=excluded.user_id,org_id=excluded.org_id,plan_code=excluded.plan_code,provider_status=excluded.provider_status,entitlement_status=excluded.entitlement_status,current_period_end=excluded.current_period_end,updated_at=excluded.updated_at`,
    ).bind(
      subId,
      userId,
      orgId,
      planCode,
      providerStatus,
      entitlement,
      typeof data.current_period_end === "string" ? data.current_period_end : null,
      now,
      now,
    ),
    c.env.DB.prepare(
      "UPDATE billing_webhook_events SET status='processed',processed_at=?,error_code=NULL WHERE dodo_event_id=?",
    ).bind(now, eventId),
  ]);
  return c.json({ ok: true });
}

function isDodoCheckoutUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "checkout.dodopayments.com";
  } catch {
    return false;
  }
}

function entitlementFor(type: string, status: string): "active" | "grace" | "revoked" {
  const value = `${type} ${status}`.toLowerCase();
  if (/cancel|expire|fail|revok/.test(value)) return "revoked";
  if (/past.?due|on.?hold|hold/.test(value)) return "grace";
  return "active";
}

async function markCheckout(
  c: Ctx,
  userId: string,
  key: string,
  status: string,
  url: string | null,
  id: string | null,
  error: string | null,
) {
  await c.env.DB.prepare(
    "UPDATE billing_checkout_requests SET status=?,checkout_url=?,provider_checkout_id=?,error_code=?,updated_at=? WHERE user_id=? AND idempotency_key=?",
  )
    .bind(status, url, id, error, new Date().toISOString(), userId, key)
    .run();
}

async function failEvent(c: Ctx, id: string, code: string) {
  await c.env.DB.prepare(
    "UPDATE billing_webhook_events SET status='failed',error_code=? WHERE dodo_event_id=?",
  )
    .bind(code, id)
    .run();
}

async function readJson(c: Ctx): Promise<Record<string, unknown> | null> {
  const length = c.req.header("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > 4096)) return null;
  try {
    const value = await c.req.json();
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function validTimestamp(value: string): boolean {
  const seconds = Number(value);
  return Number.isFinite(seconds) && Math.abs(Date.now() / 1000 - seconds) <= 300;
}

async function verifySignature(
  raw: string,
  id: string,
  timestamp: string,
  header: string,
  secret?: string,
): Promise<boolean> {
  if (!secret) return false;
  const expected = await hmac(secret, `${id}.${timestamp}.${raw}`);
  return header.split(/[\s,]+/).some((part) => {
    const encoded = part.replace(/^v1[=:]/, "");
    try {
      return (
        timingSafeEqual(expected, fromBase64(encoded)) ||
        timingSafeEqual(expected, fromHex(encoded))
      );
    } catch {
      return false;
    }
  });
}

async function hmac(secret: string, value: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}
function fromBase64(value: string): Uint8Array {
  const text = atob(value);
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}
function fromHex(value: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new Error("hex");
  return Uint8Array.from(value.match(/../g)!.map((part) => Number.parseInt(part, 16)));
}
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}
async function sha256(value: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return [...digest].map((part) => part.toString(16).padStart(2, "0")).join("");
}
function errorBody(requestId: string, code: string, message: string) {
  return { error: { code, message, request_id: requestId } };
}
