import { sameSecret } from "@ai-company/domain";

const WHSEC_PREFIX = "whsec_";
const MIN_SECRET_BYTES = 16;
const GENERATED_SECRET_BYTES = 32;
const DEFAULT_TOLERANCE_SECONDS = 300;
const MAX_SIGNATURE_PARTS = 16;
const STANDARD_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const UNIX_SECONDS_RE = /^\d{1,15}$/;

const textEncoder = new TextEncoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/**
 * Generates a 256-bit Standard Webhooks signing secret formatted as `whsec_<base64>`.
 */
export function generateStandardWebhookSecret(): string {
  const bytes = new Uint8Array(GENERATED_SECRET_BYTES);
  crypto.getRandomValues(bytes);
  return `${WHSEC_PREFIX}${bytesToBase64(bytes)}`;
}

/**
 * Strips an optional `whsec_` prefix, strictly validates canonical standard base64,
 * and ensures the decoded key is at least 16 bytes.
 */
export function decodeStandardWebhookSecret(secret: string): Uint8Array {
  if (typeof secret !== "string") {
    throw new Error("INVALID_WEBHOOK_SECRET");
  }
  const encoded = secret.startsWith(WHSEC_PREFIX) ? secret.slice(WHSEC_PREFIX.length) : secret;
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !STANDARD_BASE64_RE.test(encoded)) {
    throw new Error("INVALID_WEBHOOK_SECRET_BASE64");
  }
  let binary: string;
  try {
    binary = atob(encoded);
  } catch {
    throw new Error("INVALID_WEBHOOK_SECRET_BASE64");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  if (bytesToBase64(bytes) !== encoded) {
    throw new Error("INVALID_WEBHOOK_SECRET_BASE64");
  }
  if (bytes.byteLength < MIN_SECRET_BYTES) {
    throw new Error("WEBHOOK_SECRET_TOO_SHORT");
  }
  return bytes;
}

/**
 * Signs a payload per the Standard Webhooks specification:
 * `v1,${base64(HMAC-SHA256(keyBytes, "${msgId}.${timestampSec}.${rawBody}"))}`.
 */
export async function signStandardWebhook(
  secret: string,
  msgId: string,
  timestampSec: number,
  rawBody: string,
): Promise<string> {
  if (typeof msgId !== "string" || msgId.length === 0) {
    throw new Error("INVALID_WEBHOOK_MSG_ID");
  }
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0) {
    throw new Error("INVALID_WEBHOOK_TIMESTAMP");
  }
  if (typeof rawBody !== "string") {
    throw new Error("INVALID_WEBHOOK_BODY");
  }
  const keyBytes = decodeStandardWebhookSecret(secret);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedContent = textEncoder.encode(`${msgId}.${timestampSec}.${rawBody}`);
  const signature = await crypto.subtle.sign("HMAC", key, signedContent as BufferSource);
  return `v1,${bytesToBase64(new Uint8Array(signature))}`;
}

/**
 * Verifies a Standard Webhooks `webhook-signature` header using constant-time comparison
 * across space-separated `v1,<base64>` entries and enforces the replay timestamp window.
 */
export async function verifyStandardWebhook(
  secret: string,
  msgId: string,
  timestampHeader: string,
  signatureHeader: string,
  rawBody: string,
  toleranceSec = DEFAULT_TOLERANCE_SECONDS,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (
    typeof secret !== "string" ||
    typeof msgId !== "string" ||
    msgId.length === 0 ||
    typeof timestampHeader !== "string" ||
    typeof signatureHeader !== "string" ||
    typeof rawBody !== "string" ||
    !Number.isFinite(toleranceSec) ||
    toleranceSec < 0 ||
    !Number.isFinite(nowSec)
  ) {
    return false;
  }
  const trimmedTs = timestampHeader.trim();
  if (!UNIX_SECONDS_RE.test(trimmedTs)) {
    return false;
  }
  const timestampSec = Number(trimmedTs);
  if (!Number.isSafeInteger(timestampSec)) {
    return false;
  }
  if (Math.abs(nowSec - timestampSec) > toleranceSec) {
    return false;
  }
  const trimmedSig = signatureHeader.trim();
  if (trimmedSig.length === 0) {
    return false;
  }
  const parts = trimmedSig.split(/\s+/);
  if (parts.length > MAX_SIGNATURE_PARTS) {
    return false;
  }
  let expected: string;
  try {
    expected = await signStandardWebhook(secret, msgId, timestampSec, rawBody);
  } catch {
    return false;
  }
  let matched = false;
  for (const part of parts) {
    if (part.startsWith("v1,") && sameSecret(part, expected)) {
      matched = true;
    }
  }
  return matched;
}
