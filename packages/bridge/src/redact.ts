import { Transform } from "node:stream";

const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const CF_ACCESS_HEADER_RE = /(CF-Access-Client-(?:Secret|Id)\s*[:=]\s*)([^\s,;'"`]+)/gi;
const HUMAN_TOKEN_RE = /\bhum_[0-9a-f]{64}\b/gi;
const HEX_64_RE = /\b[0-9a-f]{64}\b/gi;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Redacts bearer tokens, 64-char hex secrets, GitHub PATs, PEM keys,
 * Cloudflare Access header values, and any explicit secret values.
 */
export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let output = input
    .replace(PEM_BLOCK_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(BEARER_RE, "$1 [REDACTED]")
    .replace(GITHUB_TOKEN_RE, "[REDACTED_GITHUB_TOKEN]")
    .replace(CF_ACCESS_HEADER_RE, "$1[REDACTED]")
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

export function createRedactingTransform(extraSecrets: readonly string[] = []): Transform {
  let buffer = "";
  return new Transform({
    decodeStrings: false,
    transform(chunk: Buffer | string, _encoding, callback) {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      buffer += text;
      const lastNewline = buffer.lastIndexOf("\n");
      if (lastNewline >= 0) {
        const complete = buffer.slice(0, lastNewline + 1);
        buffer = buffer.slice(lastNewline + 1);
        callback(null, redactSecrets(complete, extraSecrets));
      } else if (buffer.length > 4096) {
        const flush = buffer;
        buffer = "";
        callback(null, redactSecrets(flush, extraSecrets));
      } else {
        callback();
      }
    },
    flush(callback) {
      if (buffer.length > 0) {
        const tail = buffer;
        buffer = "";
        callback(null, redactSecrets(tail, extraSecrets));
      } else {
        callback();
      }
    },
  });
}
