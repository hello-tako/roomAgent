import {
  PLANS,
  flagOn,
  isId,
  normalizePlanTier,
  redactSecrets,
  sha256Hex,
} from "@ai-company/domain";
import type { Context, Hono } from "hono";
import changelogEntriesJson from "../../../docs/changelog/entries.json";
import {
  SYSTEM_EMAIL_LOCALES,
  SYSTEM_EMAIL_TEMPLATES,
  TRANSACTIONAL_EMAIL_TEMPLATES,
  escapeHtml,
  formatCurrencyMinorUnits,
  renderSystemEmailTemplate,
  renderTransactionalEmail,
  sanitizeHeaderInput,
  sanitizeSafeActionUrl,
  type RenderEmailOptions,
  type RenderedSystemEmail,
  type SanitizeActionUrlOptions,
  type SystemEmailLocale,
  type SystemEmailTemplateCode,
  type TransactionalEmailTemplateCode,
} from "./email-templates";
import {
  resolveEmailFromDomain,
  resolveEmailTransport,
  validateEnabledEmailTransport,
  type EmailBindings,
  type EmailProvider,
  type EmailTransport,
} from "./email-transport";
import { randomHex } from "./gateway-auth";
import { isDeployedEnv, resolveHttpPrincipal } from "./http-principal";
import { verifyPlatformAdmin } from "./platform-admin";
import { bumped } from "./platform-control";
import { readJsonObj } from "./push-queue";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { registerV9DpopMerkleAdmin2Routes } from "./v9-dpop-merkle-admin2";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { consumeRateLimit } from "./w1-rate-limit";
import { resolveW7HumanRole } from "./w7-team-enterprise-growth";

export {
  SYSTEM_EMAIL_LOCALES,
  SYSTEM_EMAIL_TEMPLATES,
  TRANSACTIONAL_EMAIL_TEMPLATES,
  escapeHtml,
  formatCurrencyMinorUnits,
  renderSystemEmailTemplate,
  renderTransactionalEmail,
  sanitizeSafeActionUrl,
  type RenderEmailOptions,
  type RenderedSystemEmail,
  type SanitizeActionUrlOptions,
  type SystemEmailLocale,
  type SystemEmailTemplateCode,
  type TransactionalEmailTemplateCode,
};

type W8Bindings = Env &
  EmailBindings & {
    BILLING_ENABLED?: string;
    WEB_ORIGIN?: string;
  };

type EnvVars = { Bindings: W8Bindings; Variables: { requestId: string } };
export type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const STATUS_COMPONENT_STATES = [
  "operational",
  "degraded",
  "partial_outage",
  "major_outage",
  "maintenance",
] as const;
export type StatusComponentState = (typeof STATUS_COMPONENT_STATES)[number];

export const INCIDENT_SEVERITIES = ["minor", "major", "critical", "maintenance"] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const INCIDENT_STATES = ["investigating", "identified", "monitoring", "resolved"] as const;
export type IncidentState = (typeof INCIDENT_STATES)[number];

export const CHANGELOG_CATEGORIES = ["feature", "improvement", "reliability", "docs"] as const;
export type ChangelogCategory = (typeof CHANGELOG_CATEGORIES)[number];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const INTERNAL_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const COMPONENT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const INCIDENT_ID_RE = /^[A-Za-z0-9_-]{3,80}$/;
const EMAIL_CLAIM_LEASE_MS = 120_000;
const ORG_EMAIL_HOURLY_LIMIT = 60;
const REAL_DODO_SUB_ID_RE = /^sub_[A-Za-z0-9_-]{4,128}$/;

function isSyntheticDodoSubId(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.startsWith("admin_trial:") ||
    trimmed.startsWith("admin_override:") ||
    trimmed.startsWith("legacy_v2:") ||
    trimmed.startsWith("sub_local_") ||
    trimmed.startsWith("sub_local:")
  );
}

function isRealUpstreamDodoSubIdLocal(value: string | null | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (isSyntheticDodoSubId(trimmed)) return false;
  return REAL_DODO_SUB_ID_RE.test(trimmed);
}

function formatPlanLabel(planCode: string | null | undefined): string {
  const tier = normalizePlanTier(planCode);
  const plan = PLANS[tier];
  if (plan.seatBased) {
    return `${plan.name} ($${plan.monthlyPriceUsd}/seat/mo or $${plan.yearlyPriceUsd}/seat/yr)`;
  }
  if (plan.monthlyPriceUsd === 0 && plan.yearlyPriceUsd === 0) {
    return `${plan.name} ($0)`;
  }
  return `${plan.name} ($${plan.monthlyPriceUsd}/mo or $${plan.yearlyPriceUsd}/yr)`;
}

function webOriginForEnv(env: W8Bindings): string {
  return (env.WEB_ORIGIN?.trim() || "https://console.kumiro.dev").replace(/\/+$/, "");
}

function defaultTemplateVarsForEnv(
  env: W8Bindings,
  templateCode: SystemEmailTemplateCode,
  vars: Record<string, unknown>,
): Record<string, unknown> {
  const webOrigin = webOriginForEnv(env);
  const out: Record<string, unknown> = { ...vars };
  const hasNonEmpty = (val: unknown) => typeof val === "string" && val.trim().length > 0;
  if (
    (templateCode === "payment_failed_dunning" || templateCode === "trial_expiring") &&
    !hasNonEmpty(out.billing_url) &&
    !hasNonEmpty(out.action_url)
  ) {
    out.billing_url = `${webOrigin}/app/billing`;
  }
  if (templateCode === "welcome" && !hasNonEmpty(out.console_url) && !hasNonEmpty(out.action_url)) {
    out.console_url = `${webOrigin}/app`;
  }
  if (
    (templateCode === "invoice_receipt" || templateCode === "trial_expiring") &&
    !hasNonEmpty(out.plan_name) &&
    hasNonEmpty(out.plan_code)
  ) {
    out.plan_name = formatPlanLabel(out.plan_code as string);
  }
  return out;
}

async function countOrgSentEmailsLastHour(
  db: D1Database,
  orgId: string,
  nowMs: number,
): Promise<number> {
  const sinceIso = new Date(nowMs - 3_600_000).toISOString();
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM w8_system_email_outbox
       WHERE org_id = ?
         AND created_at > ?
         AND delivery_mode IN ('sent','cloudflare','cloudflare_sent','resend','resend_sent','webhook_dispatched')`,
    )
    .bind(orgId, sinceIso)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}
const ADMIN_SENDABLE_TEMPLATES = new Set<SystemEmailTemplateCode>([
  "welcome",
  "member_invite",
  "budget_alert",
]);
const INVOICE_BLOCKED_TEMPLATES = new Set<SystemEmailTemplateCode>(["invoice", "invoice_receipt"]);

const TEMPLATE_SET = new Set<string>(SYSTEM_EMAIL_TEMPLATES);
const LOCALE_SET = new Set<string>(SYSTEM_EMAIL_LOCALES);
const COMPONENT_STATE_SET = new Set<string>(STATUS_COMPONENT_STATES);
const SEVERITY_SET = new Set<string>(INCIDENT_SEVERITIES);
const INCIDENT_STATE_SET = new Set<string>(INCIDENT_STATES);
const CHANGELOG_CATEGORY_SET = new Set<string>(CHANGELOG_CATEGORIES);

const PUBLIC_EMAIL_SCRUB_RE =
  /\b[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?\.)+[A-Z]{2,63}\b/gi;
const PUBLIC_ID_SCRUB_RE = /\b(?:org|usr|emp|tok|whk)_[0-9a-f]{16,}\b/gi;
const INTERNAL_HOST_SCRUB_RE =
  /\b(?:[a-z0-9-]+\.)*(?:internal|local|home\.arpa|localhost|workers\.dev)\b/gi;
const SECURITY_INTERNAL_SCRUB_RE =
  /\b(?:CVE-\d{4}-\d{4,}|vulnerabilit(?:y|ies)|exploit(?:s|ed|ing|able)?|bypass(?:es|ed|ing)?|XSS|SQLi|SSRF|CSRF|RCE|stack\s+trace|security\s+advisory)\b/gi;

const STATUS_SEVERITY_RANK: Record<StatusComponentState, number> = {
  operational: 0,
  maintenance: 1,
  degraded: 2,
  partial_outage: 3,
  major_outage: 4,
};

interface StatusComponentRow {
  id: string;
  slug: string;
  name_en: string;
  name_vi: string;
  name_ja: string;
  status: StatusComponentState;
  display_order: number;
  updated_at: string;
}

interface StatusIncidentRow {
  id: string;
  title: string;
  severity: IncidentSeverity;
  status: IncidentState;
  affected_components_json: string;
  started_at: string;
  resolved_at: string | null;
  updated_at: string;
}

interface StatusIncidentUpdateRow {
  id: string;
  incident_id: string;
  status: IncidentState;
  message: string;
  created_at: string;
}

interface ChangelogRow {
  id: string;
  slug: string;
  version_tag: string;
  category: ChangelogCategory;
  title_en: string;
  title_vi: string;
  title_ja: string;
  summary_en: string;
  summary_vi: string;
  summary_ja: string;
  pr_number: number | null;
  published_at: string;
}

type OutboxDeliveryMode =
  | "pending"
  | "dry_run"
  | "sent"
  | "cloudflare"
  | "cloudflare_sent"
  | "resend"
  | "resend_sent"
  | "webhook_dispatched"
  | "disabled_off"
  | "failed";

const SENT_DELIVERY_MODES = new Set<OutboxDeliveryMode>([
  "sent",
  "cloudflare",
  "cloudflare_sent",
  "resend",
  "resend_sent",
  "webhook_dispatched",
]);

interface OutboxRow {
  id: string;
  org_id: string;
  template_code: SystemEmailTemplateCode;
  locale: SystemEmailLocale;
  recipient_hash: string;
  delivery_mode: OutboxDeliveryMode;
  provider_name: string;
  from_domain: string;
  subject: string;
  body_text: string;
  body_html: string;
  idempotency_key: string;
  error_code: string | null;
  created_at: string;
  claimed_at: string | null;
}

const DEFAULT_CORE_COMPONENTS: ReadonlyArray<{
  id: string;
  slug: string;
  name_en: string;
  name_vi: string;
  name_ja: string;
  display_order: number;
}> = [
  {
    id: "cmp_api_gateway",
    slug: "api-gateway",
    name_en: "API Gateway",
    name_vi: "Cổng API",
    name_ja: "API ゲートウェイ",
    display_order: 1,
  },
  {
    id: "cmp_agent_runtime",
    slug: "agent-runtime",
    name_en: "Agent Runtime & Rooms",
    name_vi: "Môi trường Agent & Phòng",
    name_ja: "エージェント実行環境",
    display_order: 2,
  },
  {
    id: "cmp_database_storage",
    slug: "database-storage",
    name_en: "Database & Storage",
    name_vi: "Cơ sở dữ liệu & Lưu trữ",
    name_ja: "データベースとストレージ",
    display_order: 3,
  },
  {
    id: "cmp_webhooks_connectors",
    slug: "webhooks-connectors",
    name_en: "Webhooks & Connectors",
    name_vi: "Webhook & Kết nối",
    name_ja: "Webhook・コネクタ",
    display_order: 4,
  },
  {
    id: "cmp_billing_auth",
    slug: "billing-auth",
    name_en: "Authentication & Billing",
    name_vi: "Xác thực & Thanh toán",
    name_ja: "認証・課金",
    display_order: 5,
  },
];

export const BASELINE_CHANGELOG_ENTRIES: ReadonlyArray<ChangelogRow> =
  changelogEntriesJson.entries.map((entry) => ({
    id: entry.id,
    slug: entry.slug,
    version_tag: entry.version_tag,
    category: CHANGELOG_CATEGORY_SET.has(entry.category)
      ? (entry.category as ChangelogCategory)
      : "docs",
    title_en: entry.title_en,
    title_vi: entry.title_vi,
    title_ja: entry.title_ja,
    summary_en: entry.summary_en,
    summary_vi: entry.summary_vi,
    summary_ja: entry.summary_ja,
    pr_number: entry.pr_number,
    published_at: entry.published_at,
  }));

function w8Err(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 429 | 502 | 503,
  code: string,
  message: string,
): Response {
  return c.json(
    {
      error: {
        code,
        message,
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

function adminDenied(): Response {
  return Response.json(
    { error: "Access denied" },
    {
      status: 403,
      headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
    },
  );
}

function adminUnavailable(): Response {
  return Response.json(
    { error: "Operations unavailable" },
    {
      status: 503,
      headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
    },
  );
}

async function requireW8PlatformAdmin(
  c: Ctx,
): Promise<{ ok: true; email: string } | { ok: false; response: Response }> {
  try {
    const admin = await verifyPlatformAdmin(c);
    if (!admin) {
      return { ok: false, response: adminDenied() };
    }
    return { ok: true, email: admin.email };
  } catch {
    return { ok: false, response: adminUnavailable() };
  }
}

function extractClientIp(c: Ctx): string {
  return c.req.header("cf-connecting-ip")?.split(",", 1)[0]?.trim() || "local";
}

function sanitizePublicText(raw: string): string {
  return redactSecrets(raw)
    .replace(PUBLIC_EMAIL_SCRUB_RE, "[redacted]")
    .replace(PUBLIC_ID_SCRUB_RE, "[redacted]")
    .replace(INTERNAL_HOST_SCRUB_RE, "[internal-host]")
    .replace(SECURITY_INTERNAL_SCRUB_RE, "[maintenance]")
    .replace(/[\r\n]+/g, " ")
    .replaceAll("\0", "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string" && COMPONENT_SLUG_RE.test(v));
  } catch {
    return [];
  }
}

function mapIncidentSeverityToState(severity: IncidentSeverity): StatusComponentState {
  switch (severity) {
    case "critical":
      return "major_outage";
    case "major":
      return "partial_outage";
    case "minor":
      return "degraded";
    case "maintenance":
      return "maintenance";
  }
}

function worseStatus(a: StatusComponentState, b: StatusComponentState): StatusComponentState {
  return STATUS_SEVERITY_RANK[a] >= STATUS_SEVERITY_RANK[b] ? a : b;
}

function sentDeliveryModeForProvider(provider: EmailProvider): OutboxDeliveryMode {
  if (provider === "cloudflare") return "cloudflare_sent";
  if (provider === "resend") return "resend_sent";
  return "webhook_dispatched";
}

function providerNameForProvider(provider: EmailProvider): string {
  if (provider === "webhook") return "webhook_bridge";
  return provider;
}

const OUTBOX_SELECT_COLS = `id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
  from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at, claimed_at`;

async function findOrgOutboxByIdempotency(
  db: D1Database,
  orgId: string,
  idempotencyKey: string,
): Promise<OutboxRow | null> {
  const viaIndex = await db
    .prepare(
      `SELECT o.id, o.org_id, o.template_code, o.locale, o.recipient_hash, o.delivery_mode,
              o.provider_name, o.from_domain, o.subject, o.body_text, o.body_html,
              o.idempotency_key, o.error_code, o.created_at, o.claimed_at
       FROM w8_email_idempotency i
       JOIN w8_system_email_outbox o ON o.id = i.outbox_id AND o.org_id = i.org_id
       WHERE i.org_id = ? AND i.idempotency_key = ?
       LIMIT 1`,
    )
    .bind(orgId, idempotencyKey)
    .first<OutboxRow>();
  if (viaIndex) return viaIndex;
  return db
    .prepare(
      `SELECT ${OUTBOX_SELECT_COLS}
       FROM w8_system_email_outbox
       WHERE org_id = ? AND idempotency_key = ?
       LIMIT 1`,
    )
    .bind(orgId, idempotencyKey)
    .first<OutboxRow>();
}

function isLeaseActive(claimedAt: string | null, staleBeforeIso: string): boolean {
  return claimedAt !== null && claimedAt >= staleBeforeIso;
}

export interface TransactionalEmailQueueJob {
  kind: "v12_system_email";
  org_id: string;
  to_email: string;
  template_code: SystemEmailTemplateCode;
  locale: SystemEmailLocale;
  variables?: Record<string, unknown>;
  vars?: Record<string, unknown>;
  idempotency_key: string;
  outbox_id?: string;
  reply_to?: string;
}

export function isTransactionalEmailQueueJob(value: unknown): value is TransactionalEmailQueueJob {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.kind === "v12_system_email" &&
    typeof rec.org_id === "string" &&
    typeof rec.to_email === "string" &&
    typeof rec.template_code === "string" &&
    typeof rec.idempotency_key === "string"
  );
}

export interface EnqueueTransactionalEmailInput {
  orgId: string;
  toEmail: string;
  templateCode: SystemEmailTemplateCode;
  locale?: SystemEmailLocale;
  variables?: Record<string, unknown>;
  vars?: Record<string, unknown>;
  idempotencyKey: string;
  replyTo?: string;
  orgName?: string;
  nowMs?: number;
}

export type EnqueueTransactionalEmailResult =
  | { ok: true; enqueued: boolean; deduplicated: boolean; outboxId: string }
  | { ok: false; code: string; status: number; message: string };

function mergeEmailVars(
  vars: Record<string, unknown> | undefined,
  variables: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return {
    ...(vars && typeof vars === "object" && !Array.isArray(vars) ? vars : {}),
    ...(variables && typeof variables === "object" && !Array.isArray(variables) ? variables : {}),
  };
}

/**
 * Records a `'pending'` outbox entry scoped by `(org_id, idempotency_key)` and enqueues
 * a `v12_system_email` job onto `env.DOMAIN_EVENTS`. Stores only `recipient_hash` in D1.
 */
export async function enqueueTransactionalEmail(
  env: W8Bindings,
  payload: EnqueueTransactionalEmailInput,
): Promise<EnqueueTransactionalEmailResult> {
  if (!isUltraFlagEnabled(env, "W8_SYSTEM_EMAILS_ENABLED")) {
    return { ok: false, code: "FEATURE_DISABLED", status: 404, message: "System emails disabled." };
  }
  const orgId = typeof payload.orgId === "string" ? payload.orgId.trim() : "";
  const toEmail = typeof payload.toEmail === "string" ? payload.toEmail.trim() : "";
  const idempotencyKey =
    typeof payload.idempotencyKey === "string" ? payload.idempotencyKey.trim() : "";
  const locale: SystemEmailLocale =
    payload.locale && LOCALE_SET.has(payload.locale) ? payload.locale : "en";

  if (
    !orgId ||
    !toEmail ||
    toEmail.length > 254 ||
    /[\r\n\0]/.test(toEmail) ||
    !EMAIL_RE.test(toEmail)
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      status: 400,
      message: "Valid orgId and toEmail required.",
    };
  }
  if (!TEMPLATE_SET.has(payload.templateCode)) {
    return { ok: false, code: "INVALID_INPUT", status: 400, message: "Unsupported template_code." };
  }
  if (!INTERNAL_IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return { ok: false, code: "INVALID_INPUT", status: 400, message: "Invalid idempotency_key." };
  }

  const existing = await findOrgOutboxByIdempotency(env.DB, orgId, idempotencyKey);
  if (existing) {
    return { ok: true, enqueued: false, deduplicated: true, outboxId: existing.id };
  }

  let orgName = payload.orgName?.trim() || "";
  if (!orgName) {
    const orgRow = await env.DB.prepare(`SELECT name FROM organizations WHERE id = ? LIMIT 1`)
      .bind(orgId)
      .first<{ name: string }>();
    orgName = orgRow?.name || "Kumiro Workspace";
  }

  const mergedVars = defaultTemplateVarsForEnv(
    env,
    payload.templateCode,
    mergeEmailVars(payload.vars, payload.variables),
  );
  const deployed = isDeployedEnv(env.ENV);
  const rendered = renderSystemEmailTemplate(
    payload.templateCode,
    locale,
    { ...mergedVars, org_name: orgName },
    { deployed },
  );
  const recipientHash = await sha256Hex(toEmail.toLowerCase());
  const fromDomain = resolveEmailFromDomain(env);
  const rawMode =
    typeof env.SYSTEM_EMAIL_DELIVERY_MODE === "string"
      ? env.SYSTEM_EMAIL_DELIVERY_MODE.trim().toLowerCase()
      : "";
  const initialProvider =
    rawMode === "resend" ? "resend" : rawMode === "webhook" ? "webhook_bridge" : "cloudflare";
  const nowIso = new Date(payload.nowMs ?? Date.now()).toISOString();
  const emailId = `eml_${randomHex(16)}`;

  const [insertRes] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO w8_system_email_outbox (
         id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
         from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at, claimed_at
       ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, NULL, ?, NULL)
       ON CONFLICT(org_id, idempotency_key) DO NOTHING`,
    ).bind(
      emailId,
      orgId,
      payload.templateCode,
      locale,
      recipientHash,
      initialProvider,
      fromDomain,
      rendered.subject,
      rendered.text,
      rendered.html,
      idempotencyKey,
      nowIso,
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO w8_email_idempotency (org_id, idempotency_key, outbox_id, created_at)
       SELECT org_id, idempotency_key, id, created_at
       FROM w8_system_email_outbox
       WHERE org_id = ? AND idempotency_key = ?`,
    ).bind(orgId, idempotencyKey),
  ]);

  if ((insertRes?.meta?.changes ?? 0) === 0) {
    const raced = await findOrgOutboxByIdempotency(env.DB, orgId, idempotencyKey);
    return { ok: true, enqueued: false, deduplicated: true, outboxId: raced?.id ?? emailId };
  }

  const hasMergedVars = Object.keys(mergedVars).length > 0;
  const job: TransactionalEmailQueueJob = {
    kind: "v12_system_email",
    org_id: orgId,
    to_email: toEmail,
    template_code: payload.templateCode,
    locale,
    ...(hasMergedVars ? { variables: mergedVars } : {}),
    idempotency_key: idempotencyKey,
    outbox_id: emailId,
    ...(payload.replyTo ? { reply_to: payload.replyTo } : {}),
  };

  try {
    if (!env.DOMAIN_EVENTS || typeof env.DOMAIN_EVENTS.send !== "function") {
      throw new Error("DOMAIN_EVENTS_UNAVAILABLE");
    }
    await env.DOMAIN_EVENTS.send(job);
    return { ok: true, enqueued: true, deduplicated: false, outboxId: emailId };
  } catch {
    await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM w8_email_idempotency
         WHERE org_id = ? AND idempotency_key = ? AND outbox_id = ?`,
      ).bind(orgId, idempotencyKey, emailId),
      env.DB.prepare(
        `DELETE FROM w8_system_email_outbox
         WHERE id = ? AND org_id = ? AND delivery_mode = 'pending' AND claimed_at IS NULL`,
      ).bind(emailId, orgId),
    ]).catch(() => {});
    return {
      ok: false,
      code: "QUEUE_ENQUEUE_FAILED",
      status: 503,
      message: "Failed to enqueue transactional email job.",
    };
  }
}

export type ProcessTransactionalEmailResult =
  | {
      ok: true;
      status: "sent" | "deduplicated";
      outboxId: string;
      provider?: EmailProvider;
      messageId?: string;
    }
  | {
      ok: false;
      retryable: boolean;
      code: string;
      status: number;
      message: string;
      outboxId?: string;
    };

/**
 * Processes a `v12_system_email` queue job using an atomic `'pending'` + `claimed_at`
 * 2-minute lease so crashed queue workers can be retried cleanly without duplicate sends.
 */
export async function processTransactionalEmailJob(
  env: W8Bindings,
  payload: TransactionalEmailQueueJob,
  options?: { fetcher?: typeof fetch; nowMs?: number },
): Promise<ProcessTransactionalEmailResult> {
  if (!isUltraFlagEnabled(env, "W8_SYSTEM_EMAILS_ENABLED")) {
    const outboxId =
      typeof payload.outbox_id === "string" && payload.outbox_id.trim()
        ? payload.outbox_id.trim()
        : undefined;
    return {
      ok: false,
      retryable: false,
      code: "FEATURE_DISABLED",
      status: 404,
      message: "System emails disabled.",
      ...(outboxId ? { outboxId } : {}),
    };
  }
  const orgId = typeof payload.org_id === "string" ? payload.org_id.trim() : "";
  const toEmail = typeof payload.to_email === "string" ? payload.to_email.trim() : "";
  const idempotencyKey =
    typeof payload.idempotency_key === "string" ? payload.idempotency_key.trim() : "";
  const locale: SystemEmailLocale =
    typeof payload.locale === "string" && LOCALE_SET.has(payload.locale) ? payload.locale : "en";

  if (
    !orgId ||
    !toEmail ||
    toEmail.length > 254 ||
    /[\r\n\0]/.test(toEmail) ||
    !EMAIL_RE.test(toEmail) ||
    !TEMPLATE_SET.has(payload.template_code) ||
    !INTERNAL_IDEMPOTENCY_KEY_RE.test(idempotencyKey)
  ) {
    return {
      ok: false,
      retryable: false,
      code: "INVALID_EMAIL_JOB",
      status: 400,
      message: "Invalid transactional email queue payload.",
    };
  }

  const resolved = await resolveEmailTransport(env, { fetcher: options?.fetcher });
  if (!resolved.ok) {
    if (payload.outbox_id) {
      await env.DB.prepare(
        `UPDATE w8_system_email_outbox
         SET error_code = ?
         WHERE id = ? AND org_id = ? AND delivery_mode = 'pending'`,
      )
        .bind(resolved.code, payload.outbox_id, orgId)
        .run()
        .catch(() => {});
    }
    return {
      ok: false,
      retryable: resolved.status === 503,
      code: resolved.code,
      status: resolved.status,
      message: resolved.message,
      ...(payload.outbox_id ? { outboxId: payload.outbox_id } : {}),
    };
  }

  const transport: EmailTransport = resolved.transport;
  const providerName = providerNameForProvider(transport.provider);
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const staleBeforeIso = new Date(nowMs - EMAIL_CLAIM_LEASE_MS).toISOString();
  const recipientHash = await sha256Hex(toEmail.toLowerCase());

  let existing: OutboxRow | null = null;
  if (typeof payload.outbox_id === "string" && payload.outbox_id.trim()) {
    existing = await env.DB.prepare(
      `SELECT ${OUTBOX_SELECT_COLS} FROM w8_system_email_outbox WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(payload.outbox_id.trim(), orgId)
      .first<OutboxRow>();
  }
  if (!existing) {
    existing = await findOrgOutboxByIdempotency(env.DB, orgId, idempotencyKey);
  }

  if (existing) {
    if (SENT_DELIVERY_MODES.has(existing.delivery_mode)) {
      return { ok: true, status: "deduplicated", outboxId: existing.id };
    }
    if (
      existing.delivery_mode === "pending" &&
      isLeaseActive(existing.claimed_at, staleBeforeIso)
    ) {
      return {
        ok: false,
        retryable: true,
        code: "EMAIL_CLAIM_IN_PROGRESS",
        status: 409,
        message: "Email delivery is currently leased by another worker.",
        outboxId: existing.id,
      };
    }
  }

  const sentLastHour = await countOrgSentEmailsLastHour(env.DB, orgId, nowMs);
  if (sentLastHour >= ORG_EMAIL_HOURLY_LIMIT) {
    if (existing && existing.delivery_mode === "pending") {
      await env.DB.prepare(
        `UPDATE w8_system_email_outbox
         SET delivery_mode = 'failed', claimed_at = NULL, error_code = 'RATE_LIMITED'
         WHERE id = ? AND org_id = ? AND delivery_mode = 'pending'`,
      )
        .bind(existing.id, orgId)
        .run()
        .catch(() => {});
    }
    return {
      ok: false,
      retryable: false,
      code: "RATE_LIMITED",
      status: 429,
      message: `Organization email rate limit exceeded (${ORG_EMAIL_HOURLY_LIMIT}/hour).`,
      ...(existing ? { outboxId: existing.id } : {}),
    };
  }

  let outboxId: string;
  let subject: string;
  let text: string;
  let html: string;

  if (!existing) {
    const mergedVars = defaultTemplateVarsForEnv(
      env,
      payload.template_code,
      mergeEmailVars(payload.vars, payload.variables),
    );
    const orgRow = await env.DB.prepare(`SELECT name FROM organizations WHERE id = ? LIMIT 1`)
      .bind(orgId)
      .first<{ name: string }>();
    const payloadOrgName =
      typeof mergedVars.org_name === "string" && mergedVars.org_name.trim().length > 0
        ? mergedVars.org_name.trim()
        : "";
    const dbOrgName =
      orgRow?.name && orgRow.name !== "[deleted]" && orgRow.name.trim().length > 0
        ? orgRow.name
        : "";
    const orgName =
      payload.template_code === "org_deleted"
        ? payloadOrgName || dbOrgName || "Kumiro Workspace"
        : dbOrgName || payloadOrgName || "Kumiro Workspace";
    const rendered = renderSystemEmailTemplate(
      payload.template_code,
      locale,
      { ...mergedVars, org_name: orgName },
      { deployed: isDeployedEnv(env.ENV) },
    );
    const candidateId = `eml_${randomHex(16)}`;
    const [insertRes] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO w8_system_email_outbox (
           id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
           from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at, claimed_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(org_id, idempotency_key) DO NOTHING`,
      ).bind(
        candidateId,
        orgId,
        payload.template_code,
        locale,
        recipientHash,
        providerName,
        transport.fromDomain,
        rendered.subject,
        rendered.text,
        rendered.html,
        idempotencyKey,
        nowIso,
        nowIso,
      ),
      env.DB.prepare(
        `INSERT OR IGNORE INTO w8_email_idempotency (org_id, idempotency_key, outbox_id, created_at)
         SELECT org_id, idempotency_key, id, created_at
         FROM w8_system_email_outbox
         WHERE org_id = ? AND idempotency_key = ?`,
      ).bind(orgId, idempotencyKey),
    ]);
    if ((insertRes?.meta?.changes ?? 0) === 1) {
      outboxId = candidateId;
      subject = rendered.subject;
      text = rendered.text;
      html = rendered.html;
    } else {
      existing = await findOrgOutboxByIdempotency(env.DB, orgId, idempotencyKey);
      if (!existing) {
        return {
          ok: false,
          retryable: true,
          code: "EMAIL_OUTBOX_ERROR",
          status: 503,
          message: "Failed to claim transactional email outbox row.",
        };
      }
      outboxId = existing.id;
      subject = existing.subject;
      text = existing.body_text;
      html = existing.body_html;
    }
  } else {
    outboxId = existing.id;
    subject = existing.subject;
    text = existing.body_text;
    html = existing.body_html;
  }

  if (existing) {
    if (SENT_DELIVERY_MODES.has(existing.delivery_mode)) {
      return { ok: true, status: "deduplicated", outboxId: existing.id };
    }
    if (existing.delivery_mode === "failed") {
      const reclaim = await env.DB.prepare(
        `UPDATE w8_system_email_outbox
         SET delivery_mode = 'pending', claimed_at = ?, provider_name = ?, error_code = NULL
         WHERE id = ? AND org_id = ? AND delivery_mode = 'failed'`,
      )
        .bind(nowIso, providerName, existing.id, orgId)
        .run();
      if ((reclaim.meta?.changes ?? 0) === 0) {
        return {
          ok: false,
          retryable: true,
          code: "EMAIL_CLAIM_IN_PROGRESS",
          status: 409,
          message: "Email delivery retry is currently in progress.",
          outboxId: existing.id,
        };
      }
    } else {
      const claim = await env.DB.prepare(
        `UPDATE w8_system_email_outbox
         SET claimed_at = ?, provider_name = ?, error_code = NULL
         WHERE id = ? AND org_id = ? AND delivery_mode = 'pending'
           AND (claimed_at IS NULL OR claimed_at < ?)`,
      )
        .bind(nowIso, providerName, existing.id, orgId, staleBeforeIso)
        .run();
      if ((claim.meta?.changes ?? 0) === 0) {
        const latest = await env.DB.prepare(
          `SELECT delivery_mode FROM w8_system_email_outbox WHERE id = ? AND org_id = ? LIMIT 1`,
        )
          .bind(existing.id, orgId)
          .first<{ delivery_mode: OutboxDeliveryMode }>();
        if (latest && SENT_DELIVERY_MODES.has(latest.delivery_mode)) {
          return { ok: true, status: "deduplicated", outboxId: existing.id };
        }
        return {
          ok: false,
          retryable: true,
          code: "EMAIL_CLAIM_IN_PROGRESS",
          status: 409,
          message: "Email delivery is currently leased by another worker.",
          outboxId: existing.id,
        };
      }
    }
  }

  const outcome = await transport.send({
    to: toEmail,
    ...(payload.reply_to ? { replyTo: payload.reply_to } : {}),
    subject,
    html,
    text,
    idempotencyKey,
  });

  if (outcome.ok) {
    const sentMode = sentDeliveryModeForProvider(outcome.provider);
    await env.DB.prepare(
      `UPDATE w8_system_email_outbox
       SET delivery_mode = ?, provider_name = ?, from_domain = ?, error_code = NULL, claimed_at = NULL
       WHERE id = ? AND org_id = ?`,
    )
      .bind(
        sentMode,
        providerNameForProvider(outcome.provider),
        transport.fromDomain,
        outboxId,
        orgId,
      )
      .run();
    return {
      ok: true,
      status: "sent",
      outboxId,
      provider: outcome.provider,
      messageId: outcome.messageId,
    };
  }

  if (outcome.retryable) {
    await env.DB.prepare(
      `UPDATE w8_system_email_outbox
       SET delivery_mode = 'pending', claimed_at = NULL, error_code = ?
       WHERE id = ? AND org_id = ?`,
    )
      .bind(outcome.code, outboxId, orgId)
      .run();
  } else {
    await env.DB.prepare(
      `UPDATE w8_system_email_outbox
       SET delivery_mode = 'failed', claimed_at = NULL, error_code = ?
       WHERE id = ? AND org_id = ?`,
    )
      .bind(outcome.code, outboxId, orgId)
      .run();
  }

  return {
    ok: false,
    retryable: outcome.retryable,
    code: outcome.code,
    status: outcome.status,
    message: outcome.message,
    outboxId,
  };
}

/** Marks an exhausted `v12_system_email` job as permanently failed once routed to DLQ. */
export async function markTransactionalEmailDeadLetter(
  env: W8Bindings,
  payload: TransactionalEmailQueueJob,
): Promise<void> {
  const orgId = payload.org_id?.trim();
  const idempotencyKey = payload.idempotency_key?.trim();
  if (!orgId || !idempotencyKey) return;
  await env.DB.prepare(
    `UPDATE w8_system_email_outbox
     SET delivery_mode = 'failed',
         claimed_at = NULL,
         error_code = COALESCE(error_code, 'QUEUE_MAX_RETRIES')
     WHERE org_id = ? AND idempotency_key = ? AND delivery_mode = 'pending'`,
  )
    .bind(orgId, idempotencyKey)
    .run();
}

async function resolveOrgOwnerEmail(
  db: D1Database,
  primaryUserId: string | null | undefined,
  fallbackUserId: string | null | undefined,
): Promise<{ email: string; displayName: string } | null> {
  const userIds = [primaryUserId, fallbackUserId].filter(
    (v, idx, arr): v is string => typeof v === "string" && v.length > 0 && arr.indexOf(v) === idx,
  );
  for (const userId of userIds) {
    const emailRow = await db
      .prepare(
        `SELECT lower(email) AS email FROM email_verified_identities WHERE user_id = ?
         UNION ALL
         SELECT lower(email) AS email FROM oauth_identities WHERE user_id = ? AND email IS NOT NULL
         UNION ALL
         SELECT lower(email) AS email FROM human_identities WHERE user_id = ? AND status = 'active' AND email IS NOT NULL
         LIMIT 1`,
      )
      .bind(userId, userId, userId)
      .first<{ email: string }>();
    const email = emailRow?.email?.trim().toLowerCase() ?? "";
    if (!email || !EMAIL_RE.test(email)) continue;
    const userRow = await db
      .prepare(`SELECT display_name FROM human_users WHERE id = ? LIMIT 1`)
      .bind(userId)
      .first<{ display_name: string }>();
    return { email, displayName: userRow?.display_name || "there" };
  }
  return null;
}

function billingUrlForEnv(env: W8Bindings): string {
  const origin = webOriginForEnv(env);
  return sanitizeSafeActionUrl(`${origin}/app/billing`, "https://kumiro.dev", {
    deployed: isDeployedEnv(env.ENV),
  });
}

/**
 * Cron sweep (M1 / T021): enqueues `trial_expiring` once per subscription whose trial
 * ends within the next 3 days, deduplicated by `trial_3d:${orgId}:${subId}`.
 */
export async function sweepTrialExpiringEmails(
  env: W8Bindings,
  nowMs: number = Date.now(),
): Promise<{ enqueued: number; skipped: number }> {
  if (!isUltraFlagEnabled(env, "W8_SYSTEM_EMAILS_ENABLED") || !env?.DB) {
    return { enqueued: 0, skipped: 0 };
  }
  const nowIso = new Date(nowMs).toISOString();
  const windowEndIso = new Date(nowMs + 3 * 86_400_000).toISOString();
  const rows = await env.DB.prepare(
    `SELECT bs.dodo_subscription_id, bs.org_id, bs.user_id, bs.plan_code, bs.trial_ends_at,
            o.name AS org_name, o.created_by_user_id
     FROM billing_subscriptions bs
     JOIN organizations o ON o.id = bs.org_id
     WHERE bs.status = 'trialing'
       AND bs.org_id IS NOT NULL
       AND o.status = 'active'
       AND bs.trial_ends_at IS NOT NULL
       AND bs.trial_ends_at > ?
       AND bs.trial_ends_at <= ?
       AND NOT EXISTS (
         SELECT 1 FROM w8_email_idempotency ei
         WHERE ei.org_id = bs.org_id
           AND ei.idempotency_key = 'trial_3d:' || bs.org_id || ':' || bs.dodo_subscription_id
       )
     ORDER BY bs.trial_ends_at ASC
     LIMIT 100`,
  )
    .bind(nowIso, windowEndIso)
    .all<{
      dodo_subscription_id: string;
      org_id: string;
      user_id: string;
      plan_code: string;
      trial_ends_at: string;
      org_name: string;
      created_by_user_id: string;
    }>();

  const billingUrl = billingUrlForEnv(env);
  let enqueued = 0;
  let skipped = 0;
  for (const row of rows.results ?? []) {
    const idempotencyKey = `trial_3d:${row.org_id}:${row.dodo_subscription_id}`;
    const contact = await resolveOrgOwnerEmail(env.DB, row.created_by_user_id, row.user_id);
    if (!contact) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO w8_email_idempotency (org_id, idempotency_key, outbox_id, created_at)
         VALUES (?, ?, 'no_recipient', ?)`,
      )
        .bind(row.org_id, idempotencyKey, nowIso)
        .run();
      skipped += 1;
      continue;
    }
    const endsMs = Date.parse(row.trial_ends_at);
    const daysLeft = Number.isFinite(endsMs)
      ? Math.max(1, Math.ceil((endsMs - nowMs) / 86_400_000))
      : 3;
    const res = await enqueueTransactionalEmail(env, {
      orgId: row.org_id,
      toEmail: contact.email,
      templateCode: "trial_expiring",
      locale: "en",
      orgName: row.org_name,
      idempotencyKey,
      variables: {
        display_name: contact.displayName,
        days_left: daysLeft,
        trial_ends_at: row.trial_ends_at,
        plan_name: formatPlanLabel(row.plan_code),
        billing_url: billingUrl,
      },
      nowMs,
    });
    if (res.ok && res.enqueued) enqueued += 1;
    else skipped += 1;
  }
  return { enqueued, skipped };
}

/**
 * Cron sweep (M1 / T021): enqueues day-5 `payment_failed_dunning` emails for `past_due`
 * subscriptions with `grace_until` within 2 days, deduplicated by
 * `dunning_d5:${orgId}:${subId}:${graceUntil}`.
 */
export async function sweepPaymentFailedDunningEmails(
  env: W8Bindings,
  nowMs: number = Date.now(),
): Promise<{ enqueued: number; skipped: number }> {
  if (!isUltraFlagEnabled(env, "W8_SYSTEM_EMAILS_ENABLED") || !env?.DB) {
    return { enqueued: 0, skipped: 0 };
  }
  const nowIso = new Date(nowMs).toISOString();
  const windowEndIso = new Date(nowMs + 2 * 86_400_000).toISOString();
  const rows = await env.DB.prepare(
    `SELECT bs.dodo_subscription_id, bs.org_id, bs.user_id, bs.grace_until, bs.dunning_attempt,
            o.name AS org_name, o.created_by_user_id
     FROM billing_subscriptions bs
     JOIN organizations o ON o.id = bs.org_id
     WHERE bs.status = 'past_due'
       AND bs.org_id IS NOT NULL
       AND o.status = 'active'
       AND bs.grace_until IS NOT NULL
       AND bs.grace_until > ?
       AND bs.grace_until <= ?
       AND NOT EXISTS (
         SELECT 1 FROM w8_email_idempotency ei
         WHERE ei.org_id = bs.org_id
           AND ei.idempotency_key = 'dunning_d5:' || bs.org_id || ':' || bs.dodo_subscription_id || ':' || bs.grace_until
       )
     ORDER BY bs.grace_until ASC
     LIMIT 100`,
  )
    .bind(nowIso, windowEndIso)
    .all<{
      dodo_subscription_id: string;
      org_id: string;
      user_id: string;
      grace_until: string;
      dunning_attempt: number;
      org_name: string;
      created_by_user_id: string;
    }>();

  const billingUrl = billingUrlForEnv(env);
  let enqueued = 0;
  let skipped = 0;
  for (const row of rows.results ?? []) {
    const idempotencyKey = `dunning_d5:${row.org_id}:${row.dodo_subscription_id}:${row.grace_until}`;
    const contact = await resolveOrgOwnerEmail(env.DB, row.created_by_user_id, row.user_id);
    if (!contact) {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO w8_email_idempotency (org_id, idempotency_key, outbox_id, created_at)
         VALUES (?, ?, 'no_recipient', ?)`,
      )
        .bind(row.org_id, idempotencyKey, nowIso)
        .run();
      skipped += 1;
      continue;
    }
    const res = await enqueueTransactionalEmail(env, {
      orgId: row.org_id,
      toEmail: contact.email,
      templateCode: "payment_failed_dunning",
      locale: "en",
      orgName: row.org_name,
      idempotencyKey,
      variables: {
        display_name: contact.displayName,
        attempt: Math.max(2, (row.dunning_attempt ?? 0) + 1),
        grace_until: row.grace_until,
        billing_url: billingUrl,
      },
      nowMs,
    });
    if (res.ok && res.enqueued) enqueued += 1;
    else skipped += 1;
  }
  return { enqueued, skipped };
}

/**
 * Cron sweep (M1 / T021): downgrades `past_due` subscriptions whose 7-day `grace_until`
 * has elapsed back to `free` with `entitlement_status = 'revoked'`.
 */
export async function sweepExpiredGraceSubscriptions(
  env: W8Bindings,
  nowMs: number = Date.now(),
): Promise<{ downgraded: number }> {
  if (!env?.DB) return { downgraded: 0 };
  const nowIso = new Date(nowMs).toISOString();
  const candidates = await env.DB.prepare(
    `SELECT bs.dodo_subscription_id, bs.org_id, bs.user_id, bs.plan_code, bs.grace_until,
            o.name AS org_name, o.created_by_user_id, o.status AS org_status
     FROM billing_subscriptions bs
     LEFT JOIN organizations o ON o.id = bs.org_id
     WHERE bs.status = 'past_due'
       AND bs.grace_until IS NOT NULL
       AND bs.grace_until <= ?
     ORDER BY bs.grace_until ASC
     LIMIT 100`,
  )
    .bind(nowIso)
    .all<{
      dodo_subscription_id: string;
      org_id: string | null;
      user_id: string;
      plan_code: string;
      grace_until: string;
      org_name: string | null;
      created_by_user_id: string | null;
      org_status: string | null;
    }>();

  const billingUrl = billingUrlForEnv(env);
  const emailsEnabled = isUltraFlagEnabled(env, "W8_SYSTEM_EMAILS_ENABLED");
  let downgraded = 0;

  for (const row of candidates.results ?? []) {
    const isRealUpstream = isRealUpstreamDodoSubIdLocal(row.dodo_subscription_id);
    const upd = await env.DB.prepare(
      `UPDATE billing_subscriptions
       SET status = 'free',
           plan_code = 'free',
           plan_tier = 'free',
           entitlement_status = 'revoked',
           grace_until = NULL,
           seats = 1,
           seat_quantity = 1,
           dunning_attempt = 0,
           next_retry_at = NULL,
           cancel_at_period_end = 0,
           pending_plan_change_json = NULL,
           dodo_cancel_pending = ?,
           updated_at = ?
       WHERE dodo_subscription_id = ?
         AND status = 'past_due'
         AND grace_until IS NOT NULL
         AND grace_until <= ?`,
    )
      .bind(isRealUpstream ? 1 : 0, nowIso, row.dodo_subscription_id, nowIso)
      .run();
    if ((upd.meta?.changes ?? 0) === 0) continue;
    downgraded += 1;

    if (
      isRealUpstream &&
      row.org_id &&
      env.DOMAIN_EVENTS &&
      typeof env.DOMAIN_EVENTS.send === "function"
    ) {
      await env.DOMAIN_EVENTS.send({
        kind: "v12_dodo_cancel_retry",
        org_id: row.org_id,
        dodo_subscription_id: row.dodo_subscription_id,
      }).catch(() => {});
    }

    if (emailsEnabled && row.org_id && row.org_status === "active") {
      const contact = await resolveOrgOwnerEmail(env.DB, row.created_by_user_id, row.user_id);
      if (contact) {
        await enqueueTransactionalEmail(env, {
          orgId: row.org_id,
          toEmail: contact.email,
          templateCode: "payment_failed_dunning",
          locale: "en",
          ...(row.org_name ? { orgName: row.org_name } : {}),
          idempotencyKey: `grace_expired:${row.org_id}:${row.dodo_subscription_id}`,
          variables: {
            display_name: contact.displayName,
            attempt: 3,
            grace_until: row.grace_until,
            plan_name: formatPlanLabel(row.plan_code),
            billing_url: billingUrl,
          },
          nowMs,
        }).catch(() => {});
      }
    }
  }
  return { downgraded };
}

function orgHistoryDaysSql(orgIdExpr: string): string {
  return `CASE
    WHEN EXISTS (
      SELECT 1 FROM billing_subscriptions bs
      WHERE bs.org_id = ${orgIdExpr}
        AND (
          bs.status IN ('active', 'trialing')
          OR (
            bs.status = 'disputed'
            AND lower(COALESCE(bs.dispute_status, 'none')) != 'lost'
            AND lower(COALESCE(bs.entitlement_status, '')) != 'revoked'
          )
          OR (bs.status IN ('past_due', 'dunning') AND bs.grace_until IS NOT NULL AND bs.grace_until > ?)
        )
        AND (bs.plan_tier = 'team' OR bs.plan_code LIKE 'team%')
    ) THEN ?
    WHEN EXISTS (
      SELECT 1 FROM billing_subscriptions bs
      WHERE bs.org_id = ${orgIdExpr}
        AND (
          bs.status IN ('active', 'trialing')
          OR (
            bs.status = 'disputed'
            AND lower(COALESCE(bs.dispute_status, 'none')) != 'lost'
            AND lower(COALESCE(bs.entitlement_status, '')) != 'revoked'
          )
          OR (bs.status IN ('past_due', 'dunning') AND bs.grace_until IS NOT NULL AND bs.grace_until > ?)
        )
        AND (bs.plan_tier = 'pro' OR bs.plan_code LIKE 'pro%')
    ) THEN ?
    ELSE ?
  END`;
}

/**
 * Cron sweep (M1 / T021): prunes expired D1 outbox entries and D1 room history
 * (`room_activity`, `w3_thread_messages`) beyond each org's canonical plan `history_days`
 * in bounded batches of 500 rows per tick. Does not delete immutable `domain_events` or DO SQLite.
 */
export async function sweepPlanHistoryRetention(
  env: W8Bindings,
  nowMs: number = Date.now(),
): Promise<{
  pruned_outbox: number;
  pruned_idempotency: number;
  pruned_room_activity: number;
  pruned_thread_messages: number;
  pruned_search_index: number;
  pruned_reactions: number;
}> {
  if (
    (!flagOn(env?.BILLING_ENABLED) && !isUltraFlagEnabled(env, "W7_ENTITLEMENTS_V2_ENABLED")) ||
    !env?.DB
  ) {
    return {
      pruned_outbox: 0,
      pruned_idempotency: 0,
      pruned_room_activity: 0,
      pruned_thread_messages: 0,
      pruned_search_index: 0,
      pruned_reactions: 0,
    };
  }
  const nowIso = new Date(nowMs).toISOString();
  const teamDays = PLANS.team.historyDays;
  const proDays = PLANS.pro.historyDays;
  const freeDays = PLANS.free.historyDays;

  const outboxRes = await env.DB.prepare(
    `DELETE FROM w8_system_email_outbox
     WHERE id IN (
       SELECT t.id
       FROM w8_system_email_outbox t
       WHERE t.created_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || (${orgHistoryDaysSql("t.org_id")}) || ' days')
       ORDER BY t.created_at ASC
       LIMIT 500
     )`,
  )
    .bind(nowIso, nowIso, teamDays, nowIso, proDays, freeDays)
    .run();

  const idemRes = await env.DB.prepare(
    `DELETE FROM w8_email_idempotency
     WHERE rowid IN (
       SELECT ei.rowid
       FROM w8_email_idempotency ei
       WHERE (
         ei.outbox_id != 'no_recipient'
         AND NOT EXISTS (
           SELECT 1 FROM w8_system_email_outbox o WHERE o.id = ei.outbox_id
         )
       ) OR (
         ei.outbox_id = 'no_recipient'
         AND ei.created_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || (${orgHistoryDaysSql("ei.org_id")}) || ' days')
       )
       LIMIT 500
     )`,
  )
    .bind(nowIso, nowIso, teamDays, nowIso, proDays, freeDays)
    .run();

  const activityRes = await env.DB.prepare(
    `DELETE FROM room_activity
     WHERE id IN (
       SELECT t.id
       FROM room_activity t
       WHERE t.created_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || (${orgHistoryDaysSql("t.org_id")}) || ' days')
       ORDER BY t.created_at ASC
       LIMIT 500
     )`,
  )
    .bind(nowIso, nowIso, teamDays, nowIso, proDays, freeDays)
    .run();

  const threadRes = await env.DB.prepare(
    `DELETE FROM w3_thread_messages
     WHERE id IN (
       SELECT t.id
       FROM w3_thread_messages t
       WHERE t.created_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || (${orgHistoryDaysSql("t.org_id")}) || ' days')
       ORDER BY t.created_at ASC
       LIMIT 500
     )`,
  )
    .bind(nowIso, nowIso, teamDays, nowIso, proDays, freeDays)
    .run();

  let prunedSearchIndex = 0;
  let prunedReactions = 0;
  if (env.ROOM && typeof env.ROOM.getByName === "function") {
    let remainingSearch = 500;
    let remainingReactions = 500;
    const roomRows = await env.DB.prepare(
      `SELECT u.org_id, u.room_id, (${orgHistoryDaysSql("u.org_id")}) AS history_days
       FROM (
         SELECT DISTINCT org_id, room_id FROM room_message_search_index
         UNION
         SELECT DISTINCT org_id, room_id FROM room_message_reactions
       ) u
       ORDER BY RANDOM()
       LIMIT 50`,
    )
      .bind(nowIso, teamDays, nowIso, proDays, freeDays)
      .all<{ org_id: string; room_id: string; history_days: number }>()
      .catch(() => ({
        results: [] as Array<{ org_id: string; room_id: string; history_days: number }>,
      }));
    for (const row of roomRows.results ?? []) {
      if (remainingSearch <= 0 && remainingReactions <= 0) break;
      if (!isId(row.org_id, "org") || !isId(row.room_id, "room")) continue;
      const historyDays = Number(row.history_days);
      if (!Number.isFinite(historyDays) || historyDays < 1) continue;
      const cutoffIso = new Date(nowMs - historyDays * 86_400_000).toISOString();
      let minSeq: number | null;
      try {
        const stub = env.ROOM.getByName(`room:${row.org_id}:${row.room_id}`);
        if (typeof stub.minSeqSince !== "function") continue;
        const seqRes = await stub.minSeqSince({
          orgId: row.org_id,
          roomId: row.room_id,
          minCreatedAt: cutoffIso,
        });
        minSeq = seqRes?.minSeq ?? null;
      } catch {
        continue;
      }
      if (minSeq === null) continue;
      if (remainingSearch > 0) {
        const delSearch = await env.DB.prepare(
          `DELETE FROM room_message_search_index
           WHERE rowid IN (
             SELECT rowid FROM room_message_search_index
             WHERE org_id = ? AND room_id = ? AND CAST(seq AS INTEGER) < ?
             LIMIT ?
           )`,
        )
          .bind(row.org_id, row.room_id, minSeq, remainingSearch)
          .run()
          .catch(() => null);
        const changes = delSearch?.meta?.changes ?? 0;
        prunedSearchIndex += changes;
        remainingSearch -= changes;
      }
      if (remainingReactions > 0) {
        const delReactions = await env.DB.prepare(
          `DELETE FROM room_message_reactions
           WHERE rowid IN (
             SELECT rowid FROM room_message_reactions
             WHERE org_id = ? AND room_id = ? AND seq < ?
             LIMIT ?
           )`,
        )
          .bind(row.org_id, row.room_id, minSeq, remainingReactions)
          .run()
          .catch(() => null);
        const changes = delReactions?.meta?.changes ?? 0;
        prunedReactions += changes;
        remainingReactions -= changes;
      }
    }
  }

  return {
    pruned_outbox: outboxRes.meta?.changes ?? 0,
    pruned_idempotency: idemRes.meta?.changes ?? 0,
    pruned_room_activity: activityRes.meta?.changes ?? 0,
    pruned_thread_messages: threadRes.meta?.changes ?? 0,
    pruned_search_index: prunedSearchIndex,
    pruned_reactions: prunedReactions,
  };
}

/**
 * Cron sweep (M1 / T021): enqueues up to 20 pending Dodo subscription cancellations
 * (`dodo_cancel_pending = 1`) onto `env.DOMAIN_EVENTS`.
 */
export async function sweepDodoCancelPending(env: W8Bindings): Promise<{ enqueued: number }> {
  if (!env?.DB) {
    return { enqueued: 0 };
  }
  const nowIso = new Date().toISOString();
  // Immediately clear synthetic/local subscription IDs so they cannot clog the LIMIT 20 batch (BE-M1).
  const clearRes = await env.DB.prepare(
    `UPDATE billing_subscriptions
     SET dodo_cancel_pending = 0, updated_at = ?
     WHERE dodo_cancel_pending = 1
       AND (
         substr(dodo_subscription_id, 1, 12) = 'admin_trial:'
         OR substr(dodo_subscription_id, 1, 15) = 'admin_override:'
         OR substr(dodo_subscription_id, 1, 10) = 'legacy_v2:'
         OR substr(dodo_subscription_id, 1, 10) = 'sub_local_'
         OR substr(dodo_subscription_id, 1, 10) = 'sub_local:'
       )`,
  )
    .bind(nowIso)
    .run();
  if ((clearRes.meta?.changes ?? 0) > 0) {
    await env.DB.prepare(
      `UPDATE organizations
       SET deletion_status = 'ready', updated_at = ?
       WHERE deletion_status = 'deletion_retry_pending'
         AND NOT EXISTS (
           SELECT 1 FROM billing_subscriptions bs
           WHERE bs.org_id = organizations.id AND bs.dodo_cancel_pending = 1
         )`,
    )
      .bind(nowIso)
      .run()
      .catch(() => {});
  }
  if (!env.DOMAIN_EVENTS || typeof env.DOMAIN_EVENTS.send !== "function") {
    return { enqueued: 0 };
  }
  const rows = await env.DB.prepare(
    `SELECT org_id, dodo_subscription_id
     FROM billing_subscriptions
     WHERE dodo_cancel_pending = 1
       AND org_id IS NOT NULL
     ORDER BY updated_at ASC
     LIMIT 20`,
  ).all<{ org_id: string; dodo_subscription_id: string }>();

  let enqueued = 0;
  for (const row of rows.results ?? []) {
    await env.DOMAIN_EVENTS.send({
      kind: "v12_dodo_cancel_retry",
      org_id: row.org_id,
      dodo_subscription_id: row.dodo_subscription_id,
    });
    // Bump updated_at so subsequent sweeps rotate fairly across orgs when > 20 are pending.
    await env.DB.prepare(
      `UPDATE billing_subscriptions
       SET updated_at = ?
       WHERE org_id = ? AND dodo_subscription_id = ? AND dodo_cancel_pending = 1`,
    )
      .bind(new Date().toISOString(), row.org_id, row.dodo_subscription_id)
      .run()
      .catch(() => {});
    enqueued += 1;
  }
  return { enqueued };
}

function sanitizeOutboxRow(row: OutboxRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    template_code: row.template_code,
    locale: row.locale,
    recipient_hash: row.recipient_hash,
    delivery_mode: row.delivery_mode,
    provider_name: row.provider_name,
    from_domain: row.from_domain,
    subject: row.subject,
    idempotency_key: row.idempotency_key,
    error_code: row.error_code,
    created_at: row.created_at,
  };
}

function sanitizeIncidentResponse(
  inc: StatusIncidentRow,
  updates: StatusIncidentUpdateRow[],
  sanitizeText: boolean,
) {
  return {
    id: inc.id,
    title: sanitizeText ? sanitizePublicText(inc.title) : inc.title,
    severity: inc.severity,
    status: inc.status,
    affected_components: safeParseStringArray(inc.affected_components_json),
    started_at: inc.started_at,
    resolved_at: inc.resolved_at,
    updated_at: inc.updated_at,
    updates: updates.map((u) => ({
      id: u.id,
      status: u.status,
      message: sanitizeText ? sanitizePublicText(u.message) : u.message,
      created_at: u.created_at,
    })),
  };
}

function sanitizeChangelogEntry(row: ChangelogRow) {
  return {
    id: row.id,
    slug: row.slug,
    version_tag: sanitizePublicText(row.version_tag),
    category: row.category,
    title_en: sanitizePublicText(row.title_en),
    title_vi: sanitizePublicText(row.title_vi),
    title_ja: sanitizePublicText(row.title_ja),
    summary_en: sanitizePublicText(row.summary_en),
    summary_vi: sanitizePublicText(row.summary_vi),
    summary_ja: sanitizePublicText(row.summary_ja),
    pr_number: row.pr_number,
    published_at: row.published_at,
  };
}

async function requireHumanOrgAdmin(
  c: Ctx,
): Promise<
  { ok: true; orgId: string; orgName: string; userId: string } | { ok: false; response: Response }
> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: w8Err(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "room.read",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );

  if (principal.decision !== "ALLOW" || !principal.actorId || !principal.actorType) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return { ok: false, response: w8Err(c, 404, "NOT_FOUND", "Organization was not found.") };
    }
    if (principal.reason === "CSRF_INVALID" || principal.reason === "NO_SCOPE") {
      return { ok: false, response: w8Err(c, 403, principal.reason, "Forbidden.") };
    }
    return {
      ok: false,
      response: w8Err(c, 401, "SESSION_INVALID", "Valid human session is required."),
    };
  }

  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: w8Err(c, 403, "NO_PERMISSION", "Endpoint requires a human session."),
    };
  }

  const orgRow = await c.env.DB.prepare(
    `SELECT name, status FROM organizations WHERE id = ? LIMIT 1`,
  )
    .bind(orgId)
    .first<{ name: string; status: string }>();
  if (!orgRow || orgRow.status !== "active") {
    return { ok: false, response: w8Err(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const resolved = await resolveW7HumanRole(c.env, orgId, principal.actorId);
  if (!resolved.active || (resolved.role !== "owner" && resolved.role !== "admin")) {
    return {
      ok: false,
      response: w8Err(
        c,
        403,
        "NO_PERMISSION",
        "Only organization owner or admin may access this resource.",
      ),
    };
  }

  return { ok: true, orgId, orgName: orgRow.name, userId: principal.actorId };
}

function auditCategoryForTemplate(
  templateCode: SystemEmailTemplateCode,
): "auth.login" | "role.change" | "billing.event" {
  if (templateCode === "welcome") return "auth.login";
  if (templateCode === "member_invite") return "role.change";
  return "billing.event";
}

/** Registers W8 public status, admin incident management, public changelog, and system email routes. */
export function registerW8StatusEmailRoutes(
  app: ApiApp,
  options?: { fetcher?: typeof fetch },
): void {
  const fetcher: typeof fetch = options?.fetcher ?? fetch;

  app.use("/v1/status/public", requireUltraFlag("W8_PUBLIC_STATUS_ENABLED"));
  app.use("/v1/changelog/public", requireUltraFlag("W8_DOCS_V2_ENABLED"));
  app.use("/orgs/:orgId/emails/v2/*", requireUltraFlag("W8_SYSTEM_EMAILS_ENABLED"));

  app.get("/v1/status/public", async (c) => {
    const clientIp = extractClientIp(c);
    let rateLimitDbFailed = false;
    try {
      const rl = await consumeRateLimit(c.env.DB, {
        scopeType: "ip",
        scopeId: await sha256Hex(`w8_status:${clientIp}`),
        defaultRpm: 120,
      });
      if (!rl.allowed) {
        c.header("retry-after", String(rl.retryAfterSeconds));
        return w8Err(c, 429, "RATE_LIMITED", "Too many status requests. Try again later.");
      }
    } catch {
      rateLimitDbFailed = true;
    }

    const nowIso = new Date().toISOString();
    let dbOk = false;
    if (!rateLimitDbFailed) {
      try {
        const ping = await c.env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
        dbOk = ping?.ok === 1;
      } catch {
        dbOk = false;
      }
    }

    const sinceMinute = new Date(Date.now() - 60 * 60_000).toISOString().slice(0, 16);
    let totalRequests = 0;
    let errors5xx = 0;
    let doBusy = 0;
    let totalLatencyMs = 0;
    let maxLatencyMs = 0;
    let p95LatencyMs = 0;
    let lastHealthCheckAt = nowIso;

    try {
      const metricsRes = await c.env.DB.prepare(
        `SELECT request_count, error_5xx_count, do_busy_count, max_latency_ms, total_latency_ms, updated_at
         FROM system_request_metrics
         WHERE bucket_minute >= ?
         ORDER BY bucket_minute DESC
         LIMIT 200`,
      )
        .bind(sinceMinute)
        .all<{
          request_count: number;
          error_5xx_count: number;
          do_busy_count: number;
          max_latency_ms: number;
          total_latency_ms: number;
          updated_at: string;
        }>();

      const buckets = metricsRes.results ?? [];
      const maxSamples: number[] = [];
      let latestUpdatedAt = "";
      for (const row of buckets) {
        totalRequests += row.request_count;
        errors5xx += row.error_5xx_count;
        doBusy += row.do_busy_count;
        totalLatencyMs += row.total_latency_ms;
        if (row.max_latency_ms > maxLatencyMs) {
          maxLatencyMs = row.max_latency_ms;
        }
        maxSamples.push(row.max_latency_ms);
        if (row.updated_at && row.updated_at > latestUpdatedAt) {
          latestUpdatedAt = row.updated_at;
        }
      }
      if (maxSamples.length > 0) {
        maxSamples.sort((a, b) => a - b);
        p95LatencyMs = maxSamples[Math.ceil(maxSamples.length * 0.95) - 1] ?? maxLatencyMs;
      }
      if (latestUpdatedAt) {
        lastHealthCheckAt = latestUpdatedAt;
      }
    } catch {
      // Telemetry metrics table is best-effort.
    }

    const avgLatencyMs =
      totalRequests > 0 ? Math.round((totalLatencyMs / totalRequests) * 100) / 100 : 0;

    let seededComponents: StatusComponentRow[] = [];
    try {
      const compRows = await c.env.DB.prepare(
        `SELECT id, slug, name_en, name_vi, name_ja, status, display_order, updated_at
         FROM w8_status_components
         ORDER BY display_order ASC, id ASC`,
      ).all<StatusComponentRow>();
      seededComponents = compRows.results ?? [];
    } catch {
      dbOk = false;
    }

    const components: StatusComponentRow[] =
      seededComponents.length > 0
        ? seededComponents.map((row) => ({
            id: row.id,
            slug: row.slug,
            name_en: sanitizePublicText(row.name_en),
            name_vi: sanitizePublicText(row.name_vi),
            name_ja: sanitizePublicText(row.name_ja),
            status: COMPONENT_STATE_SET.has(row.status) ? row.status : "operational",
            display_order: row.display_order,
            updated_at: row.updated_at,
          }))
        : DEFAULT_CORE_COMPONENTS.map((comp) => ({
            ...comp,
            status: "operational" as StatusComponentState,
            updated_at: lastHealthCheckAt,
          }));

    let activeRows: StatusIncidentRow[] = [];
    let recentRows: StatusIncidentRow[] = [];
    const updatesByIncident = new Map<string, StatusIncidentUpdateRow[]>();

    try {
      const [activeRes, recentRes] = await Promise.all([
        c.env.DB.prepare(
          `SELECT id, title, severity, status, affected_components_json, started_at, resolved_at, updated_at
           FROM w8_status_incidents
           WHERE status != 'resolved'
           ORDER BY started_at DESC, id ASC
           LIMIT 20`,
        ).all<StatusIncidentRow>(),
        c.env.DB.prepare(
          `SELECT id, title, severity, status, affected_components_json, started_at, resolved_at, updated_at
           FROM w8_status_incidents
           WHERE status = 'resolved'
           ORDER BY COALESCE(resolved_at, updated_at) DESC, id ASC
           LIMIT 10`,
        ).all<StatusIncidentRow>(),
      ]);

      activeRows = activeRes.results ?? [];
      recentRows = recentRes.results ?? [];
      const incidentIds = [...activeRows, ...recentRows].map((r) => r.id);

      if (incidentIds.length > 0) {
        const placeholders = incidentIds.map(() => "?").join(", ");
        const updatesRes = await c.env.DB.prepare(
          `SELECT id, incident_id, status, message, created_at
           FROM w8_status_incident_updates
           WHERE incident_id IN (${placeholders})
           ORDER BY created_at ASC, id ASC`,
        )
          .bind(...incidentIds)
          .all<StatusIncidentUpdateRow>();

        for (const upd of updatesRes.results ?? []) {
          const list = updatesByIncident.get(upd.incident_id) ?? [];
          list.push(upd);
          updatesByIncident.set(upd.incident_id, list);
        }
      }
    } catch {
      dbOk = false;
    }

    const componentBySlug = new Map<string, StatusComponentRow>();
    for (const comp of components) {
      componentBySlug.set(comp.slug, comp);
    }

    for (const inc of activeRows) {
      if (inc.status === "resolved") continue;
      const incState = mapIncidentSeverityToState(inc.severity);
      for (const affectedSlug of safeParseStringArray(inc.affected_components_json)) {
        const target = componentBySlug.get(affectedSlug);
        if (target) {
          target.status = worseStatus(target.status, incState);
        }
      }
    }

    if (!dbOk) {
      const dbComponent = componentBySlug.get("database-storage");
      if (dbComponent) {
        dbComponent.status = worseStatus(dbComponent.status, "major_outage");
      }
    }

    let overallStatus: StatusComponentState = dbOk ? "operational" : "major_outage";
    if (totalRequests >= 20) {
      const errorRatio = errors5xx / totalRequests;
      if (errorRatio >= 0.9) {
        overallStatus = worseStatus(overallStatus, "partial_outage");
      } else if (errorRatio >= 0.5) {
        overallStatus = worseStatus(overallStatus, "degraded");
      }
    }
    for (const comp of components) {
      overallStatus = worseStatus(overallStatus, comp.status);
    }
    for (const inc of activeRows) {
      if (inc.status === "resolved") continue;
      overallStatus = worseStatus(overallStatus, mapIncidentSeverityToState(inc.severity));
    }

    c.header("cache-control", "no-store");
    return c.json({
      overall_status: overallStatus,
      components,
      active_incidents: activeRows.map((inc) =>
        sanitizeIncidentResponse(inc, updatesByIncident.get(inc.id) ?? [], true),
      ),
      recent_incidents: recentRows.map((inc) =>
        sanitizeIncidentResponse(inc, updatesByIncident.get(inc.id) ?? [], true),
      ),
      telemetry: {
        db_ok: dbOk,
        total_requests: totalRequests,
        errors_5xx: errors5xx,
        do_busy: doBusy,
        avg_latency_ms: avgLatencyMs,
        p95_latency_ms: p95LatencyMs,
        max_latency_ms: maxLatencyMs,
      },
      last_health_check_at: lastHealthCheckAt,
    });
  });

  // Admin component status update — ALWAYS verifies platform admin BEFORE checking feature flag.
  app.patch("/admin/w8/status/components/:slug", async (c) => {
    const adminAuth = await requireW8PlatformAdmin(c);
    if (!adminAuth.ok) return adminAuth.response;
    if (!isUltraFlagEnabled(c.env, "W8_PUBLIC_STATUS_ENABLED")) {
      return w8Err(c, 404, "FEATURE_DISABLED", "Feature is disabled.");
    }

    const slug = c.req.param("slug").trim();
    if (!COMPONENT_SLUG_RE.test(slug)) {
      return w8Err(c, 400, "INVALID_INPUT", "Invalid component slug.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return w8Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const statusRaw = typeof body.status === "string" ? body.status.trim().toLowerCase() : "";
    if (!COMPONENT_STATE_SET.has(statusRaw)) {
      return w8Err(c, 400, "INVALID_INPUT", "Invalid component status.");
    }
    const nextStatus = statusRaw as StatusComponentState;

    let nextDisplayName: string | null = null;
    if (body.display_name !== undefined) {
      if (typeof body.display_name !== "string") {
        return w8Err(c, 400, "INVALID_INPUT", "display_name must be a string.");
      }
      const sanitizedName = sanitizePublicText(sanitizeHeaderInput(body.display_name, "", 120));
      if (sanitizedName.length < 2) {
        return w8Err(c, 400, "INVALID_INPUT", "Valid display_name (2-120 chars) is required.");
      }
      nextDisplayName = sanitizedName;
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.batch(
      DEFAULT_CORE_COMPONENTS.map((comp) =>
        c.env.DB.prepare(
          `INSERT OR IGNORE INTO w8_status_components (
             id, slug, name_en, name_vi, name_ja, status, display_order, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'operational', ?, ?)`,
        ).bind(
          comp.id,
          comp.slug,
          comp.name_en,
          comp.name_vi,
          comp.name_ja,
          comp.display_order,
          nowIso,
        ),
      ),
    );

    const existing = await c.env.DB.prepare(
      `SELECT id, slug, name_en, name_vi, name_ja, status, display_order, updated_at
       FROM w8_status_components
       WHERE slug = ?
       LIMIT 1`,
    )
      .bind(slug)
      .first<StatusComponentRow>();
    if (!existing) {
      return w8Err(c, 404, "NOT_FOUND", "Status component was not found.");
    }

    const resolvedNameEn = nextDisplayName ?? sanitizePublicText(existing.name_en);
    await c.env.DB.prepare(
      `UPDATE w8_status_components
       SET status = ?, name_en = ?, updated_at = ?
       WHERE slug = ?`,
    )
      .bind(nextStatus, resolvedNameEn, nowIso, slug)
      .run();

    c.header("cache-control", "no-store");
    return c.json({
      ok: true,
      component: {
        id: existing.id,
        slug: existing.slug,
        display_name: resolvedNameEn,
        name_en: resolvedNameEn,
        name_vi: sanitizePublicText(existing.name_vi),
        name_ja: sanitizePublicText(existing.name_ja),
        status: nextStatus,
        display_order: existing.display_order,
        updated_at: nowIso,
      },
    });
  });

  // Admin incident creation — ALWAYS verifies platform admin BEFORE checking feature flag.
  app.post("/admin/w8/status/incidents", async (c) => {
    const adminAuth = await requireW8PlatformAdmin(c);
    if (!adminAuth.ok) return adminAuth.response;
    if (!isUltraFlagEnabled(c.env, "W8_PUBLIC_STATUS_ENABLED")) {
      return w8Err(c, 404, "FEATURE_DISABLED", "Feature is disabled.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return w8Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const title = sanitizeHeaderInput(body.title, "", 200);
    if (title.length < 3) {
      return w8Err(c, 400, "INVALID_INPUT", "Valid title (3-200 chars) is required.");
    }

    const severityRaw =
      typeof body.severity === "string" ? body.severity.trim().toLowerCase() : "minor";
    if (!SEVERITY_SET.has(severityRaw)) {
      return w8Err(c, 400, "INVALID_INPUT", "Invalid incident severity.");
    }
    const severity = severityRaw as IncidentSeverity;

    const statusRaw =
      typeof body.status === "string" ? body.status.trim().toLowerCase() : "investigating";
    if (!INCIDENT_STATE_SET.has(statusRaw)) {
      return w8Err(c, 400, "INVALID_INPUT", "Invalid incident status.");
    }
    const status = statusRaw as IncidentState;

    const affectedComponents: string[] = [];
    if (body.affected_components !== undefined) {
      if (!Array.isArray(body.affected_components) || body.affected_components.length > 20) {
        return w8Err(c, 400, "INVALID_INPUT", "affected_components must be an array of slugs.");
      }
      for (const item of body.affected_components) {
        if (typeof item !== "string" || !COMPONENT_SLUG_RE.test(item.trim())) {
          return w8Err(c, 400, "INVALID_INPUT", "Invalid component slug in affected_components.");
        }
        affectedComponents.push(item.trim());
      }
    }

    const message =
      typeof body.message === "string" && body.message.trim().length > 0
        ? body.message.trim().slice(0, 2000)
        : title;

    const nowIso = new Date().toISOString();
    const incidentId = `inc_${randomHex(16)}`;
    const updateId = `inu_${randomHex(16)}`;
    const resolvedAt = status === "resolved" ? nowIso : null;

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO w8_status_incidents (
           id, title, severity, status, affected_components_json, started_at, resolved_at, created_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        incidentId,
        title,
        severity,
        status,
        JSON.stringify(affectedComponents),
        nowIso,
        resolvedAt,
        adminAuth.email,
        nowIso,
      ),
      c.env.DB.prepare(
        `INSERT INTO w8_status_incident_updates (id, incident_id, status, message, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind(updateId, incidentId, status, message, nowIso),
    ]);

    c.header("cache-control", "no-store");
    return c.json(
      {
        incident: sanitizeIncidentResponse(
          {
            id: incidentId,
            title,
            severity,
            status,
            affected_components_json: JSON.stringify(affectedComponents),
            started_at: nowIso,
            resolved_at: resolvedAt,
            updated_at: nowIso,
          },
          [
            {
              id: updateId,
              incident_id: incidentId,
              status,
              message,
              created_at: nowIso,
            },
          ],
          false,
        ),
      },
      201,
    );
  });

  // Admin incident update/resolve — ALWAYS verifies platform admin BEFORE checking feature flag.
  app.patch("/admin/w8/status/incidents/:incidentId", async (c) => {
    const adminAuth = await requireW8PlatformAdmin(c);
    if (!adminAuth.ok) return adminAuth.response;
    if (!isUltraFlagEnabled(c.env, "W8_PUBLIC_STATUS_ENABLED")) {
      return w8Err(c, 404, "FEATURE_DISABLED", "Feature is disabled.");
    }

    const incidentId = c.req.param("incidentId");
    if (!INCIDENT_ID_RE.test(incidentId)) {
      return w8Err(c, 404, "NOT_FOUND", "Incident was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT id, title, severity, status, affected_components_json, started_at, resolved_at, updated_at
       FROM w8_status_incidents
       WHERE id = ?
       LIMIT 1`,
    )
      .bind(incidentId)
      .first<StatusIncidentRow>();
    if (!existing) {
      return w8Err(c, 404, "NOT_FOUND", "Incident was not found.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return w8Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    let nextTitle = existing.title;
    if (body.title !== undefined) {
      const candidate = sanitizeHeaderInput(body.title, "", 200);
      if (candidate.length < 3) {
        return w8Err(c, 400, "INVALID_INPUT", "Valid title (3-200 chars) is required.");
      }
      nextTitle = candidate;
    }

    let nextSeverity = existing.severity;
    if (body.severity !== undefined) {
      const sev = typeof body.severity === "string" ? body.severity.trim().toLowerCase() : "";
      if (!SEVERITY_SET.has(sev)) {
        return w8Err(c, 400, "INVALID_INPUT", "Invalid incident severity.");
      }
      nextSeverity = sev as IncidentSeverity;
    }

    let nextStatus = existing.status;
    if (body.status !== undefined) {
      const st = typeof body.status === "string" ? body.status.trim().toLowerCase() : "";
      if (!INCIDENT_STATE_SET.has(st)) {
        return w8Err(c, 400, "INVALID_INPUT", "Invalid incident status.");
      }
      nextStatus = st as IncidentState;
    }

    let nextComponentsJson = existing.affected_components_json;
    if (body.affected_components !== undefined) {
      if (!Array.isArray(body.affected_components) || body.affected_components.length > 20) {
        return w8Err(c, 400, "INVALID_INPUT", "affected_components must be an array of slugs.");
      }
      const nextList: string[] = [];
      for (const item of body.affected_components) {
        if (typeof item !== "string" || !COMPONENT_SLUG_RE.test(item.trim())) {
          return w8Err(c, 400, "INVALID_INPUT", "Invalid component slug in affected_components.");
        }
        nextList.push(item.trim());
      }
      nextComponentsJson = JSON.stringify(nextList);
    }

    const messageInput = typeof body.message === "string" ? body.message.trim().slice(0, 2000) : "";
    const statusChanged = nextStatus !== existing.status;
    const nowIso = new Date().toISOString();
    const nextResolvedAt = nextStatus === "resolved" ? (existing.resolved_at ?? nowIso) : null;

    const statements: D1PreparedStatement[] = [
      c.env.DB.prepare(
        `UPDATE w8_status_incidents
         SET title = ?, severity = ?, status = ?, affected_components_json = ?, resolved_at = ?, updated_at = ?
         WHERE id = ?`,
      ).bind(
        nextTitle,
        nextSeverity,
        nextStatus,
        nextComponentsJson,
        nextResolvedAt,
        nowIso,
        incidentId,
      ),
    ];

    if (messageInput.length > 0 || statusChanged) {
      const updateMessage = messageInput || `Status updated to ${nextStatus}.`;
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO w8_status_incident_updates (id, incident_id, status, message, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(`inu_${randomHex(16)}`, incidentId, nextStatus, updateMessage, nowIso),
      );
    }

    await c.env.DB.batch(statements);

    const updatesRes = await c.env.DB.prepare(
      `SELECT id, incident_id, status, message, created_at
       FROM w8_status_incident_updates
       WHERE incident_id = ?
       ORDER BY created_at ASC, id ASC`,
    )
      .bind(incidentId)
      .all<StatusIncidentUpdateRow>();

    c.header("cache-control", "no-store");
    return c.json({
      incident: sanitizeIncidentResponse(
        {
          id: incidentId,
          title: nextTitle,
          severity: nextSeverity,
          status: nextStatus,
          affected_components_json: nextComponentsJson,
          started_at: existing.started_at,
          resolved_at: nextResolvedAt,
          updated_at: nowIso,
        },
        updatesRes.results ?? [],
        false,
      ),
    });
  });

  app.get("/v1/changelog/public", async (c) => {
    const clientIp = extractClientIp(c);
    const rl = await consumeRateLimit(c.env.DB, {
      scopeType: "ip",
      scopeId: await sha256Hex(`w8_changelog:${clientIp}`),
      defaultRpm: 120,
    });
    if (!rl.allowed) {
      c.header("retry-after", String(rl.retryAfterSeconds));
      return w8Err(c, 429, "RATE_LIMITED", "Too many changelog requests. Try again later.");
    }

    const rawCategory = c.req.query("category");
    let category: ChangelogCategory | null = null;
    if (rawCategory !== undefined && rawCategory !== "") {
      const normalized = rawCategory.trim().toLowerCase();
      if (!CHANGELOG_CATEGORY_SET.has(normalized)) {
        return w8Err(c, 400, "INVALID_INPUT", "Invalid changelog category filter.");
      }
      category = normalized as ChangelogCategory;
    }

    const rawLimit = c.req.query("limit");
    let limit = 50;
    if (rawLimit !== undefined && rawLimit !== "") {
      if (!/^\d{1,3}$/.test(rawLimit.trim())) {
        return w8Err(c, 400, "INVALID_INPUT", "limit must be a positive integer (1-100).");
      }
      const parsed = Number.parseInt(rawLimit.trim(), 10);
      if (parsed < 1 || parsed > 100) {
        return w8Err(c, 400, "INVALID_INPUT", "limit must be between 1 and 100.");
      }
      limit = parsed;
    }

    const hasSeeded = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM w8_changelog_entries LIMIT 1`,
    ).first<{ ok: number }>();

    let entries: ChangelogRow[];
    if (hasSeeded?.ok === 1) {
      const res = category
        ? await c.env.DB.prepare(
            `SELECT id, slug, version_tag, category, title_en, title_vi, title_ja,
                    summary_en, summary_vi, summary_ja, pr_number, published_at
             FROM w8_changelog_entries
             WHERE category = ?
             ORDER BY published_at DESC, id ASC
             LIMIT ?`,
          )
            .bind(category, limit)
            .all<ChangelogRow>()
        : await c.env.DB.prepare(
            `SELECT id, slug, version_tag, category, title_en, title_vi, title_ja,
                    summary_en, summary_vi, summary_ja, pr_number, published_at
             FROM w8_changelog_entries
             ORDER BY published_at DESC, id ASC
             LIMIT ?`,
          )
            .bind(limit)
            .all<ChangelogRow>();
      entries = res.results ?? [];
    } else {
      const filtered = category
        ? BASELINE_CHANGELOG_ENTRIES.filter((entry) => entry.category === category)
        : BASELINE_CHANGELOG_ENTRIES;
      entries = filtered.slice(0, limit);
    }

    c.header("cache-control", "no-store");
    return c.json({
      source: hasSeeded?.ok === 1 ? "d1" : "baseline",
      entries: entries.map(sanitizeChangelogEntry),
    });
  });

  app.post("/orgs/:orgId/emails/v2/preview", async (c) => {
    const auth = await requireHumanOrgAdmin(c);
    if (!auth.ok) return auth.response;

    const body = await readJsonObj(c);
    if (!body) {
      return w8Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const templateCode = typeof body.template_code === "string" ? body.template_code.trim() : "";
    if (!TEMPLATE_SET.has(templateCode)) {
      return w8Err(c, 400, "INVALID_INPUT", "Unsupported template_code.");
    }

    const locale =
      typeof body.locale === "string" && body.locale.trim().length > 0
        ? body.locale.trim().toLowerCase()
        : "en";
    if (!LOCALE_SET.has(locale)) {
      return w8Err(c, 400, "INVALID_INPUT", "Unsupported locale (expected en, vi, or ja).");
    }

    const rawVars = body.variables;
    if (
      rawVars !== undefined &&
      (!rawVars || typeof rawVars !== "object" || Array.isArray(rawVars))
    ) {
      return w8Err(c, 400, "INVALID_INPUT", "variables must be a plain object.");
    }

    const variables: Record<string, unknown> = {
      ...defaultTemplateVarsForEnv(
        c.env,
        templateCode as SystemEmailTemplateCode,
        (rawVars as Record<string, unknown> | undefined) ?? {},
      ),
      org_name: auth.orgName,
    };

    const rendered = renderSystemEmailTemplate(
      templateCode as SystemEmailTemplateCode,
      locale as SystemEmailLocale,
      variables,
      { deployed: isDeployedEnv(c.env.ENV) },
    );

    c.header("cache-control", "no-store");
    return c.json({
      org_id: auth.orgId,
      template_code: templateCode,
      locale,
      rendered,
    });
  });

  app.post("/orgs/:orgId/emails/v2/send", async (c) => {
    const auth = await requireHumanOrgAdmin(c);
    if (!auth.ok) return auth.response;

    if (await bumped(c.env.DB, `w8_email:org:${auth.orgId}`, ORG_EMAIL_HOURLY_LIMIT, 60)) {
      c.header("retry-after", "3600");
      return w8Err(
        c,
        429,
        "RATE_LIMITED",
        `Organization email rate limit exceeded (${ORG_EMAIL_HOURLY_LIMIT}/hour).`,
      );
    }

    const body = await readJsonObj(c);
    if (!body) {
      return w8Err(c, 400, "INVALID_INPUT", "Expected JSON object.");
    }

    const rawToEmail = typeof body.to_email === "string" ? body.to_email.trim() : "";
    if (
      !rawToEmail ||
      rawToEmail.length > 254 ||
      /[\r\n]/.test(rawToEmail) ||
      rawToEmail.includes("\0") ||
      !EMAIL_RE.test(rawToEmail)
    ) {
      return w8Err(c, 400, "INVALID_INPUT", "Valid to_email address is required.");
    }

    const templateCode = typeof body.template_code === "string" ? body.template_code.trim() : "";
    if (!TEMPLATE_SET.has(templateCode)) {
      return w8Err(c, 400, "INVALID_INPUT", "Unsupported template_code.");
    }
    const typedTemplate = templateCode as SystemEmailTemplateCode;
    if (INVOICE_BLOCKED_TEMPLATES.has(typedTemplate)) {
      return w8Err(
        c,
        403,
        "FORBIDDEN",
        "Invoice emails are sent automatically by the billing system.",
      );
    }
    if (!ADMIN_SENDABLE_TEMPLATES.has(typedTemplate)) {
      return w8Err(
        c,
        403,
        "FORBIDDEN",
        "System lifecycle emails are sent automatically by Kumiro.",
      );
    }

    const localeRaw =
      typeof body.locale === "string" && body.locale.trim().length > 0
        ? body.locale.trim().toLowerCase()
        : "en";
    if (!LOCALE_SET.has(localeRaw)) {
      return w8Err(c, 400, "INVALID_INPUT", "Unsupported locale (expected en, vi, or ja).");
    }
    const typedLocale = localeRaw as SystemEmailLocale;

    const rawVars = body.variables;
    if (
      rawVars !== undefined &&
      (!rawVars || typeof rawVars !== "object" || Array.isArray(rawVars))
    ) {
      return w8Err(c, 400, "INVALID_INPUT", "variables must be a plain object.");
    }

    const explicitIdem =
      typeof body.idempotency_key === "string" && body.idempotency_key.trim().length > 0
        ? body.idempotency_key.trim()
        : c.req.header("x-idempotency-key")?.trim() ||
          c.req.header("idempotency-key")?.trim() ||
          "";

    if (explicitIdem && !IDEMPOTENCY_KEY_RE.test(explicitIdem)) {
      return w8Err(c, 400, "INVALID_INPUT", "Invalid idempotency_key format.");
    }
    const idempotencyKey = explicitIdem || `idem_${randomHex(16)}`;

    const validated = await validateEnabledEmailTransport(c.env, { fetcher });
    if (!validated.ok) {
      return w8Err(c, validated.status, validated.code, validated.message);
    }
    if (!validated.enabled) {
      return w8Err(c, 404, "FEATURE_DISABLED", "Feature is disabled.");
    }
    const transport = validated.transport;
    const providerName = providerNameForProvider(transport.provider);
    const fromDomain = transport.fromDomain;

    const recipientHash = await sha256Hex(rawToEmail.toLowerCase());
    const rendered = renderSystemEmailTemplate(
      typedTemplate,
      typedLocale,
      {
        ...defaultTemplateVarsForEnv(
          c.env,
          typedTemplate,
          (rawVars as Record<string, unknown> | undefined) ?? {},
        ),
        org_name: auth.orgName,
      },
      { deployed: isDeployedEnv(c.env.ENV) },
    );

    const dispatchViaTransport = async (
      targetEmailId: string,
    ): Promise<{
      storedDeliveryMode: OutboxDeliveryMode;
      errorCode: string | null;
      status: number;
    }> => {
      const outcome = await transport.send({
        to: rawToEmail,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        idempotencyKey,
      });
      const nextMode: OutboxDeliveryMode = outcome.ok
        ? sentDeliveryModeForProvider(outcome.provider)
        : "failed";
      const nextErr = outcome.ok ? null : outcome.code;

      await c.env.DB.prepare(
        `UPDATE w8_system_email_outbox
         SET delivery_mode = ?, provider_name = ?, from_domain = ?, subject = ?, body_text = ?, body_html = ?, error_code = ?, claimed_at = NULL
         WHERE id = ? AND org_id = ?`,
      )
        .bind(
          nextMode,
          providerName,
          fromDomain,
          rendered.subject,
          rendered.text,
          rendered.html,
          nextErr,
          targetEmailId,
          auth.orgId,
        )
        .run();

      return {
        storedDeliveryMode: nextMode,
        errorCode: nextErr,
        status: outcome.ok ? 200 : outcome.status,
      };
    };

    const respondExistingOutbox = async (existingRow: OutboxRow): Promise<Response> => {
      if (
        existingRow.org_id !== auth.orgId ||
        existingRow.recipient_hash !== recipientHash ||
        existingRow.template_code !== typedTemplate ||
        existingRow.locale !== typedLocale
      ) {
        return w8Err(
          c,
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency key belongs to another request or payload.",
        );
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const staleBeforeIso = new Date(nowMs - EMAIL_CLAIM_LEASE_MS).toISOString();

      if (
        SENT_DELIVERY_MODES.has(existingRow.delivery_mode) ||
        (existingRow.delivery_mode === "pending" &&
          isLeaseActive(existingRow.claimed_at, staleBeforeIso))
      ) {
        c.header("cache-control", "no-store");
        return c.json({
          deduplicated: true,
          email: sanitizeOutboxRow(existingRow),
        });
      }

      const reclaimRes =
        existingRow.delivery_mode === "failed"
          ? await c.env.DB.prepare(
              `UPDATE w8_system_email_outbox
               SET delivery_mode = 'pending', claimed_at = ?, provider_name = ?, error_code = NULL
               WHERE id = ? AND org_id = ? AND delivery_mode = 'failed'`,
            )
              .bind(nowIso, providerName, existingRow.id, auth.orgId)
              .run()
          : await c.env.DB.prepare(
              `UPDATE w8_system_email_outbox
               SET claimed_at = ?, provider_name = ?, error_code = NULL
               WHERE id = ? AND org_id = ? AND delivery_mode = 'pending'
                 AND (claimed_at IS NULL OR claimed_at < ?)`,
            )
              .bind(nowIso, providerName, existingRow.id, auth.orgId, staleBeforeIso)
              .run();

      if ((reclaimRes.meta.changes ?? 0) === 0) {
        const current = await c.env.DB.prepare(
          `SELECT ${OUTBOX_SELECT_COLS}
           FROM w8_system_email_outbox
           WHERE id = ? AND org_id = ?
           LIMIT 1`,
        )
          .bind(existingRow.id, auth.orgId)
          .first<OutboxRow>();
        if (current && current.delivery_mode !== "failed") {
          c.header("cache-control", "no-store");
          return c.json({
            deduplicated: true,
            email: sanitizeOutboxRow(current),
          });
        }
        return w8Err(
          c,
          409,
          "IDEMPOTENCY_CONFLICT",
          "Email delivery retry is already in progress.",
        );
      }

      const dispatched = await dispatchViaTransport(existingRow.id);

      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: auth.orgId,
        actorType: "human",
        actorId: auth.userId,
        category: auditCategoryForTemplate(typedTemplate),
        action: "w8.system_email.send",
        targetType: "w8_system_email_outbox",
        targetId: existingRow.id,
        metadata: {
          template_code: typedTemplate,
          locale: typedLocale,
          recipient_hash: recipientHash,
          delivery_mode: dispatched.storedDeliveryMode,
          provider_name: providerName,
          retried: true,
        },
      });

      if (dispatched.storedDeliveryMode === "failed") {
        return w8Err(
          c,
          dispatched.status === 400 ? 400 : 502,
          "EMAIL_DELIVERY_FAILED",
          `Email delivery failed (${dispatched.errorCode ?? "UNKNOWN"}).`,
        );
      }

      c.header("cache-control", "no-store");
      return c.json({
        deduplicated: false,
        email: sanitizeOutboxRow({
          ...existingRow,
          delivery_mode: dispatched.storedDeliveryMode,
          provider_name: providerName,
          from_domain: fromDomain,
          subject: rendered.subject,
          body_text: rendered.text,
          body_html: rendered.html,
          error_code: dispatched.errorCode,
          claimed_at: null,
        }),
      });
    };

    const existing = await findOrgOutboxByIdempotency(c.env.DB, auth.orgId, idempotencyKey);
    if (existing) {
      return respondExistingOutbox(existing);
    }

    const emailId = `eml_${randomHex(16)}`;
    const nowIso = new Date().toISOString();

    // Atomically claim the org-scoped (org_id, idempotency_key) slot with 'pending' + claimed_at lease
    // before any outbound provider call to prevent duplicate dispatch races.
    const [claimRes] = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO w8_system_email_outbox (
           id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
           from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at, claimed_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(org_id, idempotency_key) DO NOTHING`,
      ).bind(
        emailId,
        auth.orgId,
        typedTemplate,
        typedLocale,
        recipientHash,
        providerName,
        fromDomain,
        rendered.subject,
        rendered.text,
        rendered.html,
        idempotencyKey,
        nowIso,
        nowIso,
      ),
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO w8_email_idempotency (org_id, idempotency_key, outbox_id, created_at)
         SELECT org_id, idempotency_key, id, created_at
         FROM w8_system_email_outbox
         WHERE org_id = ? AND idempotency_key = ?`,
      ).bind(auth.orgId, idempotencyKey),
    ]);

    if ((claimRes?.meta?.changes ?? 0) === 0) {
      const raced = await findOrgOutboxByIdempotency(c.env.DB, auth.orgId, idempotencyKey);
      if (raced) {
        return respondExistingOutbox(raced);
      }
      return w8Err(c, 503, "EMAIL_OUTBOX_ERROR", "Failed to record system email.");
    }

    const dispatched = await dispatchViaTransport(emailId);

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: auth.orgId,
      actorType: "human",
      actorId: auth.userId,
      category: auditCategoryForTemplate(typedTemplate),
      action: "w8.system_email.send",
      targetType: "w8_system_email_outbox",
      targetId: emailId,
      metadata: {
        template_code: typedTemplate,
        locale: typedLocale,
        recipient_hash: recipientHash,
        delivery_mode: dispatched.storedDeliveryMode,
        provider_name: providerName,
      },
    });

    if (dispatched.storedDeliveryMode === "failed") {
      return w8Err(
        c,
        dispatched.status === 400 ? 400 : 502,
        "EMAIL_DELIVERY_FAILED",
        `Email delivery failed (${dispatched.errorCode ?? "UNKNOWN"}).`,
      );
    }

    c.header("cache-control", "no-store");
    return c.json(
      {
        deduplicated: false,
        email: sanitizeOutboxRow({
          id: emailId,
          org_id: auth.orgId,
          template_code: typedTemplate,
          locale: typedLocale,
          recipient_hash: recipientHash,
          delivery_mode: dispatched.storedDeliveryMode,
          provider_name: providerName,
          from_domain: fromDomain,
          subject: rendered.subject,
          body_text: rendered.text,
          body_html: rendered.html,
          idempotency_key: idempotencyKey,
          error_code: dispatched.errorCode,
          created_at: nowIso,
          claimed_at: null,
        }),
      },
      201,
    );
  });

  app.get("/orgs/:orgId/emails/v2/outbox", async (c) => {
    const auth = await requireHumanOrgAdmin(c);
    if (!auth.ok) return auth.response;

    const rawTemplate = c.req.query("template_code");
    let templateFilter: SystemEmailTemplateCode | null = null;
    if (rawTemplate !== undefined && rawTemplate !== "") {
      if (!TEMPLATE_SET.has(rawTemplate.trim())) {
        return w8Err(c, 400, "INVALID_INPUT", "Invalid template_code filter.");
      }
      templateFilter = rawTemplate.trim() as SystemEmailTemplateCode;
    }

    const rawLimit = c.req.query("limit");
    let limit = 50;
    if (rawLimit !== undefined && rawLimit !== "") {
      if (!/^\d{1,3}$/.test(rawLimit.trim())) {
        return w8Err(c, 400, "INVALID_INPUT", "limit must be a positive integer (1-100).");
      }
      const parsed = Number.parseInt(rawLimit.trim(), 10);
      if (parsed < 1 || parsed > 100) {
        return w8Err(c, 400, "INVALID_INPUT", "limit must be between 1 and 100.");
      }
      limit = parsed;
    }

    const rowsRes = templateFilter
      ? await c.env.DB.prepare(
          `SELECT ${OUTBOX_SELECT_COLS}
           FROM w8_system_email_outbox
           WHERE org_id = ? AND template_code = ?
           ORDER BY created_at DESC, id ASC
           LIMIT ?`,
        )
          .bind(auth.orgId, templateFilter, limit)
          .all<OutboxRow>()
      : await c.env.DB.prepare(
          `SELECT ${OUTBOX_SELECT_COLS}
           FROM w8_system_email_outbox
           WHERE org_id = ?
           ORDER BY created_at DESC, id ASC
           LIMIT ?`,
        )
          .bind(auth.orgId, limit)
          .all<OutboxRow>();

    c.header("cache-control", "no-store");
    return c.json({
      org_id: auth.orgId,
      outbox: (rowsRes.results ?? []).map(sanitizeOutboxRow),
    });
  });

  registerV9DpopMerkleAdmin2Routes(app);
}
