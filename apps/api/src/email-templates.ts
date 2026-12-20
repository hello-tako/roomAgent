// Branded, accessible transactional email templates across en / vi / ja (M1 / T021).
// Every interpolated variable is escaped with `escapeHtml` and every action URL is
// validated via `sanitizeSafeActionUrl`.
import { themes, tokens } from "../../../packages/brand/src/tokens";

export const TRANSACTIONAL_EMAIL_TEMPLATES = [
  "welcome",
  "member_invite",
  "trial_expiring",
  "invoice_receipt",
  "payment_failed_dunning",
  "org_deletion_scheduled",
  "org_deleted",
] as const;
export type TransactionalEmailTemplateCode = (typeof TRANSACTIONAL_EMAIL_TEMPLATES)[number];

export const SYSTEM_EMAIL_TEMPLATES = [
  "welcome",
  "trial_expiring",
  "invoice",
  "invoice_receipt",
  "payment_failed_dunning",
  "member_invite",
  "budget_alert",
  "org_deletion_scheduled",
  "org_deleted",
] as const;
export type SystemEmailTemplateCode = (typeof SYSTEM_EMAIL_TEMPLATES)[number];

export const SYSTEM_EMAIL_LOCALES = ["en", "vi", "ja"] as const;
export type SystemEmailLocale = (typeof SYSTEM_EMAIL_LOCALES)[number];

export interface RenderedSystemEmail {
  subject: string;
  text: string;
  html: string;
}

export interface SanitizeActionUrlOptions {
  /** Permits `https://*.dodopayments.com` ONLY for hosted billing receipt links. */
  allowReceiptHost?: boolean;
  /** When true (deployed env), rejects `.kumiro.example` and loopback HTTP origins. */
  deployed?: boolean;
}

export interface RenderEmailOptions {
  deployed?: boolean;
}

const TEMPLATE_SET = new Set<string>(SYSTEM_EMAIL_TEMPLATES);
const LOCALE_SET = new Set<string>(SYSTEM_EMAIL_LOCALES);
const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

/** Formats numeric minor currency units (e.g. `8000, "USD"` -> `"$80.00"`, `1000, "JPY"` -> `"¥1,000"`). */
export function formatCurrencyMinorUnits(cents: number, currency = "USD"): string {
  if (!Number.isFinite(cents)) {
    return "";
  }
  const trimmed = typeof currency === "string" ? currency.trim().toUpperCase() : "";
  const code = /^[A-Z]{3}$/.test(trimmed) ? trimmed : "USD";
  const decimals = ZERO_DECIMAL_CURRENCIES.has(code) ? 0 : 2;
  const major = decimals === 0 ? cents : cents / 10 ** decimals;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    }).format(major);
  } catch {
    const sign = major < 0 ? "-" : "";
    return `${sign}${Math.abs(major).toFixed(decimals)} ${code}`;
  }
}

function parseMinorUnits(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

function firstNonEmptyValue(...values: unknown[]): unknown {
  for (const value of values) {
    if (typeof value === "string") {
      if (value.trim().length > 0) return value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

/** Strips CR/LF and control characters from values placed in email headers or summaries. */
export function sanitizeHeaderInput(value: unknown, fallback = "", maxLen = 240): string {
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

/**
 * Validates an outbound action URL for transactional emails.
 * Always allows `https://kumiro.dev` and `https://*.kumiro.dev`.
 * Allows `https://dodopayments.com` / `https://*.dodopayments.com` ONLY when `allowReceiptHost` is true.
 * On non-deployed calls (`deployed !== true`), also permits `*.kumiro.example` and loopback HTTP for tests/local dev.
 */
export function sanitizeSafeActionUrl(
  value: unknown,
  fallback = "https://kumiro.dev",
  options?: SanitizeActionUrlOptions,
): string {
  const cleaned = sanitizeHeaderInput(value, fallback, 1024);
  try {
    const parsed = new URL(cleaned);
    if (parsed.username || parsed.password) {
      return fallback;
    }
    const host = parsed.hostname.toLowerCase();
    const deployed = options?.deployed === true;
    if (
      !deployed &&
      parsed.protocol === "http:" &&
      (host === "127.0.0.1" || host === "localhost")
    ) {
      return parsed.toString();
    }
    if (parsed.protocol === "https:") {
      if (host === "kumiro.dev" || host.endsWith(".kumiro.dev")) {
        return parsed.toString();
      }
      if (
        options?.allowReceiptHost === true &&
        (host === "dodopayments.com" || host.endsWith(".dodopayments.com"))
      ) {
        return parsed.toString();
      }
      if (!deployed && (host === "kumiro.example" || host.endsWith(".kumiro.example"))) {
        return parsed.toString();
      }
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

function renderDetailTable(rows: ReadonlyArray<readonly [string, string]>): string {
  const cells = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:8px 12px;border-bottom:1px solid ${themes.light.border};color:${themes.light.textMuted};font-size:13px;width:40%;">${escapeHtml(label)}</td><td style="padding:8px 12px;border-bottom:1px solid ${themes.light.border};color:${themes.light.text};font-size:13px;font-weight:600;">${escapeHtml(value)}</td></tr>`,
    )
    .join("");
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;border:1px solid ${themes.light.border};border-radius:${tokens.radius};border-collapse:collapse;background:${themes.light.bg};">${cells}</table>`;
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
    `<div role="main" style="max-width:600px;margin:0 auto;background:${themes.light.surface};border:1px solid ${themes.light.border};border-top:4px solid ${themes.light.accent};border-radius:${tokens.radiusLg};padding:28px;box-shadow:${tokens.shadowCard};">`,
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 20px;border-collapse:collapse;"><tr>`,
    `<td style="vertical-align:middle;">`,
    `<span aria-hidden="true" style='display:inline-block;width:28px;height:28px;line-height:28px;text-align:center;border-radius:8px;background:${themes.light.accent};color:${themes.light.accentFg};font-family:${tokens.display};font-size:15px;font-weight:700;vertical-align:middle;margin-right:10px;'>K</span>`,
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
 * Renders any supported Kumiro transactional/system email template across en/vi/ja
 * with strict HTML escaping, CR/LF stripping on header inputs, and action URL allowlisting.
 */
export function renderSystemEmailTemplate(
  templateCode: SystemEmailTemplateCode,
  locale: SystemEmailLocale,
  vars: Record<string, unknown> = {},
  options?: RenderEmailOptions,
): RenderedSystemEmail {
  if (!TEMPLATE_SET.has(templateCode)) {
    throw new Error(`UNSUPPORTED_TEMPLATE:${String(templateCode)}`);
  }
  if (!LOCALE_SET.has(locale)) {
    throw new Error(`UNSUPPORTED_LOCALE:${String(locale)}`);
  }

  const deployed = options?.deployed === true;
  const orgName = sanitizeHeaderInput(vars.org_name, "Kumiro Workspace", 120);
  const displayName = sanitizeHeaderInput(
    vars.display_name ?? vars.recipient_name ?? vars.user_name,
    "there",
    120,
  );
  const explicitPlanName = sanitizeHeaderInput(vars.plan_name, "", 120);
  const planName = explicitPlanName || "Pro ($8/mo or $80/yr)";
  const daysLeft = sanitizeHeaderInput(vars.days_left ?? vars.days_remaining, "3", 16);
  const trialEndsAt = sanitizeHeaderInput(vars.trial_ends_at, "", 64);
  const invoiceId = sanitizeHeaderInput(vars.invoice_id, "inv_kumiro_001", 64);
  const currency = sanitizeHeaderInput(vars.currency, "USD", 12).toUpperCase();
  const rawAmountDisplay = sanitizeHeaderInput(vars.amount_display, "", 40);
  const rawTaxDisplay = sanitizeHeaderInput(vars.tax_display, "", 40);
  const totalCents = parseMinorUnits(vars.total_cents ?? vars.amount_cents);
  const taxCents = parseMinorUnits(vars.tax_cents);
  const amountDisplay =
    rawAmountDisplay ||
    (totalCents !== null ? formatCurrencyMinorUnits(totalCents, currency) : "See invoice");
  const taxDisplay =
    rawTaxDisplay ||
    (taxCents !== null
      ? formatCurrencyMinorUnits(taxCents, currency)
      : formatCurrencyMinorUnits(0, currency));
  const invoiceDate = sanitizeHeaderInput(vars.invoice_date, "", 64);
  const billingPeriod = sanitizeHeaderInput(vars.billing_period, "monthly", 64);
  const inviterName = sanitizeHeaderInput(vars.inviter_name, "Workspace Admin", 120);
  const roleName = sanitizeHeaderInput(vars.role, "member", 40);
  const expiresAt = sanitizeHeaderInput(vars.expires_at, "", 64);
  const attempt = sanitizeHeaderInput(
    firstNonEmptyValue(vars.attempt, vars.dunning_attempt),
    "1",
    16,
  );
  const graceUntil = sanitizeHeaderInput(vars.grace_until, "", 64);
  const scheduledFor = sanitizeHeaderInput(vars.scheduled_for, "", 64);
  const deletedAt = sanitizeHeaderInput(vars.deleted_at, "", 64);
  const roomName = sanitizeHeaderInput(vars.room_name, "General Room", 120);
  const currentSpend = sanitizeHeaderInput(vars.current_spend, "$18.00", 40);
  const budgetLimit = sanitizeHeaderInput(vars.budget_limit, "$20.00", 40);
  const thresholdPct = sanitizeHeaderInput(vars.threshold_pct, "90%", 16);

  const consoleUrl = sanitizeSafeActionUrl(
    firstNonEmptyValue(vars.console_url, vars.action_url),
    "https://kumiro.dev",
    { deployed },
  );
  const inviteUrl = sanitizeSafeActionUrl(
    firstNonEmptyValue(vars.invite_url, vars.action_url),
    "https://kumiro.dev",
    { deployed },
  );
  const billingUrl = sanitizeSafeActionUrl(
    firstNonEmptyValue(vars.billing_url, vars.action_url),
    "https://kumiro.dev",
    { deployed },
  );
  const receiptUrl = sanitizeSafeActionUrl(
    firstNonEmptyValue(vars.receipt_url, vars.action_url),
    "https://kumiro.dev",
    { deployed, allowReceiptHost: true },
  );
  const settingsUrl = sanitizeSafeActionUrl(
    firstNonEmptyValue(vars.settings_url, vars.action_url),
    "https://kumiro.dev",
    { deployed },
  );
  const actionUrl = sanitizeSafeActionUrl(
    firstNonEmptyValue(vars.action_url, vars.console_url),
    "https://kumiro.dev",
    { deployed },
  );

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
          `Hello ${displayName},`,
          `Your workspace "${orgName}" is ready on Kumiro.`,
          pricingSummary,
          `Open your workspace: ${consoleUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${displayName},`,
          `Không gian làm việc "${orgName}" của bạn đã sẵn sàng trên Kumiro.`,
          pricingSummary,
          `Mở không gian làm việc: ${consoleUrl}`,
        ].join("\n\n"),
        ja: [
          `${displayName} 様`,
          `ワークスペース「${orgName}」の準備が完了しました。`,
          pricingSummary,
          `ワークスペースを開く: ${consoleUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(displayName)}</strong>,</p><p>Your workspace <strong>${escapeHtml(orgName)}</strong> is ready on Kumiro.</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(consoleUrl, "Open workspace")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(displayName)}</strong>,</p><p>Không gian làm việc <strong>${escapeHtml(orgName)}</strong> của bạn đã sẵn sàng trên Kumiro.</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(consoleUrl, "Mở không gian làm việc")}</p>`,
        ja: `<p><strong>${escapeHtml(displayName)}</strong> 様</p><p>ワークスペース <strong>${escapeHtml(orgName)}</strong> の準備が完了しました。</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(consoleUrl, "ワークスペースを開く")}</p>`,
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
      const expiryText = expiresAt
        ? {
            en: `This invitation expires at ${expiresAt}.`,
            vi: `Lời mời này sẽ hết hạn vào lúc ${expiresAt}.`,
            ja: `この招待の有効期限: ${expiresAt}`,
          }[locale]
        : "";
      const expiryHtml = expiryText ? `<p>${escapeHtml(expiryText)}</p>` : "";
      const text = {
        en: [
          `Hello ${displayName},`,
          `${inviterName} invited you to join ${orgName} with the "${roleName}" role.`,
          ...(expiryText ? [expiryText] : []),
          `Accept invitation: ${inviteUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${displayName},`,
          `${inviterName} đã mời bạn tham gia không gian ${orgName} với vai trò "${roleName}".`,
          ...(expiryText ? [expiryText] : []),
          `Chấp nhận lời mời: ${inviteUrl}`,
        ].join("\n\n"),
        ja: [
          `${displayName} 様`,
          `${inviterName} さんが、ワークスペース「${orgName}」（ロール: ${roleName}）へあなたを招待しました。`,
          ...(expiryText ? [expiryText] : []),
          `招待を承認する: ${inviteUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(displayName)}</strong>,</p><p><strong>${escapeHtml(inviterName)}</strong> invited you to join <strong>${escapeHtml(orgName)}</strong> with role <code>${escapeHtml(roleName)}</code>.</p>${expiryHtml}<p>${renderEmailLink(inviteUrl, "Accept invitation")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(displayName)}</strong>,</p><p><strong>${escapeHtml(inviterName)}</strong> đã mời bạn tham gia <strong>${escapeHtml(orgName)}</strong> với vai trò <code>${escapeHtml(roleName)}</code>.</p>${expiryHtml}<p>${renderEmailLink(inviteUrl, "Chấp nhận lời mời")}</p>`,
        ja: `<p><strong>${escapeHtml(displayName)}</strong> 様</p><p><strong>${escapeHtml(inviterName)}</strong> さんが <strong>${escapeHtml(orgName)}</strong>（ロール: <code>${escapeHtml(roleName)}</code>）へ招待しました。</p>${expiryHtml}<p>${renderEmailLink(inviteUrl, "招待を承認する")}</p>`,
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
      const endsText = trialEndsAt
        ? {
            en: `Trial end date: ${trialEndsAt}.`,
            vi: `Ngày kết thúc dùng thử: ${trialEndsAt}.`,
            ja: `トライアル終了日時: ${trialEndsAt}`,
          }[locale]
        : "";
      const endsHtml = endsText ? `<p>${escapeHtml(endsText)}</p>` : "";
      const text = {
        en: [
          `Hello ${displayName},`,
          `Your 14-day free trial for ${orgName} (${planName}) ends in ${daysLeft} day(s).`,
          ...(endsText ? [endsText] : []),
          pricingSummary,
          `Manage billing: ${billingUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${displayName},`,
          `Thời gian dùng thử miễn phí 14 ngày của ${orgName} (${planName}) sẽ kết thúc sau ${daysLeft} ngày.`,
          ...(endsText ? [endsText] : []),
          pricingSummary,
          `Quản lý thanh toán: ${billingUrl}`,
        ].join("\n\n"),
        ja: [
          `${displayName} 様`,
          `${orgName}（${planName}）の14日間無料トライアルはあと ${daysLeft} 日で終了します。`,
          ...(endsText ? [endsText] : []),
          pricingSummary,
          `請求設定を確認する: ${billingUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(displayName)}</strong>,</p><p>Your 14-day free trial for <strong>${escapeHtml(orgName)}</strong> (${escapeHtml(planName)}) ends in <strong>${escapeHtml(daysLeft)}</strong> day(s).</p>${endsHtml}<p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(billingUrl, "Manage billing")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(displayName)}</strong>,</p><p>Thời gian dùng thử 14 ngày của <strong>${escapeHtml(orgName)}</strong> (${escapeHtml(planName)}) còn <strong>${escapeHtml(daysLeft)}</strong> ngày.</p>${endsHtml}<p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(billingUrl, "Quản lý thanh toán")}</p>`,
        ja: `<p><strong>${escapeHtml(displayName)}</strong> 様</p><p><strong>${escapeHtml(orgName)}</strong>（${escapeHtml(planName)}）の14日間無料トライアルは残り <strong>${escapeHtml(daysLeft)}</strong> 日で終了します。</p>${endsHtml}<p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(billingUrl, "請求設定を確認する")}</p>`,
      }[locale];
      return { subject, text, html: wrapHtmlEmail(locale, subject, htmlBody, footer) };
    }

    case "invoice_receipt": {
      const dateLabel = invoiceDate || "—";
      const subject = sanitizeHeaderInput(
        {
          en: `[${orgName}] Payment receipt (${amountDisplay})`,
          vi: `[${orgName}] Biên lai thanh toán (${amountDisplay})`,
          ja: `[${orgName}] 領収書のお知らせ（${amountDisplay}）`,
        }[locale],
      );
      const rows: ReadonlyArray<readonly [string, string]> = (
        {
          en: [
            ["Workspace", orgName] as const,
            ...(explicitPlanName ? ([["Plan", explicitPlanName]] as const) : []),
            ["Total paid", amountDisplay] as const,
            ["Tax", taxDisplay] as const,
            ["Invoice date", dateLabel] as const,
          ],
          vi: [
            ["Không gian làm việc", orgName] as const,
            ...(explicitPlanName ? ([["Gói dịch vụ", explicitPlanName]] as const) : []),
            ["Tổng thanh toán", amountDisplay] as const,
            ["Thuế", taxDisplay] as const,
            ["Ngày hóa đơn", dateLabel] as const,
          ],
          ja: [
            ["ワークスペース", orgName] as const,
            ...(explicitPlanName ? ([["プラン", explicitPlanName]] as const) : []),
            ["お支払い合計", amountDisplay] as const,
            ["税額", taxDisplay] as const,
            ["発行日", dateLabel] as const,
          ],
        } as const
      )[locale];
      const text = {
        en: [
          `Hello ${displayName},`,
          `Thank you for your payment for ${orgName}.`,
          `${explicitPlanName ? `Plan: ${explicitPlanName} | ` : ""}Total paid: ${amountDisplay} | Tax: ${taxDisplay} | Date: ${dateLabel}`,
          `View receipt: ${receiptUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${displayName},`,
          `Cảm ơn bạn đã thanh toán cho không gian làm việc ${orgName}.`,
          `${explicitPlanName ? `Gói dịch vụ: ${explicitPlanName} | ` : ""}Tổng thanh toán: ${amountDisplay} | Thuế: ${taxDisplay} | Ngày hóa đơn: ${dateLabel}`,
          `Xem biên lai: ${receiptUrl}`,
        ].join("\n\n"),
        ja: [
          `${displayName} 様`,
          `${orgName} のお支払いありがとうございます。`,
          `${explicitPlanName ? `プラン: ${explicitPlanName} / ` : ""}お支払い合計: ${amountDisplay} / 税額: ${taxDisplay} / 発行日: ${dateLabel}`,
          `領収書を確認する: ${receiptUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(displayName)}</strong>,</p><p>Thank you for your payment for <strong>${escapeHtml(orgName)}</strong>.</p>${renderDetailTable(rows)}<p>${renderEmailLink(receiptUrl, "View receipt")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(displayName)}</strong>,</p><p>Cảm ơn bạn đã thanh toán cho <strong>${escapeHtml(orgName)}</strong>.</p>${renderDetailTable(rows)}<p>${renderEmailLink(receiptUrl, "Xem biên lai")}</p>`,
        ja: `<p><strong>${escapeHtml(displayName)}</strong> 様</p><p><strong>${escapeHtml(orgName)}</strong> のお支払いを受け付けました。</p>${renderDetailTable(rows)}<p>${renderEmailLink(receiptUrl, "領収書を確認する")}</p>`,
      }[locale];
      return { subject, text, html: wrapHtmlEmail(locale, subject, htmlBody, footer) };
    }

    case "payment_failed_dunning": {
      const graceLabel = graceUntil || "—";
      const subject = sanitizeHeaderInput(
        {
          en: `[${orgName}] Action required: payment failed (attempt ${attempt})`,
          vi: `[${orgName}] Cần xử lý: thanh toán thất bại (lần ${attempt})`,
          ja: `[${orgName}] 要対応: お支払いに失敗しました（${attempt}回目）`,
        }[locale],
      );
      const rows: ReadonlyArray<readonly [string, string]> = (
        {
          en: [
            ["Workspace", orgName],
            ["Attempt", attempt],
            ["Grace period ends", graceLabel],
          ],
          vi: [
            ["Không gian làm việc", orgName],
            ["Lần thử", attempt],
            ["Hết hạn gia hạn", graceLabel],
          ],
          ja: [
            ["ワークスペース", orgName],
            ["試行回数", attempt],
            ["猶予期限", graceLabel],
          ],
        } as const
      )[locale];
      const text = {
        en: [
          `Hello ${displayName},`,
          `We could not process the latest payment for ${orgName} (attempt ${attempt}).`,
          `Your paid features remain active during the 7-day grace period until ${graceLabel}. After that, the workspace will downgrade to the Free plan.`,
          `Update payment method: ${billingUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${displayName},`,
          `Chúng tôi không thể xử lý khoản thanh toán gần nhất cho ${orgName} (lần ${attempt}).`,
          `Quyền lợi gói trả phí vẫn được giữ trong thời gian gia hạn 7 ngày đến ${graceLabel}. Sau thời điểm này, không gian làm việc sẽ chuyển về gói Free.`,
          `Cập nhật phương thức thanh toán: ${billingUrl}`,
        ].join("\n\n"),
        ja: [
          `${displayName} 様`,
          `${orgName} の最新のお支払いを処理できませんでした（${attempt}回目）。`,
          `有料機能は ${graceLabel} までの7日間の猶予期間中ご利用いただけます。期限後は Free プランへ自動的にダウングレードされます。`,
          `お支払い方法を更新する: ${billingUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(displayName)}</strong>,</p><p>We could not process the latest payment for <strong>${escapeHtml(orgName)}</strong> (attempt <strong>${escapeHtml(attempt)}</strong>). Please update your payment method before <strong>${escapeHtml(graceLabel)}</strong> to avoid downgrading to the Free plan.</p>${renderDetailTable(rows)}<p>${renderEmailLink(billingUrl, "Update payment method")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(displayName)}</strong>,</p><p>Chúng tôi không thể xử lý khoản thanh toán gần nhất cho <strong>${escapeHtml(orgName)}</strong> (lần <strong>${escapeHtml(attempt)}</strong>). Vui lòng cập nhật phương thức thanh toán trước <strong>${escapeHtml(graceLabel)}</strong> để tránh bị hạ về gói Free.</p>${renderDetailTable(rows)}<p>${renderEmailLink(billingUrl, "Cập nhật phương thức thanh toán")}</p>`,
        ja: `<p><strong>${escapeHtml(displayName)}</strong> 様</p><p><strong>${escapeHtml(orgName)}</strong> の最新のお支払いを処理できませんでした（<strong>${escapeHtml(attempt)}</strong>回目）。Free プランへのダウングレードを防ぐため、<strong>${escapeHtml(graceLabel)}</strong> までにお支払い方法を更新してください。</p>${renderDetailTable(rows)}<p>${renderEmailLink(billingUrl, "お支払い方法を更新する")}</p>`,
      }[locale];
      return { subject, text, html: wrapHtmlEmail(locale, subject, htmlBody, footer) };
    }

    case "org_deletion_scheduled": {
      const scheduledLabel = scheduledFor || "—";
      const subject = sanitizeHeaderInput(
        {
          en: `[${orgName}] Workspace deletion scheduled for ${scheduledLabel}`,
          vi: `[${orgName}] Đã lên lịch xóa không gian làm việc vào ${scheduledLabel}`,
          ja: `[${orgName}] ワークスペース削除予定のお知らせ（${scheduledLabel}）`,
        }[locale],
      );
      const text = {
        en: [
          `Hello ${displayName},`,
          `Deletion of the workspace "${orgName}" has been scheduled for ${scheduledLabel}.`,
          `If you did not request this or changed your mind, you can cancel before that time in workspace settings.`,
          `Manage workspace settings: ${settingsUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${displayName},`,
          `Yêu cầu xóa không gian làm việc "${orgName}" đã được lên lịch thực hiện vào ${scheduledLabel}.`,
          `Nếu bạn không yêu cầu hoặc muốn hủy bỏ, hãy truy cập cài đặt không gian làm việc trước thời điểm trên.`,
          `Mở cài đặt không gian làm việc: ${settingsUrl}`,
        ].join("\n\n"),
        ja: [
          `${displayName} 様`,
          `ワークスペース「${orgName}」の削除が ${scheduledLabel} に予定されています。`,
          `お心当たりがない場合や取り消す場合は、予定日時までにワークスペース設定からキャンセルしてください。`,
          `ワークスペース設定を開く: ${settingsUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(displayName)}</strong>,</p><p>Deletion of the workspace <strong>${escapeHtml(orgName)}</strong> is scheduled for <strong>${escapeHtml(scheduledLabel)}</strong>. You may cancel this request before that time in workspace settings.</p><p>${renderEmailLink(settingsUrl, "Manage settings")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(displayName)}</strong>,</p><p>Không gian làm việc <strong>${escapeHtml(orgName)}</strong> đã được lên lịch xóa vào <strong>${escapeHtml(scheduledLabel)}</strong>. Bạn có thể hủy yêu cầu này trước thời điểm đó trong phần cài đặt.</p><p>${renderEmailLink(settingsUrl, "Quản lý cài đặt")}</p>`,
        ja: `<p><strong>${escapeHtml(displayName)}</strong> 様</p><p>ワークスペース <strong>${escapeHtml(orgName)}</strong> の削除が <strong>${escapeHtml(scheduledLabel)}</strong> に予定されています。予定日時までに設定画面からキャンセルできます。</p><p>${renderEmailLink(settingsUrl, "設定を確認する")}</p>`,
      }[locale];
      return { subject, text, html: wrapHtmlEmail(locale, subject, htmlBody, footer) };
    }

    case "org_deleted": {
      const deletedLabel = deletedAt || "—";
      const subject = sanitizeHeaderInput(
        {
          en: `[${orgName}] Workspace deletion completed`,
          vi: `[${orgName}] Đã hoàn tất xóa không gian làm việc`,
          ja: `[${orgName}] ワークスペースの削除が完了しました`,
        }[locale],
      );
      const text = {
        en: [
          `Hello ${displayName},`,
          `Your workspace "${orgName}" was permanently deleted at ${deletedLabel}.`,
          `Any active subscription for this workspace has been canceled and associated workspace data has been purged according to our privacy policy.`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${displayName},`,
          `Không gian làm việc "${orgName}" của bạn đã được xóa vĩnh viễn vào lúc ${deletedLabel}.`,
          `Mọi gói đăng ký đang hoạt động của không gian làm việc này đã được hủy và dữ liệu liên quan đã được xóa theo chính sách quyền riêng tư của chúng tôi.`,
        ].join("\n\n"),
        ja: [
          `${displayName} 様`,
          `ワークスペース「${orgName}」は ${deletedLabel} に完全に削除されました。`,
          `このワークスペースの有効なサブスクリプションは解約され、関連データはプライバシーポリシーに従って消去されました。`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(displayName)}</strong>,</p><p>Your workspace <strong>${escapeHtml(orgName)}</strong> was permanently deleted at <strong>${escapeHtml(deletedLabel)}</strong>.</p><p>Any active subscription has been canceled and workspace data has been purged according to our privacy policy.</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(displayName)}</strong>,</p><p>Không gian làm việc <strong>${escapeHtml(orgName)}</strong> đã được xóa vĩnh viễn vào lúc <strong>${escapeHtml(deletedLabel)}</strong>.</p><p>Mọi gói đăng ký đang hoạt động đã được hủy và dữ liệu liên quan đã được xóa theo chính sách quyền riêng tư.</p>`,
        ja: `<p><strong>${escapeHtml(displayName)}</strong> 様</p><p>ワークスペース <strong>${escapeHtml(orgName)}</strong> は <strong>${escapeHtml(deletedLabel)}</strong> に完全に削除されました。</p><p>有効なサブスクリプションは解約され、関連データはプライバシーポリシーに従って消去されました。</p>`,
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
          `Hello ${displayName},`,
          `Invoice ${invoiceId} for ${orgName} (${planName}, ${billingPeriod}) totaling ${amountDisplay} is available.`,
          pricingSummary,
          `View invoice: ${billingUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${displayName},`,
          `Hóa đơn ${invoiceId} cho ${orgName} (${planName}, chu kỳ ${billingPeriod}) với số tiền ${amountDisplay} đã được phát hành.`,
          pricingSummary,
          `Xem hóa đơn: ${billingUrl}`,
        ].join("\n\n"),
        ja: [
          `${displayName} 様`,
          `${orgName}（${planName} / ${billingPeriod}）の請求書 ${invoiceId}（金額: ${amountDisplay}）が発行されました。`,
          pricingSummary,
          `請求書を表示: ${billingUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(displayName)}</strong>,</p><p>Invoice <code>${escapeHtml(invoiceId)}</code> for <strong>${escapeHtml(orgName)}</strong> (${escapeHtml(planName)}, ${escapeHtml(billingPeriod)}) totaling <strong>${escapeHtml(amountDisplay)}</strong> is available.</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(billingUrl, "View invoice")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(displayName)}</strong>,</p><p>Hóa đơn <code>${escapeHtml(invoiceId)}</code> cho <strong>${escapeHtml(orgName)}</strong> (${escapeHtml(planName)}, ${escapeHtml(billingPeriod)}) với số tiền <strong>${escapeHtml(amountDisplay)}</strong> đã sẵn sàng.</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(billingUrl, "Xem hóa đơn")}</p>`,
        ja: `<p><strong>${escapeHtml(displayName)}</strong> 様</p><p><strong>${escapeHtml(orgName)}</strong>（${escapeHtml(planName)}・${escapeHtml(billingPeriod)}）の請求書 <code>${escapeHtml(invoiceId)}</code>（合計 <strong>${escapeHtml(amountDisplay)}</strong>）をご案内いたします。</p><p>${escapeHtml(pricingSummary)}</p><p>${renderEmailLink(billingUrl, "請求書を表示")}</p>`,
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
          `Hello ${displayName},`,
          `Room "${roomName}" in ${orgName} reached ${thresholdPct} of its budget (${currentSpend} / ${budgetLimit}).`,
          `Review cost guardrails: ${actionUrl}`,
        ].join("\n\n"),
        vi: [
          `Xin chào ${displayName},`,
          `Phòng "${roomName}" thuộc ${orgName} đã đạt ${thresholdPct} hạn mức ngân sách (${currentSpend} / ${budgetLimit}).`,
          `Kiểm tra giới hạn chi phí: ${actionUrl}`,
        ].join("\n\n"),
        ja: [
          `${displayName} 様`,
          `${orgName} のルーム「${roomName}」が予算上限の ${thresholdPct}（${currentSpend} / ${budgetLimit}）に達しました。`,
          `コスト上限を確認する: ${actionUrl}`,
        ].join("\n\n"),
      }[locale];
      const htmlBody = {
        en: `<p>Hello <strong>${escapeHtml(displayName)}</strong>,</p><p>Room <strong>${escapeHtml(roomName)}</strong> in <strong>${escapeHtml(orgName)}</strong> reached <strong>${escapeHtml(thresholdPct)}</strong> of its budget (${escapeHtml(currentSpend)} / ${escapeHtml(budgetLimit)}).</p><p>${renderEmailLink(actionUrl, "Review cost guardrails")}</p>`,
        vi: `<p>Xin chào <strong>${escapeHtml(displayName)}</strong>,</p><p>Phòng <strong>${escapeHtml(roomName)}</strong> thuộc <strong>${escapeHtml(orgName)}</strong> đã đạt <strong>${escapeHtml(thresholdPct)}</strong> ngân sách (${escapeHtml(currentSpend)} / ${escapeHtml(budgetLimit)}).</p><p>${renderEmailLink(actionUrl, "Kiểm tra giới hạn chi phí")}</p>`,
        ja: `<p><strong>${escapeHtml(displayName)}</strong> 様</p><p><strong>${escapeHtml(orgName)}</strong> のルーム <strong>${escapeHtml(roomName)}</strong> が予算の <strong>${escapeHtml(thresholdPct)}</strong>（${escapeHtml(currentSpend)} / ${escapeHtml(budgetLimit)}）に到達しました。</p><p>${renderEmailLink(actionUrl, "コスト上限を確認する")}</p>`,
      }[locale];
      return { subject, text, html: wrapHtmlEmail(locale, subject, htmlBody, footer) };
    }
  }
}

/** Alias targeting the 7 core transactional templates. */
export const renderTransactionalEmail = renderSystemEmailTemplate;

/** Renders a branded one-time verification code email (both HTML and plain text). */
export function renderOtpEmail(params: {
  code: string;
  expiresAt: string;
  purpose: "login" | "invite_accept";
  locale?: SystemEmailLocale;
}): RenderedSystemEmail {
  const locale: SystemEmailLocale =
    params.locale && LOCALE_SET.has(params.locale) ? params.locale : "en";
  const code = sanitizeHeaderInput(params.code, "", 16);
  const expiresAt = sanitizeHeaderInput(params.expiresAt, "", 64);
  const isInvite = params.purpose === "invite_accept";
  const subject = sanitizeHeaderInput(
    {
      en: isInvite ? `Your Kumiro invitation code: ${code}` : `Your Kumiro sign-in code: ${code}`,
      vi: isInvite ? `Mã xác nhận lời mời Kumiro: ${code}` : `Mã đăng nhập Kumiro: ${code}`,
      ja: isInvite ? `Kumiro 招待確認コード: ${code}` : `Kumiro サインインコード: ${code}`,
    }[locale],
  );
  const footer = {
    en: "If you did not request this code, you can safely ignore this email. https://kumiro.dev/docs",
    vi: "Nếu bạn không yêu cầu mã này, hãy bỏ qua email này. https://kumiro.dev/docs",
    ja: "このコードに心当たりがない場合は、このメールを無視してください。 https://kumiro.dev/docs",
  }[locale];
  const text = {
    en: [
      isInvite
        ? "Use this one-time verification code to accept your Kumiro invitation:"
        : "Use this one-time verification code to sign in to Kumiro:",
      code,
      `Expires at: ${expiresAt} (valid for 10 minutes).`,
    ].join("\n\n"),
    vi: [
      isInvite
        ? "Sử dụng mã xác thực một lần sau để chấp nhận lời mời Kumiro:"
        : "Sử dụng mã xác thực một lần sau để đăng nhập Kumiro:",
      code,
      `Hết hạn lúc: ${expiresAt} (có hiệu lực trong 10 phút).`,
    ].join("\n\n"),
    ja: [
      isInvite
        ? "Kumiro の招待を承認するには、以下のワンタイム認証コードを入力してください:"
        : "Kumiro にサインインするには、以下のワンタイム認証コードを入力してください:",
      code,
      `有効期限: ${expiresAt}（10分間有効）。`,
    ].join("\n\n"),
  }[locale];
  const codeBox = `<p style="margin:20px 0;"><span style='display:inline-block;padding:12px 24px;border-radius:${tokens.radius};border:1px solid ${themes.light.border};background:${themes.light.bg};font-family:${tokens.mono};font-size:28px;font-weight:700;letter-spacing:0.25em;color:${themes.light.text};'>${escapeHtml(code)}</span></p>`;
  const htmlBody = {
    en: `<p>${isInvite ? "Use this one-time verification code to accept your Kumiro invitation:" : "Use this one-time verification code to sign in to Kumiro:"}</p>${codeBox}<p>This code expires at <strong>${escapeHtml(expiresAt)}</strong> (valid for 10 minutes).</p>`,
    vi: `<p>${isInvite ? "Sử dụng mã xác thực một lần sau để chấp nhận lời mời Kumiro:" : "Sử dụng mã xác thực một lần sau để đăng nhập Kumiro:"}</p>${codeBox}<p>Mã có hiệu lực đến <strong>${escapeHtml(expiresAt)}</strong> (10 phút).</p>`,
    ja: `<p>${isInvite ? "Kumiro の招待を承認するには、以下のワンタイム認証コードを入力してください:" : "Kumiro にサインインするには、以下のワンタイム認証コードを入力してください:"}</p>${codeBox}<p>有効期限: <strong>${escapeHtml(expiresAt)}</strong>（10分間有効）。</p>`,
  }[locale];
  return { subject, text, html: wrapHtmlEmail(locale, subject, htmlBody, footer) };
}
