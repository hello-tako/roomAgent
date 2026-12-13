const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const CF_ACCESS_HEADER_RE = /(CF-Access-Client-(?:Secret|Id)\s*[:=]\s*)([^\s,;'"`]+)/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const WHSEC_RE = /\bwhsec_[A-Za-z0-9+/=_-]{16,}\b/g;
const DODO_KEY_RE = /\bdodo_(?:live|test)_[A-Za-z0-9_-]{12,}\b/g;
const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;
const PROVIDER_KEY_RE =
  /\b(?:(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})\b/g;
const URI_CREDS_RE = /(:\/\/)([^/\s:@]+):([^/\s@]+)(@)/g;
const HUMAN_TOKEN_RE = /\bhum_[0-9a-f]{64}\b/gi;
const HEX_64_RE = /\b[0-9a-f]{64}\b/gi;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redacts bearer tokens, JWTs, provider API/webhook keys, URI credentials, 64-char hex secrets,
 * GitHub PATs, PEM keys, Cloudflare Access header values, and any explicit secret values.
 */
export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let output = input
    .replace(PEM_BLOCK_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(BEARER_RE, "$1 [REDACTED]")
    .replace(GITHUB_TOKEN_RE, "[REDACTED_GITHUB_TOKEN]")
    .replace(CF_ACCESS_HEADER_RE, "$1[REDACTED]")
    .replace(JWT_RE, "[REDACTED_JWT]")
    .replace(WHSEC_RE, "[REDACTED_SECRET]")
    .replace(DODO_KEY_RE, "[REDACTED_KEY]")
    .replace(AWS_KEY_RE, "[REDACTED_AWS_KEY]")
    .replace(PROVIDER_KEY_RE, "[REDACTED_KEY]")
    .replace(URI_CREDS_RE, "$1[REDACTED]:[REDACTED]$4")
    .replace(HUMAN_TOKEN_RE, "[REDACTED_TOKEN]")
    .replace(HEX_64_RE, "[REDACTED_HEX64]");

  for (const secret of extraSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length < 6) {
      continue;
    }
    output = output.replace(new RegExp(escapeRegExp(trimmed), "g"), "[REDACTED]");
  }
  return output;
}
