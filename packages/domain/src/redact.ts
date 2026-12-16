const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g;
const TELEGRAM_TOKEN_RE = /(?:(?<=\bbot)|\b)\d{8,10}:[A-Za-z0-9_-]{35}\b/g;
const CF_ACCESS_HEADER_RE = /(CF-Access-Client-(?:Secret|Id)\s*[:=]\s*)([^\s,;'"`]+)/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const WHSEC_RE = /\bwhsec_[A-Za-z0-9+/=_-]{16,}\b/g;
const DODO_KEY_RE = /\bdodo_(?:live|test)_[A-Za-z0-9_-]{12,}\b/g;
const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;
const PROVIDER_KEY_RE =
  /\b(?:(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})\b/g;
const URI_CREDS_RE = /(:\/\/)([^/\s:@]+):([^/\s@]+)(@)/g;
const HUMAN_TOKEN_RE = /\bhum_[0-9a-f]{64}\b/gi;
const KUMIRO_TOKEN_RE = /\b(?:cses|csrf|inhsec|kmr_code|kmr_dev|pat|rk|ag)_[A-Za-z0-9_-]{24,}\b/g;
const HEX_64_RE = /\b[0-9a-f]{64}\b/gi;
const HEX_48_RE = /\b[0-9a-f]{48}\b/gi;
const PAYMENT_CARD_CANDIDATE_RE =
  /(?<![0-9A-Za-z_-]|\d[.:])(?:\d[ -]?){12,18}\d(?![0-9A-Za-z_-]|[.:]\d)/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return false;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum > 0 && sum % 10 === 0;
}

function redactPaymentCards(input: string): string {
  return input.replace(PAYMENT_CARD_CANDIDATE_RE, (candidate) => {
    if (candidate.includes(" ") && candidate.includes("-")) {
      return candidate;
    }
    const parts = candidate.split(/[ -]/);
    if (parts.length > 1 && parts.some((part) => part.length < 3 || part.length > 6)) {
      return candidate;
    }
    const digits = parts.join("");
    if (digits.length < 13 || digits.length > 19 || /^(\d)\1+$/.test(digits)) {
      return candidate;
    }
    if (digits.length === 13 && digits >= "1500000000000" && digits <= "2100000000000") {
      return candidate;
    }
    return passesLuhn(digits) ? "[REDACTED_CARD]" : candidate;
  });
}

/**
 * Redacts bearer tokens, JWTs, provider API/webhook keys, Slack/Telegram tokens, URI credentials,
 * Kumiro internal tokens, 64/48-char hex secrets, Luhn payment cards, GitHub PATs, PEM keys,
 * Cloudflare Access header values, and any explicit secret values.
 */
export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let output = redactPaymentCards(
    input
      .replace(PEM_BLOCK_RE, "[REDACTED_PRIVATE_KEY]")
      .replace(BEARER_RE, "$1 [REDACTED]")
      .replace(GITHUB_TOKEN_RE, "[REDACTED_GITHUB_TOKEN]")
      .replace(SLACK_TOKEN_RE, "[REDACTED_SLACK_TOKEN]")
      .replace(TELEGRAM_TOKEN_RE, "[REDACTED_TELEGRAM_TOKEN]")
      .replace(CF_ACCESS_HEADER_RE, "$1[REDACTED]")
      .replace(JWT_RE, "[REDACTED_JWT]")
      .replace(WHSEC_RE, "[REDACTED_SECRET]")
      .replace(DODO_KEY_RE, "[REDACTED_KEY]")
      .replace(AWS_KEY_RE, "[REDACTED_AWS_KEY]")
      .replace(PROVIDER_KEY_RE, "[REDACTED_KEY]")
      .replace(URI_CREDS_RE, "$1[REDACTED]:[REDACTED]$4")
      .replace(HUMAN_TOKEN_RE, "[REDACTED_TOKEN]")
      .replace(KUMIRO_TOKEN_RE, "[REDACTED_TOKEN]")
      .replace(HEX_64_RE, "[REDACTED_HEX64]")
      .replace(HEX_48_RE, "[REDACTED_HEX48]"),
  );

  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length < 6) {
      continue;
    }
    output = output.replace(new RegExp(escapeRegExp(trimmed), "g"), "[REDACTED]");
  }
  return output;
}
