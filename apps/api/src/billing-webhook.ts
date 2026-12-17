import { flagOn, isId, sha256Hex, type BillingInterval } from "@ai-company/domain";
import type { Context } from "hono";
import { TEAM_MAX_SEATS, TEAM_MIN_SEATS } from "./billing-plans";
import {
  DAY_MS,
  DODO_CUSTOMER_ID_RE,
  DODO_SUBSCRIPTION_ID_RE,
  REFUND_WINDOW_DAYS,
  billingErrorBody,
  computeExtendedPlanAmountCents,
  enqueueDomainQueueMessage,
  getOrgBillingHistory,
  getPrimarySubscriptionRow,
  getSubscriptionByDodoId,
  isRowCurrentlyEntitled,
  listOrgSubscriptions,
  normalizeRowInterval,
  normalizeRowSeats,
  normalizeRowTier,
  normalizeUnifiedStatus,
  notifyBillingStateMutated,
  parseBillingInterval,
  parseExtendedTier,
  resolveOrgOwnerContact,
  resolvePlanForProductId,
  sanitizeExternalHttpUrl,
  toDbPlanCode,
  type BillingEnv,
  type BillingHttpStatus,
  type BillingInvoiceRow,
  type BillingSubscriptionRow,
  type ExtendedPlanTier,
  type UnifiedSubscriptionStatus,
} from "./billing-service";
import { graceUntil } from "./entitlements";
import { randomHex } from "./gateway-auth";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { resolveW7HumanRole } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const MAX_WEBHOOK_BODY = 128_000;
const WEBHOOK_TOLERANCE_SECONDS = 300;
const EVENT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export const SUBSCRIPTION_EVENTS = new Set([
  "subscription.created",
  "subscription.active",
  "subscription.renewed",
  "subscription.updated",
  "subscription.plan_changed",
  "subscription.on_hold",
  "subscription.failed",
  "subscription.cancelled",
  "subscription.expired",
]);

export const PAYMENT_EVENTS = new Set([
  "payment.succeeded",
  "payment.failed",
  "payment.processing",
  "payment.cancelled",
]);

export const REFUND_EVENTS = new Set(["refund.succeeded", "refund.failed"]);

const ACKNOWLEDGED_PREFIXES = ["license_key."];

type WebhookOutcome = {
  status: BillingHttpStatus;
  body: Record<string, unknown>;
  error?: string;
  releaseClaim?: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function str(value: unknown, maxLen = 256): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLen ? trimmed : null;
}

function nonNegInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parseLocale(value: unknown): "en" | "vi" | "ja" {
  if (value === "vi" || value === "ja" || value === "en") return value;
  return "en";
}

function parseIsoTimestamp(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    if (/^\d{1,12}$/.test(trimmed)) {
      return new Date(Number(trimmed) * 1000).toISOString();
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value >= 1e12 ? value : value * 1000;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

function resolveEventTime(
  event: Record<string, unknown>,
  data: Record<string, unknown>,
  headerTimestamp: string,
  fallbackIso: string,
): string {
  return (
    parseIsoTimestamp(event.timestamp) ??
    parseIsoTimestamp(event.created_at) ??
    parseIsoTimestamp(data.timestamp) ??
    parseIsoTimestamp(data.created_at) ??
    (/^\d{1,12}$/.test(headerTimestamp)
      ? new Date(Number(headerTimestamp) * 1000).toISOString()
      : fallbackIso)
  );
}

function validTimestamp(value: string): boolean {
  if (!/^\d{1,12}$/.test(value)) return false;
  return Math.abs(Date.now() / 1000 - Number(value)) <= WEBHOOK_TOLERANCE_SECONDS;
}

function fromBase64(value: string): Uint8Array {
  const text = atob(value);
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

async function hmacSha256(secret: Uint8Array, value: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    secret,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}

export function webhookKeyBytes(secret?: string): Uint8Array | null {
  const value = secret?.trim();
  if (!value) return null;
  if (value.startsWith("whsec_")) {
    try {
      const bytes = fromBase64(value.slice("whsec_".length));
      return bytes.length >= 16 ? bytes : null;
    } catch {
      return null;
    }
  }
  return new TextEncoder().encode(value);
}

/**
 * Standard Webhooks (Dodo): HMAC-SHA256 over `${id}.${timestamp}.${body}` keyed with the
 * base64-decoded part of `whsec_<base64>`. Header: space-separated `v1,<base64>`.
 */
export async function verifyStandardWebhook(
  raw: string,
  id: string,
  timestamp: string,
  header: string,
  secret?: string,
): Promise<boolean> {
  const key = webhookKeyBytes(secret);
  if (!key) return false;
  const expected = await hmacSha256(key, `${id}.${timestamp}.${raw}`);
  let matched = false;
  for (const part of header.trim().split(/\s+/)) {
    const comma = part.indexOf(",");
    if (comma <= 0 || part.slice(0, comma) !== "v1") continue;
    try {
      if (timingSafeEqual(expected, fromBase64(part.slice(comma + 1)))) matched = true;
    } catch {
      // ignore malformed candidates
    }
  }
  return matched;
}

export function entitlementForStatus(
  type: string,
  status: string | null,
): "active" | "grace" | "revoked" {
  const s = (status ?? "").toLowerCase();
  if (s === "active" || s === "trialing") return "active";
  if (s === "on_hold" || s === "failed" || s === "past_due") return "grace";
  if (s === "cancelled" || s === "canceled" || s === "expired" || s === "pending") return "revoked";
  if (type === "subscription.active" || type === "subscription.renewed") return "active";
  if (type === "subscription.on_hold" || type === "subscription.failed") return "grace";
  return "revoked";
}

function eventProcessedStatement(
  db: D1Database,
  eventId: string,
  type: string,
  digest: string,
  errorCode: string | null,
): D1PreparedStatement {
  const nowIso = new Date().toISOString();
  return db
    .prepare(
      `INSERT INTO billing_webhook_events
         (dodo_event_id, event_type, payload_sha256, received_at, processed_at, status, error_code)
       VALUES (?, ?, ?, ?, ?, 'processed', ?)
       ON CONFLICT(dodo_event_id) DO UPDATE SET
         event_type = excluded.event_type,
         payload_sha256 = excluded.payload_sha256,
         processed_at = excluded.processed_at,
         status = 'processed',
         error_code = excluded.error_code`,
    )
    .bind(eventId, type, digest, nowIso, nowIso, errorCode);
}

async function releaseWebhookClaim(db: D1Database, eventId: string): Promise<void> {
  await db
    .prepare(`DELETE FROM billing_webhook_events WHERE dodo_event_id = ?`)
    .bind(eventId)
    .run()
    .catch(() => {});
}

async function markWebhookProcessed(
  db: D1Database,
  eventId: string,
  type: string,
  digest: string,
  errorCode: string | null = null,
): Promise<void> {
  await eventProcessedStatement(db, eventId, type, digest, errorCode).run();
}

function extractCustomerId(data: Record<string, unknown>): string | null {
  const customer = isRecord(data.customer) ? data.customer : null;
  const raw = str(customer?.customer_id) ?? str(data.customer_id);
  return raw && DODO_CUSTOMER_ID_RE.test(raw) ? raw : null;
}

function extractCustomerEmail(data: Record<string, unknown>): string | null {
  const customer = isRecord(data.customer) ? data.customer : null;
  const raw = str(customer?.email) ?? str(data.customer_email);
  return raw && raw.includes("@") ? raw.toLowerCase() : null;
}

function extractInvoiceFields(
  env: BillingEnv,
  data: Record<string, unknown>,
  metadata: Record<string, unknown>,
  fallbackTier: ExtendedPlanTier,
  fallbackInterval: BillingInterval,
  fallbackSeats: number,
) {
  const paymentId = str(data.payment_id);
  const explicitInvoiceId = str(data.invoice_id);
  const dodoInvoiceId = explicitInvoiceId ?? paymentId;
  const parsedTotal =
    nonNegInt(data.total_amount) ?? nonNegInt(data.amount) ?? nonNegInt(data.amount_cents);
  const totalCents =
    parsedTotal ??
    computeExtendedPlanAmountCents(env, fallbackTier, fallbackInterval, fallbackSeats);
  const taxCents = nonNegInt(data.tax) ?? nonNegInt(data.tax_amount) ?? 0;
  const subtotalCents =
    nonNegInt(data.subtotal) ??
    nonNegInt(data.subtotal_amount) ??
    Math.max(0, totalCents - taxCents);
  const receiptUrl = sanitizeExternalHttpUrl(data.receipt_url ?? data.invoice_url);
  const invoicePdfUrl = sanitizeExternalHttpUrl(data.invoice_pdf_url ?? data.invoice_url);
  const rawLineItems = Array.isArray(data.line_items)
    ? data.line_items
    : Array.isArray(data.product_cart)
      ? data.product_cart
      : null;
  const lineItemsJson = rawLineItems ? JSON.stringify(rawLineItems).slice(0, 16_000) : null;
  const metaSeats = nonNegInt(metadata.seats ?? data.quantity);
  const seatQuantity =
    metaSeats && metaSeats >= 1 ? Math.min(metaSeats, TEAM_MAX_SEATS) : fallbackSeats;

  return {
    paymentId,
    explicitInvoiceId,
    dodoInvoiceId,
    totalCents,
    taxCents,
    subtotalCents,
    currency: "USD" as const,
    receiptUrl,
    invoicePdfUrl,
    lineItemsJson,
    seatQuantity,
  };
}

/**
 * Strictly matches an invoice by `dodo_payment_id` (with optional fallback `dodo_invoice_id`).
 * NEVER falls back to `ORDER BY created_at DESC LIMIT 1`.
 */
async function findInvoiceStrictly(
  db: D1Database,
  paymentId: string | null,
  dodoInvoiceId: string | null,
): Promise<BillingInvoiceRow | null> {
  if (paymentId) {
    const byPayment = await db
      .prepare(`SELECT * FROM w7_billing_invoices WHERE dodo_payment_id = ? LIMIT 1`)
      .bind(paymentId)
      .first<BillingInvoiceRow>();
    if (byPayment) return byPayment;
  }
  if (dodoInvoiceId) {
    const byInvoice = await db
      .prepare(`SELECT * FROM w7_billing_invoices WHERE dodo_invoice_id = ? LIMIT 1`)
      .bind(dodoInvoiceId)
      .first<BillingInvoiceRow>();
    if (byInvoice) return byInvoice;
  }
  return null;
}

async function upsertInvoiceByPayment(
  db: D1Database,
  input: {
    orgId: string;
    paymentId: string | null;
    dodoInvoiceId: string | null;
    planCode: string;
    billingInterval: BillingInterval;
    seatQuantity: number;
    subtotalCents: number;
    taxCents: number;
    totalCents: number;
    status: "paid" | "payment_failed" | "processing" | "cancelled";
    reason: string;
    trialEndsAt: string | null;
    refundableUntil: string | null;
    receiptUrl: string | null;
    invoicePdfUrl: string | null;
    lineItemsJson: string | null;
    nowIso: string;
  },
): Promise<{ ok: true; invoiceId: string } | { ok: false; code: "ORG_INVOICE_MISMATCH" }> {
  const existing = await findInvoiceStrictly(db, input.paymentId, input.dodoInvoiceId);
  if (existing) {
    if (existing.org_id !== input.orgId) {
      return { ok: false, code: "ORG_INVOICE_MISMATCH" };
    }
    const nextStatus =
      existing.status === "refunded" || existing.refund_status === "succeeded"
        ? existing.status
        : input.status;
    const nextInvoiceId =
      existing.dodo_invoice_id ??
      (input.dodoInvoiceId && input.dodoInvoiceId !== existing.dodo_invoice_id
        ? input.dodoInvoiceId
        : null);
    await db
      .prepare(
        `UPDATE w7_billing_invoices
         SET dodo_payment_id = COALESCE(dodo_payment_id, ?),
             dodo_invoice_id = COALESCE(dodo_invoice_id, ?),
             plan_code = COALESCE(NULLIF(?, ''), plan_code),
             billing_interval = ?,
             seat_quantity = ?,
             amount_cents = ?,
             subtotal_cents = ?,
             tax_cents = ?,
             total_cents = ?,
             status = ?,
             reason = ?,
             receipt_url = COALESCE(?, receipt_url),
             invoice_pdf_url = COALESCE(?, invoice_pdf_url),
             line_items_json = COALESCE(?, line_items_json),
             refundable_until = COALESCE(refundable_until, ?),
             updated_at = ?
         WHERE id = ? AND org_id = ?`,
      )
      .bind(
        input.paymentId,
        nextInvoiceId,
        input.planCode,
        input.billingInterval,
        input.seatQuantity,
        input.totalCents,
        input.subtotalCents,
        input.taxCents,
        input.totalCents,
        nextStatus,
        input.reason,
        input.receiptUrl,
        input.invoicePdfUrl,
        input.lineItemsJson,
        input.refundableUntil,
        input.nowIso,
        existing.id,
        input.orgId,
      )
      .run();
    return { ok: true, invoiceId: existing.id };
  }

  const id = `inv_${randomHex(12)}`;
  await db
    .prepare(
      `INSERT INTO w7_billing_invoices (
         id, org_id, dodo_invoice_id, dodo_payment_id, plan_code, billing_interval, seat_quantity,
         amount_cents, subtotal_cents, tax_cents, total_cents, currency, status, reason,
         trial_ends_at, refundable_until, refunded_cents, refund_status, dispute_status,
         receipt_url, invoice_pdf_url, line_items_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, 0, 'none', 'none', ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.orgId,
      input.dodoInvoiceId,
      input.paymentId,
      input.planCode,
      input.billingInterval,
      input.seatQuantity,
      input.totalCents,
      input.subtotalCents,
      input.taxCents,
      input.totalCents,
      input.status,
      input.reason,
      input.trialEndsAt,
      input.refundableUntil,
      input.receiptUrl,
      input.invoicePdfUrl,
      input.lineItemsJson,
      input.nowIso,
      input.nowIso,
    )
    .run();
  return { ok: true, invoiceId: id };
}

function isStaleEvent(existing: BillingSubscriptionRow | null, eventAt: string): boolean {
  if (!existing?.last_event_at) return false;
  const prevMs = Date.parse(existing.last_event_at);
  const nextMs = Date.parse(eventAt);
  if (!Number.isFinite(prevMs) || !Number.isFinite(nextMs)) {
    return eventAt < existing.last_event_at;
  }
  return nextMs < prevMs;
}

/**
 * Single unified Dodo Payments webhook handler invoked by BOTH `POST /billing/webhook`
 * and `POST /billing/v2/webhook`.
 */
export async function handleDodoWebhook(
  c: Ctx,
  options: { requireBillingEnabled?: boolean } = {},
): Promise<Response> {
  const requestId = c.get("requestId") ?? `req_${randomHex(8)}`;
  const e = c.env as BillingEnv;

  if (options.requireBillingEnabled !== false && !flagOn(e.BILLING_ENABLED)) {
    return c.json(billingErrorBody(requestId, "BILLING_DISABLED", "Billing is not enabled."), 503);
  }

  const raw = await c.req.text();
  if (raw.length > MAX_WEBHOOK_BODY) {
    return c.json(
      billingErrorBody(requestId, "PAYLOAD_TOO_LARGE", "Webhook payload is too large."),
      413,
    );
  }

  const eventId = c.req.header("webhook-id") ?? "";
  const signature = c.req.header("webhook-signature") ?? "";
  const timestamp = c.req.header("webhook-timestamp") ?? "";
  if (
    !EVENT_ID_RE.test(eventId) ||
    !signature ||
    !validTimestamp(timestamp) ||
    !(await verifyStandardWebhook(raw, eventId, timestamp, signature, e.DODO_PAYMENTS_WEBHOOK_KEY))
  ) {
    return c.json(
      billingErrorBody(requestId, "WEBHOOK_UNAUTHORIZED", "Webhook signature was rejected."),
      401,
    );
  }

  const digest = await sha256Hex(raw);
  const receivedAt = new Date().toISOString();
  const claimed = await c.env.DB.prepare(
    `INSERT INTO billing_webhook_events (dodo_event_id, event_type, payload_sha256, received_at, status)
     VALUES (?, 'unknown', ?, ?, 'received')
     ON CONFLICT(dodo_event_id) DO UPDATE SET
       payload_sha256 = excluded.payload_sha256,
       received_at = excluded.received_at,
       status = 'received',
       error_code = NULL
     WHERE billing_webhook_events.status = 'failed'`,
  )
    .bind(eventId, digest, receivedAt)
    .run();

  if ((claimed.meta.changes ?? 0) === 0) {
    return c.json({ ok: true, duplicate: true }, 200);
  }

  let eventType = "unknown";
  let outcome: WebhookOutcome;
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      await releaseWebhookClaim(c.env.DB, eventId);
      return c.json(
        billingErrorBody(requestId, "MALFORMED_PAYLOAD", "Webhook payload is invalid JSON."),
        400,
      );
    }
    if (!isRecord(parsed)) {
      await releaseWebhookClaim(c.env.DB, eventId);
      return c.json(
        billingErrorBody(requestId, "MALFORMED_PAYLOAD", "Webhook payload must be a JSON object."),
        400,
      );
    }
    eventType = str(parsed.type, 64) ?? "unknown";
    outcome = await processUnifiedWebhookEvent(
      c.env,
      e,
      requestId,
      parsed,
      eventType,
      eventId,
      digest,
      timestamp,
    );
  } catch (error) {
    // Delete the idempotency claim on unexpected/D1 errors so Dodo can safely retry.
    await releaseWebhookClaim(c.env.DB, eventId);
    console.error(
      JSON.stringify({
        event: "billing.webhook_error",
        request_id: requestId,
        type: eventType,
        message: error instanceof Error ? error.message.slice(0, 200) : "error",
      }),
    );
    return c.json(
      billingErrorBody(requestId, "WEBHOOK_PROCESSING_FAILED", "Webhook will be retried."),
      500,
    );
  }

  if (outcome.releaseClaim) {
    await releaseWebhookClaim(c.env.DB, eventId);
  }
  if (outcome.error) {
    console.warn(
      JSON.stringify({
        event: "billing.webhook_rejected",
        request_id: requestId,
        type: eventType,
        code: outcome.error,
      }),
    );
  }
  return c.json(outcome.body, outcome.status);
}

async function processUnifiedWebhookEvent(
  env: Env,
  e: BillingEnv,
  requestId: string,
  event: Record<string, unknown>,
  type: string,
  eventId: string,
  digest: string,
  headerTimestamp: string,
): Promise<WebhookOutcome> {
  const reject = (
    code: string,
    message: string,
    status: BillingHttpStatus = 422,
  ): WebhookOutcome => ({
    status,
    body: billingErrorBody(requestId, code, message),
    error: code,
    releaseClaim: true,
  });

  const isSubEvent = SUBSCRIPTION_EVENTS.has(type);
  const isPayEvent = PAYMENT_EVENTS.has(type);
  const isRefundEvent = REFUND_EVENTS.has(type);
  const isDisputeEvent = type.startsWith("dispute.") && type.length > "dispute.".length;

  if (!isSubEvent && !isPayEvent && !isRefundEvent && !isDisputeEvent) {
    const known = ACKNOWLEDGED_PREFIXES.some((p) => type.startsWith(p));
    await markWebhookProcessed(
      env.DB,
      eventId,
      type,
      digest,
      known ? "ACKNOWLEDGED" : "IGNORED_EVENT_TYPE",
    );
    return { status: 200, body: { ok: true, ignored: true } };
  }

  const data = isRecord(event.data) ? event.data : {};
  const metadata = isRecord(data.metadata) ? data.metadata : {};
  const now = new Date();
  const nowIso = now.toISOString();
  const eventAt = resolveEventTime(event, data, headerTimestamp, nowIso);
  const customerId = extractCustomerId(data);

  // If product_id is supplied, it MUST match a configured DODO_PRODUCT_* env var.
  const rawProductId = str(data.product_id);
  const mappedProduct = rawProductId
    ? resolvePlanForProductId(e, rawProductId, { allowExtended: true })
    : null;
  if (rawProductId && !mappedProduct) {
    return reject("UNKNOWN_PRODUCT_ID", `Unrecognized product_id: ${rawProductId}.`, 422);
  }

  const rawSubId = str(data.subscription_id);
  if (rawSubId && !DODO_SUBSCRIPTION_ID_RE.test(rawSubId)) {
    return reject("MISSING_SUBSCRIPTION", "Invalid subscription_id format.", 422);
  }
  const subId = rawSubId;

  const metaOrgRaw = metadata.org_id ?? event.org_id;
  const metaOrgId = typeof metaOrgRaw === "string" && isId(metaOrgRaw, "org") ? metaOrgRaw : null;
  const existingBySubId = subId ? await getSubscriptionByDodoId(env.DB, subId) : null;
  if (existingBySubId?.org_id && metaOrgId && existingBySubId.org_id !== metaOrgId) {
    return reject(
      "ORG_SUBSCRIPTION_MISMATCH",
      "Webhook subscription_id belongs to a different organization.",
      422,
    );
  }

  const orgId: string | null = existingBySubId?.org_id ?? metaOrgId;

  if (isSubEvent) {
    return handleSubscriptionEvent({
      env,
      e,
      type,
      eventId,
      digest,
      data,
      metadata,
      subId,
      existingBySubId,
      orgId,
      customerId,
      rawProductId,
      mappedProduct,
      eventAt,
      now,
      nowIso,
      reject,
    });
  }

  if (isPayEvent) {
    return handlePaymentEvent({
      env,
      e,
      type,
      eventId,
      digest,
      data,
      metadata,
      subId,
      existingBySubId,
      orgId,
      customerId,
      mappedProduct,
      eventAt,
      now,
      nowIso,
      reject,
    });
  }

  if (isRefundEvent) {
    return handleRefundEvent({
      env,
      type,
      eventId,
      digest,
      data,
      subId,
      metaOrgId,
      eventAt,
      nowIso,
      reject,
    });
  }

  return handleDisputeEvent({
    env,
    type,
    eventId,
    digest,
    data,
    subId,
    metaOrgId,
    nowIso,
    reject,
  });
}

async function resolveAndVerifyOrgUser(
  env: Env,
  orgId: string,
  metaUserIdRaw: unknown,
  reject: (code: string, message: string, status?: BillingHttpStatus) => WebhookOutcome,
): Promise<
  { ok: true; userId: string; ownerUserId: string } | { ok: false; outcome: WebhookOutcome }
> {
  const org = await env.DB.prepare(
    `SELECT id, created_by_user_id, status FROM organizations WHERE id = ? LIMIT 1`,
  )
    .bind(orgId)
    .first<{ id: string; created_by_user_id: string; status: string }>();
  if (!org) {
    return { ok: false, outcome: reject("UNKNOWN_ORG", "Organization was not found.", 422) };
  }

  if (metaUserIdRaw === undefined || metaUserIdRaw === null || metaUserIdRaw === "") {
    return { ok: true, userId: org.created_by_user_id, ownerUserId: org.created_by_user_id };
  }
  const metaUserId = str(metaUserIdRaw);
  if (!metaUserId || !isId(metaUserId, "usr")) {
    return {
      ok: false,
      outcome: reject("MISSING_SUBSCRIPTION_METADATA", "Invalid metadata.user_id.", 422),
    };
  }
  if (metaUserId === org.created_by_user_id) {
    return { ok: true, userId: metaUserId, ownerUserId: org.created_by_user_id };
  }
  const roleRes = await resolveW7HumanRole(env, orgId, metaUserId).catch(() => ({
    active: false,
    role: null,
  }));
  if (
    roleRes.active &&
    (roleRes.role === "owner" || roleRes.role === "admin" || roleRes.role === "billing")
  ) {
    return { ok: true, userId: metaUserId, ownerUserId: org.created_by_user_id };
  }
  return {
    ok: false,
    outcome: reject(
      "ORG_OWNER_MISMATCH",
      "Webhook user_id is not authorized for the target organization.",
      422,
    ),
  };
}

async function handleSubscriptionEvent(ctx: {
  env: Env;
  e: BillingEnv;
  type: string;
  eventId: string;
  digest: string;
  data: Record<string, unknown>;
  metadata: Record<string, unknown>;
  subId: string | null;
  existingBySubId: BillingSubscriptionRow | null;
  orgId: string | null;
  customerId: string | null;
  rawProductId: string | null;
  mappedProduct: ReturnType<typeof resolvePlanForProductId>;
  eventAt: string;
  now: Date;
  nowIso: string;
  reject: (code: string, message: string, status?: BillingHttpStatus) => WebhookOutcome;
}): Promise<WebhookOutcome> {
  const {
    env,
    type,
    eventId,
    digest,
    data,
    metadata,
    subId,
    existingBySubId,
    orgId,
    customerId,
    rawProductId,
    mappedProduct,
    eventAt,
    now,
    nowIso,
    reject,
  } = ctx;

  if (!subId) {
    return reject("MISSING_SUBSCRIPTION", "Webhook is missing subscription_id.", 422);
  }
  if (!orgId) {
    return reject(
      "MISSING_SUBSCRIPTION_METADATA",
      "Webhook is missing organization metadata.",
      422,
    );
  }

  const verifiedUser = await resolveAndVerifyOrgUser(env, orgId, metadata.user_id, reject);
  if (!verifiedUser.ok) return verifiedUser.outcome;
  const userId = existingBySubId?.user_id ?? verifiedUser.userId;
  const ownerUserId = verifiedUser.ownerUserId;

  // Prevent a different active/past_due subscription from hijacking an org's locked subscription.
  const canLockOrg =
    type === "subscription.created" ||
    type === "subscription.active" ||
    type === "subscription.renewed" ||
    type === "subscription.plan_changed" ||
    type === "subscription.updated";
  if (canLockOrg && !existingBySubId) {
    const orgSubs = await listOrgSubscriptions(env.DB, orgId);
    const conflict = orgSubs.find((row) => {
      if (row.dodo_subscription_id === subId) return false;
      if (row.dodo_subscription_id.startsWith("legacy_v2:")) return false;
      const st = normalizeUnifiedStatus(row);
      return (st === "active" || st === "past_due") && isRowCurrentlyEntitled(row, now);
    });
    if (conflict) {
      return reject(
        "ORG_SUBSCRIPTION_MISMATCH",
        "Webhook subscription_id conflicts with an active subscription on this organization.",
        422,
      );
    }
  }

  // Validate product_id vs metadata plan/interval on initial creation (allow drift on plan_changed or existing sub).
  let tier: ExtendedPlanTier;
  let interval: BillingInterval;
  if (mappedProduct) {
    const isExistingOrChange = type === "subscription.plan_changed" || Boolean(existingBySubId);
    const claimedPlanRaw = metadata.plan_code ?? metadata.plan_tier ?? data.plan_code;
    const claimedTier = parseExtendedTier(claimedPlanRaw);
    const claimedInterval = parseBillingInterval(
      claimedPlanRaw,
      metadata.interval ?? metadata.billing_interval ?? data.billing_interval,
    );
    if (
      !isExistingOrChange &&
      ((claimedTier !== null && claimedTier !== mappedProduct.tier) ||
        (claimedInterval !== null && claimedInterval !== mappedProduct.interval))
    ) {
      return reject(
        "PLAN_PRODUCT_MISMATCH",
        "Webhook product_id does not match claimed plan or interval.",
        422,
      );
    }
    tier = mappedProduct.tier;
    interval = mappedProduct.interval;
  } else if (existingBySubId) {
    tier = normalizeRowTier(existingBySubId);
    interval = normalizeRowInterval(existingBySubId);
  } else if (
    type === "subscription.failed" ||
    type === "subscription.cancelled" ||
    type === "subscription.expired"
  ) {
    tier = "free";
    interval = "monthly";
  } else {
    return reject("UNKNOWN_PRODUCT_ID", "Webhook is missing a configured product_id.", 422);
  }

  const dbPlanCode = toDbPlanCode(tier, interval);
  const rawQuantity = Number(data.quantity);
  const existingSeats = existingBySubId ? normalizeRowSeats(existingBySubId) : TEAM_MIN_SEATS;
  const seatCount =
    tier === "team" || tier === "business" || tier === "enterprise"
      ? Number.isInteger(rawQuantity) && rawQuantity >= 1
        ? Math.min(rawQuantity, TEAM_MAX_SEATS)
        : Math.min(Math.max(1, existingSeats), TEAM_MAX_SEATS)
      : 1;

  const rawStatus = (str(data.status) ?? "").toLowerCase();
  const trialEnd =
    parseIsoTimestamp(data.trial_end) ??
    parseIsoTimestamp(data.trial_ends_at) ??
    existingBySubId?.trial_ends_at ??
    null;
  const periodStart =
    parseIsoTimestamp(data.current_period_start) ??
    parseIsoTimestamp(data.previous_billing_date) ??
    existingBySubId?.current_period_start ??
    nowIso;
  const periodEnd =
    parseIsoTimestamp(data.next_billing_date) ??
    parseIsoTimestamp(data.current_period_end) ??
    existingBySubId?.current_period_end ??
    null;
  const refCode = str(metadata.ref_code, 64) ?? existingBySubId?.referred_by_code ?? null;

  // Check if a paid invoice already arrived out-of-order before subscription.active.
  const [history, earliestPaidInv] = await Promise.all([
    getOrgBillingHistory(env.DB, orgId),
    env.DB.prepare(
      `SELECT MIN(created_at) AS first_paid FROM w7_billing_invoices
       WHERE org_id = ? AND status IN ('paid', 'partially_refunded', 'disputed', 'refunded')`,
    )
      .bind(orgId)
      .first<{ first_paid: string | null }>(),
  ]);
  const knownFirstPaidAt =
    existingBySubId?.first_paid_at ?? history.firstPaidAt ?? earliestPaidInv?.first_paid ?? null;
  const existingStatus = existingBySubId ? normalizeUnifiedStatus(existingBySubId) : null;

  let nextStatus: UnifiedSubscriptionStatus;
  let nextEntitlement: "active" | "grace" | "revoked";
  let nextProviderStatus = rawStatus || type;
  let nextGraceUntil: string | null = existingBySubId?.grace_until ?? null;
  let nextDunningAttempt = Number(existingBySubId?.dunning_attempt ?? 0);
  let nextRetryAt: string | null = existingBySubId?.next_retry_at ?? null;
  let nextCancelAtPeriodEnd =
    typeof data.cancel_at_next_billing_date === "boolean"
      ? data.cancel_at_next_billing_date
        ? 1
        : 0
      : Number(existingBySubId?.cancel_at_period_end ?? 0);
  let nextPendingPlanChangeJson: string | null = existingBySubId?.pending_plan_change_json ?? null;
  let nextTrialEndsAt: string | null = trialEnd;
  let markTrialUsed = false;

  switch (type) {
    case "subscription.created": {
      const hasTrial =
        rawStatus === "trialing" ||
        Boolean(trialEnd && Date.parse(trialEnd) > now.getTime() && !knownFirstPaidAt);
      if (hasTrial) {
        nextStatus = "trialing";
        nextEntitlement = "active";
        nextProviderStatus = "trialing";
        markTrialUsed = true;
      } else {
        nextStatus = "pending";
        nextEntitlement = "revoked";
        nextProviderStatus = rawStatus || "pending";
      }
      nextGraceUntil = null;
      break;
    }
    case "subscription.active": {
      const isTrialing =
        rawStatus === "trialing" ||
        Boolean(trialEnd && Date.parse(trialEnd) > now.getTime() && !knownFirstPaidAt);
      if (isTrialing) {
        nextStatus = "trialing";
        nextProviderStatus = "trialing";
        nextTrialEndsAt =
          trialEnd ?? new Date(now.getTime() + REFUND_WINDOW_DAYS * DAY_MS).toISOString();
        markTrialUsed = true;
      } else {
        nextStatus = "active";
        nextProviderStatus = "active";
      }
      nextEntitlement = "active";
      nextGraceUntil = null;
      nextDunningAttempt = 0;
      nextRetryAt = null;
      nextPendingPlanChangeJson = null;
      if (typeof data.cancel_at_next_billing_date !== "boolean") {
        nextCancelAtPeriodEnd = 0;
      }
      break;
    }
    case "subscription.renewed": {
      nextStatus = "active";
      nextEntitlement = "active";
      nextProviderStatus = "active";
      nextGraceUntil = null;
      nextDunningAttempt = 0;
      nextRetryAt = null;
      break;
    }
    case "subscription.updated": {
      if (rawStatus === "trialing") {
        nextStatus = "trialing";
        nextEntitlement = "active";
        markTrialUsed = true;
      } else if (rawStatus === "active") {
        nextStatus = "active";
        nextEntitlement = "active";
        nextGraceUntil = null;
      } else if (rawStatus === "on_hold" || rawStatus === "past_due") {
        nextStatus = "past_due";
        nextEntitlement = "grace";
        nextGraceUntil = existingBySubId?.grace_until ?? graceUntil(now);
      } else if (rawStatus === "cancelled" || rawStatus === "canceled" || rawStatus === "expired") {
        nextStatus = "canceled";
        nextEntitlement = "revoked";
        nextGraceUntil = null;
      } else if (existingStatus) {
        nextStatus = existingStatus;
        nextEntitlement = existingBySubId!.entitlement_status;
      } else {
        nextEntitlement = entitlementForStatus(type, rawStatus || null);
        nextStatus =
          nextEntitlement === "active"
            ? "active"
            : nextEntitlement === "grace"
              ? "past_due"
              : "canceled";
      }
      break;
    }
    case "subscription.plan_changed": {
      nextPendingPlanChangeJson = null;
      if (rawStatus === "trialing" || (existingStatus === "trialing" && !rawStatus)) {
        nextStatus = "trialing";
        nextEntitlement = "active";
      } else if (rawStatus === "on_hold" || rawStatus === "past_due") {
        nextStatus = "past_due";
        nextEntitlement = "grace";
        nextGraceUntil = existingBySubId?.grace_until ?? graceUntil(now);
      } else {
        nextStatus = "active";
        nextEntitlement = "active";
        nextGraceUntil = null;
        nextDunningAttempt = 0;
        nextRetryAt = null;
      }
      break;
    }
    case "subscription.on_hold": {
      nextStatus = "past_due";
      nextEntitlement = "grace";
      nextProviderStatus = rawStatus || "on_hold";
      nextGraceUntil = existingBySubId?.grace_until ?? graceUntil(now);
      break;
    }
    case "subscription.failed": {
      const everPaidOrActive = Boolean(
        knownFirstPaidAt ||
        existingStatus === "active" ||
        existingStatus === "trialing" ||
        existingStatus === "past_due" ||
        existingBySubId?.entitlement_status === "active" ||
        existingBySubId?.entitlement_status === "grace",
      );
      if (everPaidOrActive) {
        nextStatus = "past_due";
        nextEntitlement = "grace";
        nextGraceUntil = existingBySubId?.grace_until ?? graceUntil(now);
      } else {
        nextStatus = "free";
        nextEntitlement = "revoked";
        nextGraceUntil = null;
      }
      nextProviderStatus = rawStatus || "failed";
      break;
    }
    case "subscription.cancelled": {
      const explicitScheduled =
        data.cancel_at_next_billing_date === true ||
        data.cancel_at_period_end === true ||
        data.immediate === false;
      const explicitImmediate =
        data.immediate === true ||
        data.cancel_at_next_billing_date === false ||
        data.cancel_at_period_end === false;
      const isImmediate =
        explicitImmediate ||
        (!explicitScheduled &&
          (!existingBySubId || existingBySubId.entitlement_status !== "active"));
      const periodEndMs = periodEnd ? Date.parse(periodEnd) : Number.NaN;
      if (Number.isFinite(periodEndMs) && periodEndMs > now.getTime() && !isImmediate) {
        nextStatus = existingStatus ?? "active";
        nextEntitlement = existingBySubId?.entitlement_status ?? "active";
        nextCancelAtPeriodEnd = 1;
        nextProviderStatus = rawStatus || "cancelled";
      } else {
        nextStatus = "canceled";
        nextEntitlement = "revoked";
        nextCancelAtPeriodEnd = 0;
        nextGraceUntil = null;
        nextPendingPlanChangeJson = null;
        nextProviderStatus = "cancelled";
      }
      break;
    }
    case "subscription.expired":
    default: {
      nextStatus = "canceled";
      nextEntitlement = "revoked";
      nextCancelAtPeriodEnd = 0;
      nextGraceUntil = null;
      nextPendingPlanChangeJson = null;
      nextProviderStatus = "expired";
      break;
    }
  }

  const nextTrialUsedAt = markTrialUsed
    ? (existingBySubId?.trial_used_at ?? history.trialUsedAt ?? nowIso)
    : (existingBySubId?.trial_used_at ?? null);

  const upsertStmt = env.DB.prepare(
    `INSERT INTO billing_subscriptions (
       dodo_subscription_id, user_id, org_id, plan_code, provider_status, entitlement_status,
       current_period_start, current_period_end, created_at, updated_at,
       seats, seat_quantity, product_id, dodo_customer_id, last_event_at,
       grace_until, cancel_at_period_end, status, plan_tier, billing_interval,
       trial_ends_at, trial_used_at, first_paid_at, dunning_attempt, next_retry_at,
       pending_plan_change_json, referred_by_code, dodo_cancel_pending, refund_status, dispute_status
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'none', 'none')
     ON CONFLICT(dodo_subscription_id) DO UPDATE SET
       plan_code = excluded.plan_code,
       plan_tier = excluded.plan_tier,
       billing_interval = excluded.billing_interval,
       provider_status = excluded.provider_status,
       entitlement_status = excluded.entitlement_status,
       status = excluded.status,
       current_period_start = COALESCE(excluded.current_period_start, billing_subscriptions.current_period_start),
       current_period_end = COALESCE(excluded.current_period_end, billing_subscriptions.current_period_end),
       updated_at = excluded.updated_at,
       seats = excluded.seats,
       seat_quantity = excluded.seat_quantity,
       product_id = COALESCE(excluded.product_id, billing_subscriptions.product_id),
       dodo_customer_id = COALESCE(excluded.dodo_customer_id, billing_subscriptions.dodo_customer_id),
       last_event_at = excluded.last_event_at,
       grace_until = CASE
         WHEN excluded.entitlement_status = 'grace'
           THEN COALESCE(billing_subscriptions.grace_until, excluded.grace_until)
         ELSE NULL
       END,
       cancel_at_period_end = excluded.cancel_at_period_end,
       trial_ends_at = COALESCE(excluded.trial_ends_at, billing_subscriptions.trial_ends_at),
       trial_used_at = COALESCE(billing_subscriptions.trial_used_at, excluded.trial_used_at),
       first_paid_at = COALESCE(billing_subscriptions.first_paid_at, excluded.first_paid_at),
       dunning_attempt = excluded.dunning_attempt,
       next_retry_at = excluded.next_retry_at,
       pending_plan_change_json = excluded.pending_plan_change_json,
       referred_by_code = COALESCE(billing_subscriptions.referred_by_code, excluded.referred_by_code)
     WHERE billing_subscriptions.org_id IS excluded.org_id
       AND (billing_subscriptions.last_event_at IS NULL
            OR excluded.last_event_at > billing_subscriptions.last_event_at
            OR (excluded.last_event_at = billing_subscriptions.last_event_at
                AND (CASE excluded.entitlement_status WHEN 'revoked' THEN 3 WHEN 'grace' THEN 2 ELSE 1 END)
                  >= (CASE billing_subscriptions.entitlement_status WHEN 'revoked' THEN 3 WHEN 'grace' THEN 2 ELSE 1 END)))`,
  ).bind(
    subId,
    userId,
    orgId,
    dbPlanCode,
    nextProviderStatus,
    nextEntitlement,
    periodStart,
    periodEnd,
    nowIso,
    nowIso,
    seatCount,
    seatCount,
    rawProductId,
    customerId,
    eventAt,
    nextEntitlement === "grace" ? nextGraceUntil : null,
    nextCancelAtPeriodEnd,
    nextStatus,
    tier,
    interval,
    nextTrialEndsAt,
    nextTrialUsedAt,
    knownFirstPaidAt,
    nextDunningAttempt,
    nextRetryAt,
    nextPendingPlanChangeJson,
    refCode,
  );

  const batchStmts: D1PreparedStatement[] = [
    upsertStmt,
    eventProcessedStatement(env.DB, eventId, type, digest, null),
  ];
  if (markTrialUsed) {
    batchStmts.push(
      env.DB.prepare(
        `UPDATE organizations SET trial_used_at = COALESCE(trial_used_at, ?) WHERE id = ?`,
      ).bind(nowIso, orgId),
      env.DB.prepare(
        `UPDATE human_users SET trial_used_at = COALESCE(trial_used_at, ?) WHERE id = ?`,
      ).bind(nowIso, ownerUserId),
    );
  }

  const results = await env.DB.batch(batchStmts);
  if ((results[0]?.meta?.changes ?? 0) === 0) {
    await markWebhookProcessed(env.DB, eventId, type, digest, "STALE_EVENT");
    return { status: 200, body: { ok: true, stale: true, event_type: type } };
  }

  notifyBillingStateMutated(env.DB, orgId);

  await recordSensitiveAuditIfEnabled(env, {
    orgId,
    actorType: "system",
    actorId: "dodo_webhook",
    category: "billing.event",
    action: type,
    targetType: "subscription",
    targetId: subId,
    metadata: {
      event_id: eventId,
      plan_code: dbPlanCode,
      plan_tier: tier,
      status: nextStatus,
      entitlement: nextEntitlement,
      seats: seatCount,
    },
  });

  return {
    status: 200,
    body: {
      ok: true,
      event_type: type,
      status: nextStatus,
      plan_code: tier,
      billing_interval: interval,
      seat_quantity: seatCount,
    },
  };
}

async function handlePaymentEvent(ctx: {
  env: Env;
  e: BillingEnv;
  type: string;
  eventId: string;
  digest: string;
  data: Record<string, unknown>;
  metadata: Record<string, unknown>;
  subId: string | null;
  existingBySubId: BillingSubscriptionRow | null;
  orgId: string | null;
  customerId: string | null;
  mappedProduct: ReturnType<typeof resolvePlanForProductId>;
  eventAt: string;
  now: Date;
  nowIso: string;
  reject: (code: string, message: string, status?: BillingHttpStatus) => WebhookOutcome;
}): Promise<WebhookOutcome> {
  const {
    env,
    e,
    type,
    eventId,
    digest,
    data,
    metadata,
    subId,
    existingBySubId,
    customerId,
    mappedProduct,
    eventAt,
    now,
    nowIso,
    reject,
  } = ctx;

  const paymentId = str(data.payment_id);
  const explicitInvoiceId = str(data.invoice_id);
  let orgId = ctx.orgId;
  if (!orgId) {
    const existingInv = await findInvoiceStrictly(env.DB, paymentId, explicitInvoiceId);
    if (existingInv) orgId = existingInv.org_id;
  }
  if (!orgId) {
    return reject("MISSING_ORG_METADATA", "Payment webhook is missing organization metadata.", 422);
  }

  const orgRow = await env.DB.prepare(
    `SELECT id, created_by_user_id FROM organizations WHERE id = ? LIMIT 1`,
  )
    .bind(orgId)
    .first<{ id: string; created_by_user_id: string }>();
  if (!orgRow) {
    return reject("UNKNOWN_ORG", "Organization was not found.", 422);
  }

  const sub = existingBySubId ?? (await getPrimarySubscriptionRow(env.DB, orgId, now));
  const fallbackTier: ExtendedPlanTier =
    mappedProduct?.tier ??
    (sub ? normalizeRowTier(sub) : null) ??
    parseExtendedTier(metadata.plan_tier ?? metadata.plan_code ?? data.plan_code) ??
    "free";
  const fallbackInterval: BillingInterval =
    mappedProduct?.interval ??
    (sub ? normalizeRowInterval(sub) : null) ??
    parseBillingInterval(
      metadata.plan_code ?? data.plan_code,
      metadata.interval ?? metadata.billing_interval ?? data.billing_interval,
    ) ??
    "monthly";
  const fallbackSeats = sub ? normalizeRowSeats(sub) : 1;

  const invFields = extractInvoiceFields(
    e,
    data,
    metadata,
    fallbackTier,
    fallbackInterval,
    fallbackSeats,
  );
  const history = await getOrgBillingHistory(env.DB, orgId);
  const invoicePlanCode = fallbackTier === "free" ? "free" : fallbackTier;
  const firstPaidAnchor = history.firstPaidAt ?? sub?.first_paid_at ?? nowIso;
  const refundableUntil =
    type === "payment.succeeded" &&
    !history.hasPriorRefund &&
    Number.isFinite(Date.parse(firstPaidAnchor))
      ? new Date(Date.parse(firstPaidAnchor) + REFUND_WINDOW_DAYS * DAY_MS).toISOString()
      : null;

  const targetInvoiceStatus =
    type === "payment.succeeded"
      ? "paid"
      : type === "payment.failed"
        ? "payment_failed"
        : type === "payment.processing"
          ? "processing"
          : "cancelled";

  const upserted = await upsertInvoiceByPayment(env.DB, {
    orgId,
    paymentId: invFields.paymentId,
    dodoInvoiceId: invFields.dodoInvoiceId,
    planCode: invoicePlanCode,
    billingInterval: fallbackInterval,
    seatQuantity: invFields.seatQuantity,
    subtotalCents: invFields.subtotalCents,
    taxCents: invFields.taxCents,
    totalCents: invFields.totalCents,
    status: targetInvoiceStatus,
    reason: type.replace(".", "_"),
    trialEndsAt: sub?.trial_ends_at ?? null,
    refundableUntil,
    receiptUrl: invFields.receiptUrl,
    invoicePdfUrl: invFields.invoicePdfUrl,
    lineItemsJson: invFields.lineItemsJson,
    nowIso,
  });
  if (!upserted.ok) {
    return reject("ORG_INVOICE_MISMATCH", "Invoice belongs to a different organization.", 422);
  }

  let nextSubStatus: UnifiedSubscriptionStatus | null = null;
  let recoveredFromDunning = false;
  let nextDunningAttempt = 0;
  let nextRetryAt: string | null = null;
  let nextGraceUntil: string | null = null;

  const matchesSub = sub && (!subId || sub.dodo_subscription_id === subId);
  const subStatus = matchesSub ? normalizeUnifiedStatus(sub) : null;
  const isTerminalStale =
    matchesSub &&
    (subStatus === "canceled" || subStatus === "refunded") &&
    isStaleEvent(sub, eventAt);

  if (type === "payment.succeeded") {
    if (matchesSub && !isTerminalStale) {
      const shouldActivate =
        subStatus === "trialing" || subStatus === "past_due" || subStatus === "pending";
      recoveredFromDunning = subStatus === "past_due";
      nextSubStatus = shouldActivate ? "active" : subStatus;
      const nextPeriodEnd =
        parseIsoTimestamp(data.next_billing_date) ??
        parseIsoTimestamp(data.current_period_end) ??
        sub.current_period_end;
      if (shouldActivate) {
        await env.DB.prepare(
          `UPDATE billing_subscriptions
           SET status = 'active',
               provider_status = 'active',
               entitlement_status = 'active',
               first_paid_at = COALESCE(first_paid_at, ?),
               grace_until = NULL,
               dunning_attempt = 0,
               next_retry_at = NULL,
               current_period_end = COALESCE(?, current_period_end),
               dodo_customer_id = COALESCE(?, dodo_customer_id),
               last_event_at = ?,
               updated_at = ?
           WHERE dodo_subscription_id = ? AND org_id = ?`,
        )
          .bind(nowIso, nextPeriodEnd, customerId, eventAt, nowIso, sub.dodo_subscription_id, orgId)
          .run();
      } else {
        await env.DB.prepare(
          `UPDATE billing_subscriptions
           SET first_paid_at = COALESCE(first_paid_at, ?),
               dodo_customer_id = COALESCE(?, dodo_customer_id),
               updated_at = ?
           WHERE dodo_subscription_id = ? AND org_id = ?`,
        )
          .bind(nowIso, customerId, nowIso, sub.dodo_subscription_id, orgId)
          .run();
      }
      notifyBillingStateMutated(env.DB, orgId);
    }

    // Promote referral attribution to 'paid' if a referral row exists for this org.
    await env.DB.prepare(
      `UPDATE w7_referral_attributions
       SET stage = 'paid', updated_at = ?
       WHERE referred_org_id = ? AND stage != 'paid'`,
    )
      .bind(nowIso, orgId)
      .run()
      .catch(() => {});

    await markWebhookProcessed(env.DB, eventId, type, digest, null);

    const ownerContact = await resolveOrgOwnerContact(env.DB, orgId);
    const toEmail = ownerContact.email ?? extractCustomerEmail(data);
    if (toEmail) {
      await enqueueDomainQueueMessage(env, {
        kind: "v12_system_email",
        org_id: orgId,
        template_code: "invoice_receipt",
        to_email: toEmail,
        locale: parseLocale(metadata.locale),
        idempotency_key: `invoice_receipt:${orgId}:${invFields.paymentId ?? eventId}`,
        vars: {
          invoice_id: upserted.invoiceId,
          payment_id: invFields.paymentId,
          total_cents: invFields.totalCents,
          tax_cents: invFields.taxCents,
          subtotal_cents: invFields.subtotalCents,
          currency: "USD",
          receipt_url: invFields.receiptUrl,
          invoice_pdf_url: invFields.invoicePdfUrl,
          plan_code: invoicePlanCode,
        },
      });
    }
  } else if (type === "payment.failed") {
    if (matchesSub && !isTerminalStale) {
      nextDunningAttempt = Number(sub.dunning_attempt ?? 0) + 1;
      const retryHours = Math.min(72, 24 * nextDunningAttempt);
      nextRetryAt =
        parseIsoTimestamp(data.next_retry_at) ??
        new Date(now.getTime() + retryHours * 3_600_000).toISOString();
      nextGraceUntil = sub.grace_until ?? graceUntil(now);
      const fallbackPeriodEnd =
        sub.current_period_end ??
        parseIsoTimestamp(data.current_period_end) ??
        sub.trial_ends_at ??
        nowIso;
      nextSubStatus = "past_due";

      await env.DB.prepare(
        `UPDATE billing_subscriptions
         SET status = 'past_due',
             provider_status = 'past_due',
             entitlement_status = 'grace',
             dunning_attempt = ?,
             next_retry_at = ?,
             grace_until = COALESCE(grace_until, ?),
             current_period_end = COALESCE(current_period_end, ?),
             dodo_customer_id = COALESCE(?, dodo_customer_id),
             updated_at = ?
         WHERE dodo_subscription_id = ? AND org_id = ?`,
      )
        .bind(
          nextDunningAttempt,
          nextRetryAt,
          nextGraceUntil,
          fallbackPeriodEnd,
          customerId,
          nowIso,
          sub.dodo_subscription_id,
          orgId,
        )
        .run();
      notifyBillingStateMutated(env.DB, orgId);
    }

    await markWebhookProcessed(env.DB, eventId, type, digest, null);

    const ownerContact = await resolveOrgOwnerContact(env.DB, orgId);
    const toEmail = ownerContact.email ?? extractCustomerEmail(data);
    if (toEmail) {
      await enqueueDomainQueueMessage(env, {
        kind: "v12_system_email",
        org_id: orgId,
        template_code: "payment_failed_dunning",
        to_email: toEmail,
        locale: parseLocale(metadata.locale),
        idempotency_key: `payment_failed_dunning:${orgId}:${invFields.paymentId ?? eventId}`,
        vars: {
          invoice_id: upserted.invoiceId,
          payment_id: invFields.paymentId,
          total_cents: invFields.totalCents,
          currency: "USD",
          dunning_attempt: nextDunningAttempt,
          grace_until: nextGraceUntil,
          next_retry_at: nextRetryAt,
        },
      });
    }
  } else {
    // payment.processing / payment.cancelled
    await markWebhookProcessed(env.DB, eventId, type, digest, null);
  }

  await recordSensitiveAuditIfEnabled(env, {
    orgId,
    actorType: "system",
    actorId: "dodo_webhook",
    category: "billing.event",
    action: type,
    targetType: "invoice",
    targetId: upserted.invoiceId,
    metadata: {
      event_id: eventId,
      dodo_payment_id: invFields.paymentId,
      total_cents: invFields.totalCents,
      tax_cents: invFields.taxCents,
      status: targetInvoiceStatus,
    },
  });

  return {
    status: 200,
    body: {
      ok: true,
      event_type: type,
      invoice_id: upserted.invoiceId,
      status:
        type === "payment.succeeded"
          ? (nextSubStatus ?? "paid")
          : type === "payment.failed"
            ? (nextSubStatus ?? "past_due")
            : targetInvoiceStatus,
      ...(type === "payment.succeeded" ? { recovered_from_dunning: recoveredFromDunning } : {}),
      ...(type === "payment.failed"
        ? {
            dunning_attempt: nextDunningAttempt,
            next_retry_at: nextRetryAt,
            grace_until: nextGraceUntil,
          }
        : {}),
    },
  };
}

async function handleRefundEvent(ctx: {
  env: Env;
  type: string;
  eventId: string;
  digest: string;
  data: Record<string, unknown>;
  subId: string | null;
  metaOrgId: string | null;
  eventAt: string;
  nowIso: string;
  reject: (code: string, message: string, status?: BillingHttpStatus) => WebhookOutcome;
}): Promise<WebhookOutcome> {
  const { env, type, eventId, digest, data, subId, metaOrgId, eventAt, nowIso, reject } = ctx;

  const paymentId = str(data.payment_id);
  const dodoInvoiceId = str(data.invoice_id);
  const invoice = await findInvoiceStrictly(env.DB, paymentId, dodoInvoiceId);

  if (invoice && metaOrgId && invoice.org_id !== metaOrgId) {
    return reject("ORG_INVOICE_MISMATCH", "Refund invoice belongs to a different org.", 422);
  }

  if (type === "refund.succeeded") {
    if (!invoice) {
      return reject(
        "INVOICE_NOT_FOUND",
        "No invoice matches the supplied payment_id or invoice_id.",
        404,
      );
    }

    const invoiceTotal = Number(invoice.total_cents ?? invoice.amount_cents);
    const refundAmount =
      nonNegInt(data.amount) ??
      nonNegInt(data.refund_amount) ??
      nonNegInt(data.total_amount) ??
      invoiceTotal;
    const nextRefundedCents =
      invoiceTotal > 0
        ? Math.min(invoiceTotal, Math.max(Number(invoice.refunded_cents ?? 0), refundAmount))
        : 0;
    const nextInvoiceStatus = nextRefundedCents >= invoiceTotal ? "refunded" : "partially_refunded";

    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `UPDATE w7_billing_invoices
         SET refunded_cents = ?,
             refund_status = 'succeeded',
             status = ?,
             updated_at = ?
         WHERE id = ? AND org_id = ?`,
      ).bind(nextRefundedCents, nextInvoiceStatus, nowIso, invoice.id, invoice.org_id),
      eventProcessedStatement(env.DB, eventId, type, digest, null),
    ];

    if (subId) {
      stmts.push(
        env.DB.prepare(
          `UPDATE billing_subscriptions
           SET status = 'refunded',
               provider_status = 'refunded',
               entitlement_status = 'revoked',
               refund_status = 'succeeded',
               cancel_at_period_end = 0,
               grace_until = NULL,
               pending_plan_change_json = NULL,
               last_event_at = ?,
               updated_at = ?
           WHERE dodo_subscription_id = ? AND org_id = ?`,
        ).bind(eventAt, nowIso, subId, invoice.org_id),
      );
    } else {
      stmts.push(
        env.DB.prepare(
          `UPDATE billing_subscriptions
           SET status = 'refunded',
               provider_status = 'refunded',
               entitlement_status = 'revoked',
               refund_status = 'succeeded',
               cancel_at_period_end = 0,
               grace_until = NULL,
               pending_plan_change_json = NULL,
               last_event_at = ?,
               updated_at = ?
           WHERE dodo_subscription_id = (
             SELECT dodo_subscription_id FROM billing_subscriptions
             WHERE org_id = ?
             ORDER BY updated_at DESC
             LIMIT 1
           )`,
        ).bind(eventAt, nowIso, invoice.org_id),
      );
    }

    await env.DB.batch(stmts);
    notifyBillingStateMutated(env.DB, invoice.org_id);

    await recordSensitiveAuditIfEnabled(env, {
      orgId: invoice.org_id,
      actorType: "system",
      actorId: "dodo_webhook",
      category: "billing.event",
      action: "refund.succeeded",
      targetType: "invoice",
      targetId: invoice.id,
      metadata: {
        event_id: eventId,
        dodo_payment_id: paymentId,
        refunded_cents: nextRefundedCents,
      },
    });

    return {
      status: 200,
      body: {
        ok: true,
        event_type: type,
        status: "refunded",
        invoice_id: invoice.id,
        refunded_cents: nextRefundedCents,
      },
    };
  }

  // refund.failed
  const resolvedOrgId = invoice?.org_id ?? metaOrgId;
  const stmts: D1PreparedStatement[] = [
    eventProcessedStatement(env.DB, eventId, type, digest, null),
  ];
  if (invoice) {
    stmts.push(
      env.DB.prepare(
        `UPDATE w7_billing_invoices
         SET refund_status = 'failed', updated_at = ?
         WHERE id = ?`,
      ).bind(nowIso, invoice.id),
    );
  }
  if (subId && resolvedOrgId) {
    stmts.push(
      env.DB.prepare(
        `UPDATE billing_subscriptions
         SET refund_status = 'failed', updated_at = ?
         WHERE dodo_subscription_id = ? AND org_id = ?`,
      ).bind(nowIso, subId, resolvedOrgId),
    );
  } else if (resolvedOrgId) {
    stmts.push(
      env.DB.prepare(
        `UPDATE billing_subscriptions
         SET refund_status = 'failed', updated_at = ?
         WHERE dodo_subscription_id = (
           SELECT dodo_subscription_id FROM billing_subscriptions
           WHERE org_id = ?
           ORDER BY updated_at DESC
           LIMIT 1
         )`,
      ).bind(nowIso, resolvedOrgId),
    );
  }

  await env.DB.batch(stmts);
  if (resolvedOrgId) {
    notifyBillingStateMutated(env.DB, resolvedOrgId);
    await recordSensitiveAuditIfEnabled(env, {
      orgId: resolvedOrgId,
      actorType: "system",
      actorId: "dodo_webhook",
      category: "billing.event",
      action: "refund.failed",
      targetType: "invoice",
      targetId: invoice?.id ?? paymentId ?? eventId,
      metadata: { event_id: eventId, dodo_payment_id: paymentId },
    });
  }
  console.warn(
    JSON.stringify({
      event: "billing.refund_failed",
      org_id: resolvedOrgId,
      dodo_payment_id: paymentId,
      invoice_id: invoice?.id ?? null,
    }),
  );

  return {
    status: 200,
    body: {
      ok: true,
      event_type: type,
      refund_status: "failed",
      invoice_id: invoice?.id ?? null,
    },
  };
}

async function handleDisputeEvent(ctx: {
  env: Env;
  type: string;
  eventId: string;
  digest: string;
  data: Record<string, unknown>;
  subId: string | null;
  metaOrgId: string | null;
  nowIso: string;
  reject: (code: string, message: string, status?: BillingHttpStatus) => WebhookOutcome;
}): Promise<WebhookOutcome> {
  const { env, type, eventId, digest, data, subId, metaOrgId, nowIso, reject } = ctx;
  const disputeStatus = type.slice("dispute.".length).toLowerCase().slice(0, 32) || "opened";
  const paymentId = str(data.payment_id);
  const dodoInvoiceId = str(data.invoice_id);
  const invoice = await findInvoiceStrictly(env.DB, paymentId, dodoInvoiceId);

  if (invoice && metaOrgId && invoice.org_id !== metaOrgId) {
    return reject("ORG_INVOICE_MISMATCH", "Dispute invoice belongs to a different org.", 422);
  }

  let orgId = invoice?.org_id ?? metaOrgId;
  const subById = subId ? await getSubscriptionByDodoId(env.DB, subId) : null;
  if (!orgId && subById?.org_id) {
    orgId = subById.org_id;
  }

  const stmts: D1PreparedStatement[] = [
    eventProcessedStatement(env.DB, eventId, type, digest, null),
  ];

  if (invoice) {
    stmts.push(
      env.DB.prepare(
        `UPDATE w7_billing_invoices
         SET dispute_status = ?,
             status = CASE
               WHEN ? = 'opened' THEN 'disputed'
               WHEN ? = 'won' AND status = 'disputed' THEN 'paid'
               WHEN ? = 'lost' THEN 'disputed'
               ELSE status
             END,
             updated_at = ?
         WHERE id = ?`,
      ).bind(disputeStatus, disputeStatus, disputeStatus, disputeStatus, nowIso, invoice.id),
    );
  }

  const targetSub =
    subById ?? (orgId ? await getPrimarySubscriptionRow(env.DB, orgId, new Date(nowIso)) : null);
  if (targetSub && orgId) {
    if (disputeStatus === "lost") {
      stmts.push(
        env.DB.prepare(
          `UPDATE billing_subscriptions
           SET dispute_status = 'lost',
               status = 'canceled',
               provider_status = 'disputed',
               entitlement_status = 'revoked',
               cancel_at_period_end = 0,
               grace_until = NULL,
               pending_plan_change_json = NULL,
               updated_at = ?
           WHERE dodo_subscription_id = ? AND org_id = ?`,
        ).bind(nowIso, targetSub.dodo_subscription_id, orgId),
      );
    } else if (disputeStatus === "opened") {
      stmts.push(
        env.DB.prepare(
          `UPDATE billing_subscriptions
           SET dispute_status = 'opened',
               status = 'disputed',
               provider_status = 'disputed',
               updated_at = ?
           WHERE dodo_subscription_id = ? AND org_id = ?`,
        ).bind(nowIso, targetSub.dodo_subscription_id, orgId),
      );
    } else if (disputeStatus === "won" || disputeStatus === "cancelled") {
      stmts.push(
        env.DB.prepare(
          `UPDATE billing_subscriptions
           SET dispute_status = ?,
               status = CASE WHEN status = 'disputed' THEN 'active' ELSE status END,
               provider_status = CASE WHEN status = 'disputed' THEN 'active' ELSE provider_status END,
               entitlement_status = CASE WHEN status = 'disputed' THEN 'active' ELSE entitlement_status END,
               updated_at = ?
           WHERE dodo_subscription_id = ? AND org_id = ?`,
        ).bind(disputeStatus, nowIso, targetSub.dodo_subscription_id, orgId),
      );
    } else {
      stmts.push(
        env.DB.prepare(
          `UPDATE billing_subscriptions
           SET dispute_status = ?, updated_at = ?
           WHERE dodo_subscription_id = ? AND org_id = ?`,
        ).bind(disputeStatus, nowIso, targetSub.dodo_subscription_id, orgId),
      );
    }
  }

  await env.DB.batch(stmts);
  if (orgId) {
    notifyBillingStateMutated(env.DB, orgId);
    await recordSensitiveAuditIfEnabled(env, {
      orgId,
      actorType: "system",
      actorId: "dodo_webhook",
      category: "billing.event",
      action: type,
      targetType: invoice ? "invoice" : "subscription",
      targetId: invoice?.id ?? targetSub?.dodo_subscription_id ?? eventId,
      metadata: {
        event_id: eventId,
        dispute_status: disputeStatus,
        dodo_payment_id: paymentId,
      },
    });
  }

  console.warn(
    JSON.stringify({
      event: "billing.dispute_event",
      type,
      org_id: orgId,
      dispute_status: disputeStatus,
      invoice_id: invoice?.id ?? null,
    }),
  );

  return {
    status: 200,
    body: {
      ok: true,
      event_type: type,
      dispute_status: disputeStatus,
      invoice_id: invoice?.id ?? null,
    },
  };
}
