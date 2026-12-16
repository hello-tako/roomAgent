const PEM_BEGIN_MARKER = "-----BEGIN ";
const PEM_END_MARKER = "-----END ";
const PEM_BEGIN_HEAD_RE = /^-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/;
const PEM_END_HEAD_RE = /^-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/;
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

export function redactPemBlocks(input: string): string {
  const firstIdx = input.indexOf(PEM_BEGIN_MARKER);
  if (firstIdx === -1) return input;

  const parts: string[] = [];
  let copyFrom = 0;
  let cursor = firstIdx;

  let endScanPos = 0;
  let cachedEndIdx = -2;
  let cachedEndAfter = 0;

  let cachedLfBlank = -2;
  let cachedCrLfBlank = -2;

  const findValidEnd = (minPos: number): { idx: number; after: number } | null => {
    if (cachedEndIdx === -1) return null;
    if (cachedEndIdx >= minPos) {
      return { idx: cachedEndIdx, after: cachedEndAfter };
    }
    let pos = Math.max(endScanPos, minPos);
    while (pos < input.length) {
      const eIdx = input.indexOf(PEM_END_MARKER, pos);
      if (eIdx === -1) {
        endScanPos = input.length;
        cachedEndIdx = -1;
        return null;
      }
      const m = PEM_END_HEAD_RE.exec(input.slice(eIdx, eIdx + 64));
      if (m) {
        cachedEndIdx = eIdx;
        cachedEndAfter = eIdx + m[0].length;
        endScanPos = cachedEndAfter;
        return { idx: cachedEndIdx, after: cachedEndAfter };
      }
      pos = eIdx + PEM_END_MARKER.length;
    }
    endScanPos = input.length;
    cachedEndIdx = -1;
    return null;
  };

  const findNextBlankLine = (minPos: number): number => {
    if (cachedLfBlank !== -1 && cachedLfBlank < minPos) {
      cachedLfBlank = input.indexOf("\n\n", minPos);
    }
    if (cachedCrLfBlank !== -1 && cachedCrLfBlank < minPos) {
      cachedCrLfBlank = input.indexOf("\r\n\r\n", minPos);
    }
    if (cachedLfBlank === -1) return cachedCrLfBlank;
    if (cachedCrLfBlank === -1) return cachedLfBlank;
    return Math.min(cachedLfBlank, cachedCrLfBlank);
  };

  while (cursor < input.length) {
    const idx =
      cursor === firstIdx && copyFrom === 0 ? firstIdx : input.indexOf(PEM_BEGIN_MARKER, cursor);
    if (idx === -1) break;

    const beginMatch = PEM_BEGIN_HEAD_RE.exec(input.slice(idx, idx + 64));
    if (!beginMatch) {
      cursor = idx + PEM_BEGIN_MARKER.length;
      continue;
    }

    parts.push(input.slice(copyFrom, idx), "[REDACTED_PRIVATE_KEY]");
    const afterBegin = idx + beginMatch[0].length;
    const validEnd = findValidEnd(afterBegin);
    if (validEnd) {
      copyFrom = validEnd.after;
      cursor = validEnd.after;
    } else {
      const blankIdx = findNextBlankLine(afterBegin);
      if (blankIdx === -1) {
        copyFrom = input.length;
        break;
      }
      copyFrom = blankIdx;
      cursor = blankIdx + 2;
    }
  }

  if (parts.length === 0) return input;
  if (copyFrom < input.length) {
    parts.push(input.slice(copyFrom));
  }
  return parts.join("");
}

/**
 * Redacts bearer tokens, JWTs, provider API/webhook keys, Slack/Telegram tokens, URI credentials,
 * Kumiro internal tokens, 64/48-char hex secrets, Luhn payment cards, GitHub PATs, PEM keys,
 * Cloudflare Access header values, and any explicit secret values.
 */
export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let output = redactPaymentCards(
    redactPemBlocks(input)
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
