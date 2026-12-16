import { isId, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import changelogEntriesJson from "../../../docs/changelog/entries.json";
import { themes, tokens } from "../../../packages/brand/src/tokens";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { verifyPlatformAdmin } from "./platform-admin";
import { readJsonObj } from "./push-queue";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { registerV9DpopMerkleAdmin2Routes } from "./v9-dpop-merkle-admin2";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { consumeRateLimit } from "./w1-rate-limit";
import { resolveW7HumanRole } from "./w7-team-enterprise-growth";
import { fetchWithTimeout, resolveAndAssertSafeWebhookUrl } from "./webhooks-route";

type W8Bindings = Env & {
  SYSTEM_EMAIL_DELIVERY_MODE?: string;
  SYSTEM_EMAIL_WEBHOOK_URL?: string;
  SYSTEM_EMAIL_WEBHOOK_TOKEN?: string;
  SYSTEM_EMAIL_FROM_DOMAIN?: string;
};

type EnvVars = { Bindings: W8Bindings; Variables: { requestId: string } };
export type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const SYSTEM_EMAIL_TEMPLATES = [
  "welcome",
  "trial_expiring",
  "invoice",
  "member_invite",
  "budget_alert",
] as const;
export type SystemEmailTemplateCode = (typeof SYSTEM_EMAIL_TEMPLATES)[number];

export const SYSTEM_EMAIL_LOCALES = ["en", "vi", "ja"] as const;
export type SystemEmailLocale = (typeof SYSTEM_EMAIL_LOCALES)[number];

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

export interface RenderedSystemEmail {
  subject: string;
  text: string;
  html: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const COMPONENT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const INCIDENT_ID_RE = /^[A-Za-z0-9_-]{3,80}$/;
const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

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

interface OutboxRow {
  id: string;
  org_id: string;
  template_code: SystemEmailTemplateCode;
  locale: SystemEmailLocale;
  recipient_hash: string;
  delivery_mode: "dry_run" | "webhook_dispatched" | "disabled_off" | "failed";
  provider_name: string;
  from_domain: string;
  subject: string;
  body_text: string;
  body_html: string;
  idempotency_key: string;
  error_code: string | null;
  created_at: string;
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

function sanitizeHeaderInput(value: unknown, fallback = "", maxLen = 240): string {
  const raw = typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
  let cleaned = "";
  for (const ch of raw.replace(/[\r\n]+/g, " ")) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code !== 127) {
      cleaned += ch;
    }
  }
  cleaned = cleaned.trim();
  const resolved = cleaned.length > 0 ? cleaned : fallback;
  return resolved.slice(0, maxLen);
}

function sanitizeSafeActionUrl(value: unknown, fallback = "https://kumiro.dev"): string {
  const cleaned = sanitizeHeaderInput(value, fallback, 1024);
  try {
    const parsed = new URL(cleaned);
    if (parsed.username || parsed.password) {
      return fallback;
    }
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === "http:" && (host === "127.0.0.1" || host === "localhost")) {
      return parsed.toString();
    }
    if (
      parsed.protocol === "https:" &&
      (host === "kumiro.dev" ||
        host.endsWith(".kumiro.dev") ||
        host === "kumiro.example" ||
        host.endsWith(".kumiro.example") ||
        host.endsWith(".tungjp.store"))
    ) {
      return parsed.toString();
    }
  } catch {
    // Fallback to safe Kumiro origin on invalid URL.
  }
  return fallback;
}

/** Escapes HTML special characters (&, <, >, ", ') for safe transactional email rendering. */
export function escapeHtml(value: unknown): string {
  const str = typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderEmailLink(href: string, label: string): string {
  return `<a href="${escapeHtml(href)}" style="display:inline-block;padding:11px 20px;border-radius:${tokens.radius};background:${themes.light.accent};color:${themes.light.accentFg};font-size:14px;font-weight:600;text-decoration:none;">${escapeHtml(label)}</a>`;
}

function wrapHtmlEmail(
  locale: SystemEmailLocale,
  title: string,
  bodyHtml: string,
  footer: string,
): string {
  return [
    "<!doctype html>",
    `<html lang="${escapeHtml(locale)}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="color-scheme" content="light">',
    '<meta name="supported-color-schemes" content="light">',
    `<title>${escapeHtml(title)}</title>`,
    "</head>",
    `<body style='margin:0;background:${themes.light.bg};color:${themes.light.text};font-family:${tokens.body};padding:28px 16px;'>`,
    `<div style="max-width:600px;margin:0 auto;background:${themes.light.surface};border:1px solid ${themes.light.border};border-top:4px solid ${themes.light.accent};border-radius:${tokens.radiusLg};padding:28px;box-shadow:${tokens.shadowCard};">`,
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 20px;border-collapse:collapse;"><tr>`,
    `<td style="vertical-align:middle;">`,
    `<span style='display:inline-block;width:28px;height:28px;line-height:28px;text-align:center;border-radius:8px;background:${themes.light.accent};color:${themes.light.accentFg};font-family:${tokens.display};font-size:15px;font-weight:700;vertical-align:middle;margin-right:10px;'>K</span>`,
    `<span style='font-family:${tokens.display};font-size:18px;font-weight:700;letter-spacing:-0.03em;color:${themes.light.text};vertical-align:middle;'>Kumiro</span>`,
    `</td>`,
    `<td style="text-align:right;vertical-align:middle;">`,
    `<span style='display:inline-block;padding:4px 10px;border-radius:${tokens.radiusPill};border:1px solid ${themes.light.accentBorder};background:${themes.light.accentSoft};color:${themes.light.accent};font-family:${tokens.mono};font-size:11px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;'>Control Room</span>`,
    `</td>`,
    `</tr></table>`,
    `<h1 style='font-family:${tokens.display};font-size:22px;line-height:1.25;letter-spacing:-0.03em;margin:0 0 16px;color:${themes.light.text};'>${escapeHtml(title)}</h1>`,
    `<div style="font-size:14.5px;line-height:1.65;color:${themes.light.textSecondary};">${bodyHtml}</div>`,
    `<hr style="border:none;border-top:1px solid ${themes.light.border};margin:24px 0 16px;">`,
    `<p style='font-family:${tokens.mono};font-size:11.5px;line-height:1.5;color:${themes.light.textMuted};margin:0;'>${escapeHtml(footer)}</p>`,
    "</div>",
    "</body>",
    "</html>",
  ].join("");
}

/**
 * Renders one of the 5 W8 system email templates across en/vi/ja with strict
 * HTML escaping on all interpolated variables and CR/LF stripping on header inputs.
 */
export function renderSystemEmailTemplate(
  templateCode: SystemEmailTemplateCode,
  locale: SystemEmailLocale,
  vars: Record<string, unknown> = {},
): RenderedSystemEmail {
  if (!TEMPLATE_SET.has(templateCode)) {
    throw new Error(`UNSUPPORTED_TEMPLATE:${String(templateCode)}`);
  }
  if (!LOCALE_SET.has(locale)) {
    throw new Error(`UNSUPPORTED_LOCALE:${String(locale)}`);
  }

  const orgName = sanitizeHeaderInput(vars.org_name, "Kumiro Workspace", 120);
  const userName = sanitizeHeaderInput(vars.recipient_name ?? vars.user_name, "there", 120);
  const planName = sanitizeHeaderInput(vars.plan_name, "Pro ($8/mo or $80/yr)", 120);
  const daysLeft = sanitizeHeaderInput(vars.days_remaining, "3", 16);
  const invoiceId = sanitizeHeaderInput(vars.invoice_id, "inv_kumiro_001", 64);
  const amountDisplay = sanitizeHeaderInput(vars.amount_display, "$8.00", 40);
  const billingPeriod = sanitizeHeaderInput(vars.billing_period, "monthly", 64);
  const inviterName = sanitizeHeaderInput(vars.inviter_name, "Workspace Admin", 120);
  const roleName = sanitizeHeaderInput(vars.role, "member", 40);
  const roomName = sanitizeHeaderInput(vars.room_name, "General Room", 120);
  const currentSpend = sanitizeHeaderInput(vars.current_spend, "$18.00", 40);
  const budgetLimit = sanitizeHeaderInput(vars.budget_limit, "$20.00", 40);
  const thresholdPct = sanitizeHeaderInput(vars.threshold_pct, "90%", 16);
  const actionUrl = sanitizeSafeActionUrl(vars.action_url ?? vars.invite_url ?? vars.console_url);

  const pricingSummary = {
    en: "Plans: Free ($0), Pro ($8/mo or $80/yr), Team ($20/seat/mo or $200/seat/yr). Pro and Team include a 14-day free trial and 14-day money-back refund on first payment.",
    vi: "Bảng giá: Free ($0), Pro ($8/tháng hoặc $80/năm), Team ($20/ghế/tháng hoặc $200/ghế/năm). Gói Pro và Team có 14 ngày dùng thử miễn phí và hoàn tiền 14 ngày cho thanh toán đầu tiên.",
    ja: "料金プラン: Free（$0）、Pro（月額$8 または 年額$80）、Team（1席月額$20 または 年額$200）。Pro・Team には14日間の無料トライアルと初回決済後14日間の返金保証が付きます。",
  }[locale];

  const footer = {
    en: `Sent by Kumiro for ${orgName}. Need help? Visit https://kumiro.dev/docs`,
    vi: `Gửi từ Kumiro cho ${orgName}. Cần hỗ trợ? Xem https://kumiro.dev/docs`,
    ja: `${orgName} 向けに Kumiro から送信されました。ヘルプ: https://kumiro.dev/docs`,
  }[locale];

  switch (templateCode) {
    case "welcome": {
      const subject = sanitizeHeaderInput(
        {
          en: `Welcome to Kumiro, ${orgName}`,
          vi: `Chào mừng đến với Kumiro, ${orgName}`,
          ja: `Kumiro へようこそ — ${orgName}`,
        }[locale],
      );
      const text = {
        en: [
          `Hello ${userName},`,
          `Your workspace "${orgName}" is ready on Kumiro.`,
          pricingSummary,
          `Open your workspace: ${actionUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${userName},`,
          `Không gian làm việc "${orgName}" của bạn đã sẵn sàng trên Kumiro.`,
          pricingSummary,
          `Mở không gian làm việc: ${actionUrl}`,
        ].join("\n\n"),
        ja: [
          `${userName} 様`,
          `ワークスペース「${orgName}」の準備が完了しました。`,
          pricingSummary,
          `ワークスペースを開く: ${actionUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(userName)}</strong>,</p><p>Your workspace <strong>${escapeHtml(orgName)}</strong> is ready on Kumiro.</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(actionUrl, "Open workspace")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(userName)}</strong>,</p><p>Không gian làm việc <strong>${escapeHtml(orgName)}</strong> của bạn đã sẵn sàng trên Kumiro.</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(actionUrl, "Mở không gian làm việc")}</p>`,
        ja: `<p><strong>${escapeHtml(userName)}</strong> 様</p><p>ワークスペース <strong>${escapeHtml(orgName)}</strong> の準備が完了しました。</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(actionUrl, "ワークスペースを開く")}</p>`,
      }[locale];
      return { subject, text, html: wrapHtmlEmail(locale, subject, htmlBody, footer) };
    }

    case "trial_expiring": {
      const subject = sanitizeHeaderInput(
        {
          en: `[${orgName}] Your 14-day Kumiro trial ends in ${daysLeft} day(s)`,
          vi: `[${orgName}] Thời gian dùng thử 14 ngày Kumiro còn ${daysLeft} ngày`,
          ja: `[${orgName}] Kumiro 14日間トライアル終了まで残り ${daysLeft} 日`,
        }[locale],
      );
      const text = {
        en: [
          `Hello ${userName},`,
          `Your 14-day free trial for ${orgName} (${planName}) ends in ${daysLeft} day(s).`,
          pricingSummary,
          `Manage billing: ${actionUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${userName},`,
          `Thời gian dùng thử miễn phí 14 ngày của ${orgName} (${planName}) sẽ kết thúc sau ${daysLeft} ngày.`,
          pricingSummary,
          `Quản lý thanh toán: ${actionUrl}`,
        ].join("\n\n"),
        ja: [
          `${userName} 様`,
          `${orgName}（${planName}）の14日間無料トライアルはあと ${daysLeft} 日で終了します。`,
          pricingSummary,
          `請求設定を確認する: ${actionUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(userName)}</strong>,</p><p>Your 14-day free trial for <strong>${escapeHtml(orgName)}</strong> (${escapeHtml(planName)}) ends in <strong>${escapeHtml(daysLeft)}</strong> day(s).</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(actionUrl, "Manage billing")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(userName)}</strong>,</p><p>Thời gian dùng thử 14 ngày của <strong>${escapeHtml(orgName)}</strong> (${escapeHtml(planName)}) còn <strong>${escapeHtml(daysLeft)}</strong> ngày.</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(actionUrl, "Quản lý thanh toán")}</p>`,
        ja: `<p><strong>${escapeHtml(userName)}</strong> 様</p><p><strong>${escapeHtml(orgName)}</strong>（${escapeHtml(planName)}）の14日間無料トライアルは残り <strong>${escapeHtml(daysLeft)}</strong> 日で終了します。</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(actionUrl, "請求設定を確認する")}</p>`,
      }[locale];
      return { subject, text, html: wrapHtmlEmail(locale, subject, htmlBody, footer) };
    }

    case "invoice": {
      const subject = sanitizeHeaderInput(
        {
          en: `[${orgName}] Invoice ${invoiceId} (${amountDisplay})`,
          vi: `[${orgName}] Hóa đơn ${invoiceId} (${amountDisplay})`,
          ja: `[${orgName}] ご請求書 ${invoiceId}（${amountDisplay}）`,
        }[locale],
      );
      const text = {
        en: [
          `Hello ${userName},`,
          `Invoice ${invoiceId} for ${orgName} (${planName}, ${billingPeriod}) totaling ${amountDisplay} is available.`,
          pricingSummary,
          `View invoice: ${actionUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${userName},`,
          `Hóa đơn ${invoiceId} cho ${orgName} (${planName}, chu kỳ ${billingPeriod}) với số tiền ${amountDisplay} đã được phát hành.`,
          pricingSummary,
          `Xem hóa đơn: ${actionUrl}`,
        ].join("\n\n"),
        ja: [
          `${userName} 様`,
          `${orgName}（${planName} / ${billingPeriod}）の請求書 ${invoiceId}（金額: ${amountDisplay}）が発行されました。`,
          pricingSummary,
          `請求書を表示: ${actionUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(userName)}</strong>,</p><p>Invoice <code>${escapeHtml(invoiceId)}</code> for <strong>${escapeHtml(orgName)}</strong> (${escapeHtml(planName)}, ${escapeHtml(billingPeriod)}) totaling <strong>${escapeHtml(amountDisplay)}</strong> is available.</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(actionUrl, "View invoice")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(userName)}</strong>,</p><p>Hóa đơn <code>${escapeHtml(invoiceId)}</code> cho <strong>${escapeHtml(orgName)}</strong> (${escapeHtml(planName)}, ${escapeHtml(billingPeriod)}) với số tiền <strong>${escapeHtml(amountDisplay)}</strong> đã sẵn sàng.</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(actionUrl, "Xem hóa đơn")}</p>`,
        ja: `<p><strong>${escapeHtml(userName)}</strong> 様</p><p><strong>${escapeHtml(orgName)}</strong>（${escapeHtml(planName)}・${escapeHtml(billingPeriod)}）の請求書 <code>${escapeHtml(invoiceId)}</code>（合計 <strong>${escapeHtml(amountDisplay)}</strong>）をご案内いたします。</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(actionUrl, "請求書を表示")}</p>`,
      }[locale];
      return { subject, text, html: wrapHtmlEmail(locale, subject, htmlBody, footer) };
    }

    case "member_invite": {
      const subject = sanitizeHeaderInput(
        {
          en: `${inviterName} invited you to ${orgName} on Kumiro`,
          vi: `${inviterName} đã mời bạn tham gia ${orgName} trên Kumiro`,
          ja: `${inviterName} さんから ${orgName}（Kumiro）への招待`,
        }[locale],
      );
      const text = {
        en: [
          `Hello ${userName},`,
          `${inviterName} invited you to join ${orgName} with the "${roleName}" role.`,
          `Accept invitation: ${actionUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${userName},`,
          `${inviterName} đã mời bạn tham gia không gian ${orgName} với vai trò "${roleName}".`,
          `Chấp nhận lời mời: ${actionUrl}`,
        ].join("\n\n"),
        ja: [
          `${userName} 様`,
          `${inviterName} さんが、ワークスペース「${orgName}」（ロール: ${roleName}）へあなたを招待しました。`,
          `招待を承認する: ${actionUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(userName)}</strong>,</p><p><strong>${escapeHtml(inviterName)}</strong> invited you to join <strong>${escapeHtml(orgName)}</strong> with role <code>${escapeHtml(roleName)}</code>.</p><p>${renderEmailLink(actionUrl, "Accept invitation")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(userName)}</strong>,</p><p><strong>${escapeHtml(inviterName)}</strong> đã mời bạn tham gia <strong>${escapeHtml(orgName)}</strong> với vai trò <code>${escapeHtml(roleName)}</code>.</p><p>${renderEmailLink(actionUrl, "Chấp nhận lời mời")}</p>`,
        ja: `<p><strong>${escapeHtml(userName)}</strong> 様</p><p><strong>${escapeHtml(inviterName)}</strong> さんが <strong>${escapeHtml(orgName)}</strong>（ロール: <code>${escapeHtml(roleName)}</code>）へ招待しました。</p><p>${renderEmailLink(actionUrl, "招待を承認する")}</p>`,
      }[locale];
      return { subject, text, html: wrapHtmlEmail(locale, subject, htmlBody, footer) };
    }

    case "budget_alert": {
      const subject = sanitizeHeaderInput(
        {
          en: `[${orgName}] Budget alert: ${roomName} reached ${thresholdPct}`,
          vi: `[${orgName}] Cảnh báo ngân sách: ${roomName} đạt ngưỡng ${thresholdPct}`,
          ja: `[${orgName}] 予算アラート: ${roomName} が ${thresholdPct} に到達`,
        }[locale],
      );
      const text = {
        en: [
          `Hello ${userName},`,
          `Room "${roomName}" in ${orgName} reached ${thresholdPct} of its budget (${currentSpend} / ${budgetLimit}).`,
          `Review cost guardrails: ${actionUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${userName},`,
          `Phòng "${roomName}" thuộc ${orgName} đã đạt ${thresholdPct} hạn mức ngân sách (${currentSpend} / ${budgetLimit}).`,
          `Kiểm tra giới hạn chi phí: ${actionUrl}`,
        ].join("\n\n"),
        ja: [
          `${userName} 様`,
          `${orgName} のルーム「${roomName}」が予算上限の ${thresholdPct}（${currentSpend} / ${budgetLimit}）に達しました。`,
          `コスト上限を確認する: ${actionUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(userName)}</strong>,</p><p>Room <strong>${escapeHtml(roomName)}</strong> in <strong>${escapeHtml(orgName)}</strong> reached <strong>${escapeHtml(thresholdPct)}</strong> of its budget (${escapeHtml(currentSpend)} / ${escapeHtml(budgetLimit)}).</p><p>${renderEmailLink(actionUrl, "Review cost guardrails")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(userName)}</strong>,</p><p>Phòng <strong>${escapeHtml(roomName)}</strong> thuộc <strong>${escapeHtml(orgName)}</strong> đã đạt <strong>${escapeHtml(thresholdPct)}</strong> ngân sách (${escapeHtml(currentSpend)} / ${escapeHtml(budgetLimit)}).</p><p>${renderEmailLink(actionUrl, "Kiểm tra giới hạn chi phí")}</p>`,
        ja: `<p><strong>${escapeHtml(userName)}</strong> 様</p><p><strong>${escapeHtml(orgName)}</strong> のルーム <strong>${escapeHtml(roomName)}</strong> が予算の <strong>${escapeHtml(thresholdPct)}</strong>（${escapeHtml(currentSpend)} / ${escapeHtml(budgetLimit)}）に到達しました。</p><p>${renderEmailLink(actionUrl, "コスト上限を確認する")}</p>`,
      }[locale];
      return { subject, text, html: wrapHtmlEmail(locale, subject, htmlBody, footer) };
    }
  }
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
      ...((rawVars as Record<string, unknown> | undefined) ?? {}),
      org_name: auth.orgName,
    };

    const rendered = renderSystemEmailTemplate(
      templateCode as SystemEmailTemplateCode,
      locale as SystemEmailLocale,
      variables,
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

    const deliveryModeSetting = (
      c.env.SYSTEM_EMAIL_DELIVERY_MODE?.trim() || "dry_run"
    ).toLowerCase();
    if (deliveryModeSetting !== "dry_run" && deliveryModeSetting !== "webhook") {
      return w8Err(c, 503, "EMAIL_PROVIDER_UNCONFIGURED", "Email delivery mode is not configured.");
    }

    let safeWebhookUrl: URL | null = null;
    if (deliveryModeSetting === "webhook") {
      const rawWebhookUrl = c.env.SYSTEM_EMAIL_WEBHOOK_URL?.trim() || "";
      if (!rawWebhookUrl) {
        return w8Err(
          c,
          503,
          "EMAIL_PROVIDER_UNCONFIGURED",
          "SYSTEM_EMAIL_WEBHOOK_URL is required in webhook delivery mode.",
        );
      }
      const checked = await resolveAndAssertSafeWebhookUrl(rawWebhookUrl, fetcher);
      if (!checked.ok) {
        return w8Err(
          c,
          400,
          "UNSAFE_EMAIL_WEBHOOK_URL",
          `Email webhook URL rejected (${checked.reason}).`,
        );
      }
      safeWebhookUrl = checked.url;
    }

    const rawFromDomain = c.env.SYSTEM_EMAIL_FROM_DOMAIN?.trim().toLowerCase() || "";
    const fromDomain =
      rawFromDomain && DOMAIN_RE.test(rawFromDomain) ? rawFromDomain : "mail.kumiro.example";

    const recipientHash = await sha256Hex(rawToEmail.toLowerCase());
    const rendered = renderSystemEmailTemplate(typedTemplate, typedLocale, {
      ...((rawVars as Record<string, unknown> | undefined) ?? {}),
      org_name: auth.orgName,
    });

    const dispatchEmailWebhook = async (
      targetEmailId: string,
    ): Promise<{
      storedDeliveryMode: OutboxRow["delivery_mode"];
      errorCode: string | null;
    }> => {
      if (!safeWebhookUrl) {
        return { storedDeliveryMode: "failed", errorCode: "EMAIL_PROVIDER_UNCONFIGURED" };
      }
      const rawWebhookAuth = c.env.SYSTEM_EMAIL_WEBHOOK_TOKEN;
      const bearerValue = typeof rawWebhookAuth === "string" ? rawWebhookAuth.trim() : "";
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-idempotency-key": idempotencyKey,
      };
      if (bearerValue) {
        headers.authorization = `Bearer ${bearerValue}`;
      }
      let nextMode: OutboxRow["delivery_mode"];
      let nextErr: string | null = null;
      try {
        const res = await fetchWithTimeout(
          fetcher,
          safeWebhookUrl.toString(),
          {
            method: "POST",
            redirect: "manual",
            headers,
            body: JSON.stringify({
              id: targetEmailId,
              org_id: auth.orgId,
              template_code: typedTemplate,
              locale: typedLocale,
              to_email: rawToEmail,
              recipient_hash: recipientHash,
              from_domain: fromDomain,
              subject: rendered.subject,
              text: rendered.text,
              html: rendered.html,
              idempotency_key: idempotencyKey,
            }),
          },
          5_000,
        );
        if (res.ok) {
          nextMode = "webhook_dispatched";
        } else {
          nextMode = "failed";
          nextErr = `WEBHOOK_HTTP_${res.status}`;
        }
      } catch {
        nextMode = "failed";
        nextErr = "WEBHOOK_REQUEST_FAILED";
      }

      await c.env.DB.prepare(
        `UPDATE w8_system_email_outbox
         SET delivery_mode = ?, provider_name = 'webhook_bridge', from_domain = ?, subject = ?, body_text = ?, body_html = ?, error_code = ?
         WHERE id = ? AND org_id = ?`,
      )
        .bind(
          nextMode,
          fromDomain,
          rendered.subject,
          rendered.text,
          rendered.html,
          nextErr,
          targetEmailId,
          auth.orgId,
        )
        .run();

      return { storedDeliveryMode: nextMode, errorCode: nextErr };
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

      if (existingRow.delivery_mode !== "failed") {
        c.header("cache-control", "no-store");
        return c.json({
          deduplicated: true,
          email: sanitizeOutboxRow(existingRow),
        });
      }

      const nextClaimProvider = deliveryModeSetting === "webhook" ? "webhook_bridge" : "dry_run";
      const reclaimRes = await c.env.DB.prepare(
        `UPDATE w8_system_email_outbox
         SET delivery_mode = 'dry_run', provider_name = ?, error_code = NULL
         WHERE id = ? AND org_id = ? AND delivery_mode = 'failed'`,
      )
        .bind(nextClaimProvider, existingRow.id, auth.orgId)
        .run();

      if ((reclaimRes.meta.changes ?? 0) === 0) {
        const current = await c.env.DB.prepare(
          `SELECT id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
                  from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at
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

      let retryDeliveryMode: OutboxRow["delivery_mode"] = "dry_run";
      let retryProviderName = "dry_run";
      let retryErrorCode: string | null = null;

      if (deliveryModeSetting === "webhook" && safeWebhookUrl) {
        retryProviderName = "webhook_bridge";
        const dispatched = await dispatchEmailWebhook(existingRow.id);
        retryDeliveryMode = dispatched.storedDeliveryMode;
        retryErrorCode = dispatched.errorCode;
      }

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
          delivery_mode: retryDeliveryMode,
          retried: true,
        },
      });

      if (retryDeliveryMode === "failed") {
        return w8Err(
          c,
          502,
          "EMAIL_DELIVERY_FAILED",
          `Email delivery webhook failed (${retryErrorCode ?? "UNKNOWN"}).`,
        );
      }

      c.header("cache-control", "no-store");
      return c.json({
        deduplicated: false,
        email: sanitizeOutboxRow({
          ...existingRow,
          delivery_mode: retryDeliveryMode,
          provider_name: retryProviderName,
          from_domain: fromDomain,
          subject: rendered.subject,
          body_text: rendered.text,
          body_html: rendered.html,
          error_code: retryErrorCode,
        }),
      });
    };

    const existing = await c.env.DB.prepare(
      `SELECT id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
              from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at
       FROM w8_system_email_outbox
       WHERE idempotency_key = ?
       LIMIT 1`,
    )
      .bind(idempotencyKey)
      .first<OutboxRow>();

    if (existing) {
      return respondExistingOutbox(existing);
    }

    const emailId = `eml_${randomHex(16)}`;
    const nowIso = new Date().toISOString();
    let storedDeliveryMode: OutboxRow["delivery_mode"] = "dry_run";
    let providerName = "dry_run";
    let errorCode: string | null = null;

    // Atomically claim the idempotency slot before any outbound webhook call to prevent duplicate dispatch races.
    const claimRes = await c.env.DB.prepare(
      `INSERT INTO w8_system_email_outbox (
         id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
         from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at
       ) VALUES (?, ?, ?, ?, ?, 'dry_run', ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(idempotency_key) DO NOTHING`,
    )
      .bind(
        emailId,
        auth.orgId,
        typedTemplate,
        typedLocale,
        recipientHash,
        deliveryModeSetting === "webhook" ? "webhook_bridge" : "dry_run",
        fromDomain,
        rendered.subject,
        rendered.text,
        rendered.html,
        idempotencyKey,
        nowIso,
      )
      .run();

    if ((claimRes.meta.changes ?? 0) === 0) {
      const raced = await c.env.DB.prepare(
        `SELECT id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
                from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at
         FROM w8_system_email_outbox
         WHERE idempotency_key = ?
         LIMIT 1`,
      )
        .bind(idempotencyKey)
        .first<OutboxRow>();
      if (raced) {
        return respondExistingOutbox(raced);
      }
      return w8Err(c, 503, "EMAIL_OUTBOX_ERROR", "Failed to record system email.");
    }

    if (deliveryModeSetting === "webhook" && safeWebhookUrl) {
      providerName = "webhook_bridge";
      const dispatched = await dispatchEmailWebhook(emailId);
      storedDeliveryMode = dispatched.storedDeliveryMode;
      errorCode = dispatched.errorCode;
    }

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
        delivery_mode: storedDeliveryMode,
      },
    });

    if (storedDeliveryMode === "failed") {
      return w8Err(
        c,
        502,
        "EMAIL_DELIVERY_FAILED",
        `Email delivery webhook failed (${errorCode ?? "UNKNOWN"}).`,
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
          delivery_mode: storedDeliveryMode,
          provider_name: providerName,
          from_domain: fromDomain,
          subject: rendered.subject,
          body_text: rendered.text,
          body_html: rendered.html,
          idempotency_key: idempotencyKey,
          error_code: errorCode,
          created_at: nowIso,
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
          `SELECT id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
                  from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at
           FROM w8_system_email_outbox
           WHERE org_id = ? AND template_code = ?
           ORDER BY created_at DESC, id ASC
           LIMIT ?`,
        )
          .bind(auth.orgId, templateFilter, limit)
          .all<OutboxRow>()
      : await c.env.DB.prepare(
          `SELECT id, org_id, template_code, locale, recipient_hash, delivery_mode, provider_name,
                  from_domain, subject, body_text, body_html, idempotency_key, error_code, created_at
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
