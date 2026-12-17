// Transactional email transport abstraction (M1 / T021).
// Default provider is Cloudflare Email Sending (Workers `send_email` binding `env.EMAIL`)
// on the dedicated `mail.kumiro.dev` subdomain, with `resend` and HMAC-signed `webhook`
// retained as secondary adapters behind the same `EmailTransport` interface.
import { isDeployedEnv } from "./http-principal";
import { isUltraFlagEnabled } from "./ultra-flags";
import {
  assertSafeWebhookUrl,
  resolveAndPinSafeEgressTarget,
  signWebhookPayload,
  verifyNoDnsRebindBeforeSend,
} from "./webhooks-route";

const DEFAULT_EMAIL_FROM_LOCAL = "no-reply";
export const DEFAULT_EMAIL_FROM_DOMAIN = "mail.kumiro.dev";
export const DEFAULT_EMAIL_FROM_NAME = "Kumiro";
export const DEFAULT_EMAIL_FROM_ADDRESS = `${DEFAULT_EMAIL_FROM_LOCAL}@${DEFAULT_EMAIL_FROM_DOMAIN}`;

const LEGACY_PLACEHOLDER_FROM_DOMAIN = "mail.kumiro.example";
const RESEND_API_URL = "https://api.resend.com/emails";
const OUTBOUND_TIMEOUT_MS = 10_000;
const DNS_PIN_TIMEOUT_MS = 5_000;
const DNS_PIN_TTL_MS = 5_000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,128}$/;
const RESERVED_HEADERS = new Set([
  "from",
  "to",
  "cc",
  "bcc",
  "subject",
  "reply-to",
  "content-type",
  "content-transfer-encoding",
  "mime-version",
  "return-path",
  "sender",
]);

export type EmailProvider = "cloudflare" | "resend" | "webhook";

export interface NormalizedEmailAddress {
  email: string;
  name?: string;
}

export type EmailMessageInput = {
  from?: string | { email: string; name?: string };
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
  idempotencyKey?: string;
};

export type EmailSendOutcome =
  | { ok: true; provider: EmailProvider; messageId: string }
  | { ok: false; code: string; status: number; message: string; retryable: boolean };

export interface EmailTransport {
  readonly provider: EmailProvider;
  readonly from: NormalizedEmailAddress;
  readonly fromDomain: string;
  send(message: EmailMessageInput): Promise<EmailSendOutcome>;
}

export interface EmailBindings {
  ENV?: string;
  EMAIL?: SendEmail;
  SYSTEM_EMAIL_DELIVERY_MODE?: string;
  SYSTEM_EMAIL_FROM?: string;
  SYSTEM_EMAIL_FROM_DOMAIN?: string;
  RESEND_API_KEY?: string;
  SYSTEM_EMAIL_WEBHOOK_URL?: string;
  SYSTEM_EMAIL_WEBHOOK_SECRET?: string;
  SYSTEM_EMAIL_WEBHOOK_TOKEN?: string;
  EMAIL_OTP_ENABLED?: string;
  W8_SYSTEM_EMAILS_ENABLED?: string;
}

export type ResolveEmailTransportResult =
  | { ok: true; mode: EmailProvider; transport: EmailTransport }
  | { ok: false; code: string; status: 400 | 503; message: string };

export interface ResolveEmailTransportOptions {
  fetcher?: typeof fetch;
  /** Skip DoH lookup during config preflight; `send()` always pins DNS before egress. */
  skipDns?: boolean;
}

function hasHeaderInjection(value: string): boolean {
  if (/[\r\n\0]/.test(value)) return true;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function isValidEmailAddress(value: string): boolean {
  return (
    value.length > 0 && value.length <= 254 && !hasHeaderInjection(value) && EMAIL_RE.test(value)
  );
}

function parseFromInput(
  input: string | { email: string; name?: string },
): NormalizedEmailAddress | null {
  if (typeof input === "string") {
    if (hasHeaderInjection(input)) return null;
    const trimmed = input.trim();
    if (!trimmed) return null;
    const angleMatch = /^([^<>]+)<([^<>]+)>$/.exec(trimmed);
    if (angleMatch) {
      const rawName = (angleMatch[1] ?? "")
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .trim();
      const rawEmail = (angleMatch[2] ?? "").trim().toLowerCase();
      if (!isValidEmailAddress(rawEmail) || hasHeaderInjection(rawName) || rawName.length > 160) {
        return null;
      }
      return rawName ? { email: rawEmail, name: rawName } : { email: rawEmail };
    }
    const lowered = trimmed.toLowerCase();
    return isValidEmailAddress(lowered) ? { email: lowered } : null;
  }
  if (!input || typeof input !== "object" || typeof input.email !== "string") {
    return null;
  }
  if (hasHeaderInjection(input.email)) return null;
  const email = input.email.trim().toLowerCase();
  if (!isValidEmailAddress(email)) return null;
  if (input.name === undefined) {
    return { email };
  }
  if (typeof input.name !== "string" || hasHeaderInjection(input.name)) return null;
  const name = input.name.trim();
  if (name.length > 160) return null;
  return name ? { email, name } : { email };
}

function formatFromHeader(addr: NormalizedEmailAddress): string {
  if (!addr.name) return addr.email;
  const safeName = addr.name.replaceAll("\\", "").replaceAll('"', "");
  return safeName ? `${safeName} <${addr.email}>` : addr.email;
}

function emailDomainOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at >= 0 ? address.slice(at + 1).toLowerCase() : "";
}

/**
 * Resolves the sender address from `SYSTEM_EMAIL_FROM` (or `SYSTEM_EMAIL_FROM_DOMAIN`),
 * defaulting to the `no-reply` sender on `mail.kumiro.dev`. Never defaults to `mail.kumiro.example`
 * and rejects placeholder `.example` sender addresses on deployed environments.
 */
export function resolveEmailFrom(env: EmailBindings): NormalizedEmailAddress | null {
  const deployed = isDeployedEnv(env.ENV);
  const rawFrom = typeof env.SYSTEM_EMAIL_FROM === "string" ? env.SYSTEM_EMAIL_FROM.trim() : "";
  if (rawFrom) {
    const parsed = parseFromInput(rawFrom);
    if (!parsed) return null;
    const domain = emailDomainOf(parsed.email);
    if (
      domain === LEGACY_PLACEHOLDER_FROM_DOMAIN ||
      (deployed && (domain.endsWith(".example") || domain.endsWith(".invalid")))
    ) {
      return null;
    }
    return parsed.name ? parsed : { email: parsed.email, name: DEFAULT_EMAIL_FROM_NAME };
  }

  const rawDomain =
    typeof env.SYSTEM_EMAIL_FROM_DOMAIN === "string"
      ? env.SYSTEM_EMAIL_FROM_DOMAIN.trim().toLowerCase()
      : "";
  if (rawDomain) {
    if (
      !DOMAIN_RE.test(rawDomain) ||
      rawDomain === LEGACY_PLACEHOLDER_FROM_DOMAIN ||
      (deployed && (rawDomain.endsWith(".example") || rawDomain.endsWith(".invalid")))
    ) {
      return null;
    }
    return {
      email: `${DEFAULT_EMAIL_FROM_LOCAL}@${rawDomain}`,
      name: DEFAULT_EMAIL_FROM_NAME,
    };
  }

  return { email: DEFAULT_EMAIL_FROM_ADDRESS, name: DEFAULT_EMAIL_FROM_NAME };
}

/** Returns the configured sender domain, defaulting to `mail.kumiro.dev`. */
export function resolveEmailFromDomain(env: EmailBindings): string {
  const resolved = resolveEmailFrom(env);
  if (!resolved) return DEFAULT_EMAIL_FROM_DOMAIN;
  return emailDomainOf(resolved.email) || DEFAULT_EMAIL_FROM_DOMAIN;
}

interface ValidatedMessage {
  from: NormalizedEmailAddress;
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
  idempotencyKey?: string;
}

function validateMessage(
  message: EmailMessageInput,
  defaultFrom: NormalizedEmailAddress,
): { ok: true; value: ValidatedMessage } | { ok: false; outcome: EmailSendOutcome } {
  const invalid = (reason: string): { ok: false; outcome: EmailSendOutcome } => ({
    ok: false,
    outcome: {
      ok: false,
      code: "INVALID_EMAIL_MESSAGE",
      status: 400,
      message: reason,
      retryable: false,
    },
  });

  const from = message.from === undefined ? defaultFrom : parseFromInput(message.from);
  if (!from) return invalid("Invalid or unsafe sender address.");

  if (typeof message.to !== "string" || !isValidEmailAddress(message.to.trim())) {
    return invalid("Invalid or unsafe recipient address.");
  }
  const to = message.to.trim();

  let replyTo: string | undefined;
  if (message.replyTo !== undefined) {
    if (typeof message.replyTo !== "string" || !isValidEmailAddress(message.replyTo.trim())) {
      return invalid("Invalid or unsafe replyTo address.");
    }
    replyTo = message.replyTo.trim();
  }

  if (typeof message.subject !== "string" || hasHeaderInjection(message.subject)) {
    return invalid("Invalid or unsafe email subject.");
  }
  const subject = message.subject.trim();
  if (!subject || subject.length > 998) {
    return invalid("Email subject must be between 1 and 998 characters.");
  }

  if (typeof message.html !== "string" || message.html.trim().length === 0) {
    return invalid("Both HTML and plain-text email bodies are required.");
  }
  if (typeof message.text !== "string" || message.text.trim().length === 0) {
    return invalid("Both HTML and plain-text email bodies are required.");
  }

  let headers: Record<string, string> | undefined;
  if (message.headers !== undefined) {
    headers = {};
    for (const [key, val] of Object.entries(message.headers)) {
      const trimmedKey = key.trim();
      if (
        !HEADER_NAME_RE.test(trimmedKey) ||
        RESERVED_HEADERS.has(trimmedKey.toLowerCase()) ||
        typeof val !== "string" ||
        hasHeaderInjection(val) ||
        val.length > 998
      ) {
        return invalid(`Invalid or disallowed email header: ${trimmedKey || "empty"}.`);
      }
      headers[trimmedKey] = val.trim();
    }
    if (Object.keys(headers).length === 0) {
      headers = undefined;
    }
  }

  let idempotencyKey: string | undefined;
  if (message.idempotencyKey !== undefined) {
    if (
      typeof message.idempotencyKey !== "string" ||
      hasHeaderInjection(message.idempotencyKey) ||
      message.idempotencyKey.trim().length > 256
    ) {
      return invalid("Invalid idempotency key.");
    }
    const trimmedKey = message.idempotencyKey.trim();
    if (trimmedKey) idempotencyKey = trimmedKey;
  }

  return {
    ok: true,
    value: {
      from,
      to,
      ...(replyTo ? { replyTo } : {}),
      subject,
      html: message.html,
      text: message.text,
      ...(headers ? { headers } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    },
  };
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function isNonRetryableCloudflareEmailError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("invalid") ||
    msg.includes("malformed") ||
    msg.includes("rejected") ||
    msg.includes("suppressed") ||
    msg.includes("not allowed") ||
    msg.includes("unverified") ||
    msg.includes("400") ||
    msg.includes("422")
  );
}

function createCloudflareTransport(
  binding: SendEmail,
  defaultFrom: NormalizedEmailAddress,
  fromDomain: string,
): EmailTransport {
  return {
    provider: "cloudflare",
    from: defaultFrom,
    fromDomain,
    async send(message: EmailMessageInput): Promise<EmailSendOutcome> {
      const checked = validateMessage(message, defaultFrom);
      if (!checked.ok) return checked.outcome;
      const msg = checked.value;
      const cfFrom: string | EmailAddress = msg.from.name
        ? { email: msg.from.email, name: msg.from.name }
        : msg.from.email;
      const builder: EmailMessageBuilder = {
        from: cfFrom,
        to: msg.to,
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
        ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
        ...(msg.headers ? { headers: msg.headers } : {}),
      };
      try {
        const res = await binding.send(builder);
        return {
          ok: true,
          provider: "cloudflare",
          messageId: typeof res?.messageId === "string" ? res.messageId : "",
        };
      } catch (err) {
        const retryable = !isNonRetryableCloudflareEmailError(err);
        return {
          ok: false,
          code: "CLOUDFLARE_EMAIL_SEND_FAILED",
          status: retryable ? 502 : 400,
          message: "Cloudflare Email Sending failed.",
          retryable,
        };
      }
    },
  };
}

function createResendTransport(
  apiKey: string,
  defaultFrom: NormalizedEmailAddress,
  fromDomain: string,
  fetcher: typeof fetch,
): EmailTransport {
  return {
    provider: "resend",
    from: defaultFrom,
    fromDomain,
    async send(message: EmailMessageInput): Promise<EmailSendOutcome> {
      const checked = validateMessage(message, defaultFrom);
      if (!checked.ok) return checked.outcome;
      const msg = checked.value;
      const headers: Record<string, string> = {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      };
      if (msg.idempotencyKey) {
        headers["idempotency-key"] = msg.idempotencyKey;
      }
      try {
        const res = await fetcher(RESEND_API_URL, {
          method: "POST",
          redirect: "manual",
          headers,
          signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
          body: JSON.stringify({
            from: formatFromHeader(msg.from),
            to: [msg.to],
            ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
            subject: msg.subject,
            html: msg.html,
            text: msg.text,
            ...(msg.headers ? { headers: msg.headers } : {}),
          }),
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          const retryable = isRetryableHttpStatus(res.status);
          return {
            ok: false,
            code: `RESEND_HTTP_${res.status}`,
            status: retryable ? 502 : res.status,
            message: `Resend email API returned HTTP ${res.status}.`,
            retryable,
          };
        }
        const data = (await res.json().catch(() => null)) as { id?: unknown } | null;
        return {
          ok: true,
          provider: "resend",
          messageId: typeof data?.id === "string" ? data.id : "",
        };
      } catch {
        return {
          ok: false,
          code: "RESEND_REQUEST_FAILED",
          status: 502,
          message: "Resend email API request failed.",
          retryable: true,
        };
      }
    },
  };
}

function createWebhookTransport(
  targetUrl: string,
  initialPinnedIps: string[] | null,
  initialPinnedAt: number,
  hmacSecret: string,
  optionalBearerToken: string,
  defaultFrom: NormalizedEmailAddress,
  fromDomain: string,
  fetcher: typeof fetch,
): EmailTransport {
  let pinnedIps = initialPinnedIps;
  let pinnedAt = initialPinnedAt;
  return {
    provider: "webhook",
    from: defaultFrom,
    fromDomain,
    async send(message: EmailMessageInput): Promise<EmailSendOutcome> {
      const checked = validateMessage(message, defaultFrom);
      if (!checked.ok) return checked.outcome;
      const msg = checked.value;

      const now = Date.now();
      if (pinnedIps === null) {
        const pinned = await resolveAndPinSafeEgressTarget(targetUrl, fetcher, {
          requireDnsAnswer: true,
          signal: AbortSignal.timeout(DNS_PIN_TIMEOUT_MS),
        });
        if (!pinned.ok) {
          return {
            ok: false,
            code: "UNSAFE_EMAIL_WEBHOOK_URL",
            status: 400,
            message: `Email webhook URL rejected (${pinned.reason}).`,
            retryable: false,
          };
        }
        pinnedIps = pinned.pinnedIps;
        pinnedAt = now;
      } else if (now - pinnedAt > DNS_PIN_TTL_MS) {
        const recheck = await verifyNoDnsRebindBeforeSend(targetUrl, pinnedIps, fetcher, {
          requireDnsAnswer: true,
        });
        if (!recheck.ok) {
          return {
            ok: false,
            code: "UNSAFE_EMAIL_WEBHOOK_URL",
            status: 400,
            message: `Email webhook URL rejected (${recheck.reason}).`,
            retryable: false,
          };
        }
        pinnedIps = recheck.pinnedIps;
        pinnedAt = now;
      }

      const rawBody = JSON.stringify({
        from: msg.from,
        from_header: formatFromHeader(msg.from),
        from_domain: fromDomain,
        to: msg.to,
        to_email: msg.to,
        ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
        ...(msg.headers ? { headers: msg.headers } : {}),
        ...(msg.idempotencyKey ? { idempotency_key: msg.idempotencyKey } : {}),
      });
      const ts = Math.floor(Date.now() / 1000);
      const signature = await signWebhookPayload(hmacSecret, ts, rawBody);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "user-agent": "Kumiro-Email/1.0",
        "x-kumiro-timestamp": String(ts),
        "x-kumiro-signature-256": signature,
      };
      if (msg.idempotencyKey) {
        headers["x-idempotency-key"] = msg.idempotencyKey;
      }
      if (optionalBearerToken) {
        headers.authorization = `Bearer ${optionalBearerToken}`;
      }

      try {
        const res = await fetcher(targetUrl, {
          method: "POST",
          redirect: "manual",
          headers,
          signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
          body: rawBody,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          const retryable = isRetryableHttpStatus(res.status);
          return {
            ok: false,
            code: `WEBHOOK_HTTP_${res.status}`,
            status: retryable ? 502 : res.status,
            message: `Email delivery webhook returned HTTP ${res.status}.`,
            retryable,
          };
        }
        const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        const messageId =
          typeof data?.messageId === "string"
            ? data.messageId
            : typeof data?.message_id === "string"
              ? data.message_id
              : typeof data?.id === "string"
                ? data.id
                : "";
        return {
          ok: true,
          provider: "webhook",
          messageId,
        };
      } catch {
        return {
          ok: false,
          code: "WEBHOOK_REQUEST_FAILED",
          status: 502,
          message: "Email delivery webhook request failed.",
          retryable: true,
        };
      }
    },
  };
}

/**
 * Resolves the active `EmailTransport` from Worker bindings.
 * Defaults to `"cloudflare"` (`env.EMAIL.send`). Fails closed with `503 EMAIL_PROVIDER_UNCONFIGURED`
 * whenever the mode is unsupported (including `"dry_run"` / `"disabled"`) or required bindings/keys
 * are missing.
 */
export async function resolveEmailTransport(
  env: EmailBindings,
  options?: ResolveEmailTransportOptions,
): Promise<ResolveEmailTransportResult> {
  const fetcher: typeof fetch = options?.fetcher ?? fetch;
  const deployed = isDeployedEnv(env.ENV);
  const rawMode =
    typeof env.SYSTEM_EMAIL_DELIVERY_MODE === "string"
      ? env.SYSTEM_EMAIL_DELIVERY_MODE.trim().toLowerCase()
      : "";
  const mode = rawMode.length > 0 ? rawMode : "cloudflare";

  if (mode !== "cloudflare" && mode !== "resend" && mode !== "webhook") {
    return {
      ok: false,
      code: "EMAIL_PROVIDER_UNCONFIGURED",
      status: 503,
      message: deployed
        ? "Email delivery mode must be cloudflare, resend, or webhook on deployed environments."
        : "Email delivery mode must be cloudflare, resend, or webhook.",
    };
  }

  const from = resolveEmailFrom(env);
  if (!from) {
    return {
      ok: false,
      code: "EMAIL_PROVIDER_UNCONFIGURED",
      status: 503,
      message: "System email sender address is invalid or unconfigured.",
    };
  }
  const fromDomain = emailDomainOf(from.email) || DEFAULT_EMAIL_FROM_DOMAIN;

  if (mode === "cloudflare") {
    if (!env.EMAIL || typeof env.EMAIL.send !== "function") {
      return {
        ok: false,
        code: "EMAIL_PROVIDER_UNCONFIGURED",
        status: 503,
        message: "Cloudflare Email Sending binding (EMAIL) is not configured.",
      };
    }
    return {
      ok: true,
      mode: "cloudflare",
      transport: createCloudflareTransport(env.EMAIL, from, fromDomain),
    };
  }

  if (mode === "resend") {
    const apiKey = typeof env.RESEND_API_KEY === "string" ? env.RESEND_API_KEY.trim() : "";
    if (!apiKey) {
      return {
        ok: false,
        code: "EMAIL_PROVIDER_UNCONFIGURED",
        status: 503,
        message: "RESEND_API_KEY is required in resend email delivery mode.",
      };
    }
    return {
      ok: true,
      mode: "resend",
      transport: createResendTransport(apiKey, from, fromDomain, fetcher),
    };
  }

  const webhookUrl =
    typeof env.SYSTEM_EMAIL_WEBHOOK_URL === "string" ? env.SYSTEM_EMAIL_WEBHOOK_URL.trim() : "";
  const webhookSecret =
    typeof env.SYSTEM_EMAIL_WEBHOOK_SECRET === "string"
      ? env.SYSTEM_EMAIL_WEBHOOK_SECRET.trim()
      : "";
  if (!webhookUrl || !webhookSecret) {
    return {
      ok: false,
      code: "EMAIL_PROVIDER_UNCONFIGURED",
      status: 503,
      message:
        "SYSTEM_EMAIL_WEBHOOK_URL and SYSTEM_EMAIL_WEBHOOK_SECRET are required in webhook delivery mode.",
    };
  }

  if (options?.skipDns) {
    const basic = assertSafeWebhookUrl(webhookUrl);
    if (!basic.ok) {
      return {
        ok: false,
        code: "UNSAFE_EMAIL_WEBHOOK_URL",
        status: 400,
        message: `Email webhook URL rejected (${basic.reason}).`,
      };
    }
    const bearer =
      typeof env.SYSTEM_EMAIL_WEBHOOK_TOKEN === "string"
        ? env.SYSTEM_EMAIL_WEBHOOK_TOKEN.trim()
        : "";
    return {
      ok: true,
      mode: "webhook",
      transport: createWebhookTransport(
        basic.url.toString(),
        null,
        0,
        webhookSecret,
        bearer,
        from,
        fromDomain,
        fetcher,
      ),
    };
  }

  const pinned = await resolveAndPinSafeEgressTarget(webhookUrl, fetcher, {
    requireDnsAnswer: true,
    signal: AbortSignal.timeout(DNS_PIN_TIMEOUT_MS),
  });
  if (!pinned.ok) {
    return {
      ok: false,
      code: "UNSAFE_EMAIL_WEBHOOK_URL",
      status: 400,
      message: `Email webhook URL rejected (${pinned.reason}).`,
    };
  }
  const bearer =
    typeof env.SYSTEM_EMAIL_WEBHOOK_TOKEN === "string" ? env.SYSTEM_EMAIL_WEBHOOK_TOKEN.trim() : "";
  return {
    ok: true,
    mode: "webhook",
    transport: createWebhookTransport(
      pinned.url.toString(),
      pinned.pinnedIps,
      Date.now(),
      webhookSecret,
      bearer,
      from,
      fromDomain,
      fetcher,
    ),
  };
}

/**
 * Validates that an email transport is configured whenever `EMAIL_OTP_ENABLED === "1"`
 * or `W8_SYSTEM_EMAILS_ENABLED === "1"`.
 */
export async function validateEnabledEmailTransport(
  env: EmailBindings,
  options?: ResolveEmailTransportOptions,
): Promise<
  | { ok: true; enabled: false }
  | { ok: true; enabled: true; mode: EmailProvider; transport: EmailTransport }
  | { ok: false; code: string; status: 400 | 503; message: string }
> {
  const enabled =
    isUltraFlagEnabled(env, "EMAIL_OTP_ENABLED") ||
    isUltraFlagEnabled(env, "W8_SYSTEM_EMAILS_ENABLED");
  if (!enabled) {
    return { ok: true, enabled: false };
  }
  const resolved = await resolveEmailTransport(env, options);
  if (!resolved.ok) return resolved;
  return { ok: true, enabled: true, mode: resolved.mode, transport: resolved.transport };
}
