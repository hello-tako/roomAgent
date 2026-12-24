import { createId, isId, isUltraFlagEnabled } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { randomHex } from "./gateway-auth";
import { resolveHttpPrincipal } from "./http-principal";
import { gateDirectPush } from "./push-queue";
import { bumped } from "./platform-control";
import { markRoomTaintedFromExternalInboundIfEnabled } from "./v9-agent-firewall";
import { decryptOrgEnvelopeV2 } from "./v9-finops-kms-v2";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

export const CIRCUIT_BREAKER_THRESHOLD = 5;
const REPLAY_WINDOW_SECONDS = 300;
const MAX_INBOUND_BODY_BYTES = 65_536;
const OUTBOUND_TIMEOUT_MS = 5_000;
const DOH_TIMEOUT_MS = 2_000;
const OUTBOUND_CONCURRENCY = 4;

/** Stable reason used whenever a Worker lacks a real socket-pinning egress provider. */
export const WORKERS_SOCKET_PINNING_UNAVAILABLE = "WORKERS_SOCKET_PINNING_UNAVAILABLE";

/** A fetch function alone is not an egress capability; the provider must be explicit. */
export type TrustedEgressProvider = {
  kind: "trusted" | "test";
  fetcher: typeof fetch;
};

export function resolveTrustedEgressProvider(
  provider: TrustedEgressProvider | undefined,
): TrustedEgressProvider | { ok: false; reason: typeof WORKERS_SOCKET_PINNING_UNAVAILABLE } {
  if (!provider || typeof provider.fetcher !== "function") {
    return { ok: false, reason: WORKERS_SOCKET_PINNING_UNAVAILABLE };
  }
  return provider;
}

export class WebhookKeyMissingError extends Error {
  constructor() {
    super("WEBHOOK_ENCRYPTION_KEY_MISSING");
    this.name = "WebhookKeyMissingError";
  }
}

async function readBoundedRequestBody(req: Request, maxBytes: number): Promise<string | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null && declared.trim() !== "") {
    const n = Number(declared);
    if (!Number.isFinite(n) || n < 0 || n > maxBytes) return null;
  }
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function fetchWithTimeout(
  fetcher: typeof fetch,
  input: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const externalSignal = init.signal;
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  let fetchPromise: Promise<Response>;
  try {
    fetchPromise = fetcher(input, { ...init, signal: controller.signal });
  } catch (err) {
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    throw err;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  fetchPromise
    .then((res) => {
      if (timedOut) {
        res.body?.cancel().catch(() => {});
      }
    })
    .catch(() => {});
  try {
    return await Promise.race([
      fetchPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error("WEBHOOK_TIMEOUT"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

function isPrivateIpv4(octets: number[]): boolean {
  const [a, b, c] = octets;
  if (a === undefined || b === undefined || c === undefined) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking RFC 2544
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC 6598
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function parseStrictIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

const WILDCARD_IP_DNS_SUFFIXES = [".nip.io", ".sslip.io", ".xip.io", ".localtest.me", ".lvh.me"];

/** Canonicalize any IPv6 literal (including [0::1] or IPv4-mapped ::ffff:127.0.0.1) into 8 16-bit groups. */
function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw.replace(/^\[|\]$/g, "").toLowerCase();
  if (addr.includes("%")) addr = addr.split("%", 1)[0] ?? "";
  if (!addr.includes(":")) return null;
  const lastColon = addr.lastIndexOf(":");
  const tail = addr.slice(lastColon + 1);
  let ipv4Groups: number[] = [];
  if (tail.includes(".")) {
    const v4 = parseStrictIpv4(tail);
    if (!v4) return null;
    ipv4Groups = [((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0)];
    addr = addr.slice(0, lastColon);
    if (addr.endsWith(":")) addr += ":";
  }
  const parts = addr.split("::");
  if (parts.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const segs = side.split(":");
    const out: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };
  const left = parseSide(parts[0] ?? "");
  const right = parts.length === 2 ? parseSide(parts[1] ?? "") : [];
  if (!left || !right) return null;
  const total = left.length + right.length + ipv4Groups.length;
  if (parts.length === 1) {
    if (total !== 8) return null;
    return [...left, ...ipv4Groups];
  }
  if (total > 8) return null;
  return [...left, ...new Array<number>(8 - total).fill(0), ...right, ...ipv4Groups];
}

function isPrivateIpv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (
    groups.length !== 8 ||
    g0 === undefined ||
    g1 === undefined ||
    g2 === undefined ||
    g3 === undefined ||
    g6 === undefined ||
    g7 === undefined
  ) {
    return true;
  }
  const allZeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (allZeroPrefix && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
  if (allZeroPrefix && (g5 === 0xffff || g5 === 0)) {
    const mapped = [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
    if (isPrivateIpv4(mapped)) return true;
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const mapped = [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
    if (isPrivateIpv4(mapped)) return true;
  }
  if (g0 === 0x2002) return true; // 2002::/16 6to4 RFC 3056
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true; // 64:ff9b:1::/48 local NAT64
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // 2001:db8::/32 documentation
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

export function assertSafeWebhookUrl(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
  if (typeof rawUrl !== "string" || rawUrl.length < 10 || rawUrl.length > 2048) {
    return { ok: false, reason: "INVALID_URL" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "INVALID_URL" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "HTTPS_REQUIRED" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "CREDENTIALS_NOT_ALLOWED" };
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) {
    return { ok: false, reason: "INVALID_HOST" };
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa") ||
    host === "metadata.google.internal" ||
    WILDCARD_IP_DNS_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return { ok: false, reason: "SSRF_BLOCKED_HOST" };
  }
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return { ok: false, reason: "SSRF_BLOCKED_IP" };
  }
  if (/^0\d+\./.test(host) || /\.0\d+/.test(host)) {
    return { ok: false, reason: "SSRF_BLOCKED_IP" };
  }
  const ipv4 = parseStrictIpv4(host);
  if (ipv4) {
    if (isPrivateIpv4(ipv4)) {
      return { ok: false, reason: "SSRF_BLOCKED_PRIVATE_IP" };
    }
    return { ok: true, url: parsed };
  }
  if (host.startsWith("[") || host.includes(":")) {
    const groups = parseIpv6Groups(host);
    if (!groups || isPrivateIpv6(groups)) {
      return { ok: false, reason: "SSRF_BLOCKED_PRIVATE_IPV6" };
    }
    return { ok: true, url: parsed };
  }
  if (!host.includes(".")) {
    return { ok: false, reason: "SSRF_BLOCKED_SINGLE_LABEL" };
  }
  return { ok: true, url: parsed };
}

async function queryDohAnswers(
  host: string,
  rrType: "A" | "AAAA",
  dnsFetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<Array<{ type?: number; data?: string }>> {
  if (signal?.aborted) {
    return [];
  }
  try {
    const res = await fetchWithTimeout(
      dnsFetcher,
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${rrType}`,
      {
        headers: { accept: "application/dns-json" },
        redirect: "manual",
        ...(signal ? { signal } : {}),
      },
      DOH_TIMEOUT_MS,
    );
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      return [];
    }
    const json = (await res.json()) as { Answer?: Array<{ type?: number; data?: string }> };
    return json.Answer ?? [];
  } catch {
    return [];
  }
}

/** L1: Resolve DNS (A + AAAA) via DoH and reject private/loopback/link-local IPs after resolution. */
export async function resolveAndAssertSafeWebhookUrl(
  rawUrl: string,
  dnsFetcher: typeof fetch = fetch,
): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
  const basic = assertSafeWebhookUrl(rawUrl);
  if (!basic.ok) return basic;
  const host = basic.url.hostname.toLowerCase().replace(/\.$/, "");
  if (parseStrictIpv4(host) || host.startsWith("[") || host.includes(":")) {
    return basic;
  }
  const results = await Promise.all(
    (["A", "AAAA"] as const).map((rrType) => queryDohAnswers(host, rrType, dnsFetcher)),
  );
  for (const answers of results) {
    for (const ans of answers) {
      const ip = ans.data?.trim() ?? "";
      if (ans.type === 1) {
        const v4 = parseStrictIpv4(ip);
        if (v4 && isPrivateIpv4(v4)) {
          return { ok: false, reason: "SSRF_BLOCKED_RESOLVED_PRIVATE_IP" };
        }
      } else if (ans.type === 28) {
        const v6 = parseIpv6Groups(ip);
        if (v6 && isPrivateIpv6(v6)) {
          return { ok: false, reason: "SSRF_BLOCKED_RESOLVED_PRIVATE_IPV6" };
        }
      }
    }
  }
  return basic;
}

function canonicalizeIpForPin(ip: string): string | null {
  const trimmed = ip
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  const v4 = parseStrictIpv4(trimmed);
  if (v4) {
    return `v4:${v4.join(".")}`;
  }
  const v6 = parseIpv6Groups(trimmed);
  if (v6) {
    return `v6:${v6.map((g) => g.toString(16)).join(":")}`;
  }
  return null;
}

export class EgressDnsRebindError extends Error {
  readonly code: string;

  constructor(
    code = "SSRF_DNS_REBIND_DETECTED",
    message = "DNS rebinding or target host drift detected before outbound egress.",
  ) {
    super(message);
    this.name = "EgressDnsRebindError";
    this.code = code;
  }
}

/**
 * Layer 4 Zero-Trust Egress: Resolves A + AAAA records via DoH, rejects any private/loopback/
 * link-local/CGNAT/metadata/ULA/IPv4-mapped IP, and returns the pinned public IP set.
 */
export async function resolveAndPinSafeEgressTarget(
  rawUrl: string,
  dnsFetcher: typeof fetch = fetch,
  options?: { requireDnsAnswer?: boolean; signal?: AbortSignal },
): Promise<
  { ok: true; url: URL; hostname: string; pinnedIps: string[] } | { ok: false; reason: string }
> {
  const basic = assertSafeWebhookUrl(rawUrl);
  if (!basic.ok) return basic;
  const host = basic.url.hostname.toLowerCase().replace(/\.$/, "");
  const literalV4 = parseStrictIpv4(host);
  if (literalV4) {
    return {
      ok: true,
      url: basic.url,
      hostname: host,
      pinnedIps: [literalV4.join(".")],
    };
  }
  if (host.startsWith("[") || host.includes(":")) {
    return {
      ok: true,
      url: basic.url,
      hostname: host,
      pinnedIps: [host.replace(/^\[|\]$/g, "")],
    };
  }

  const pinnedIps: string[] = [];
  const seenCanonicalIps = new Set<string>();
  const results = await Promise.all(
    (["A", "AAAA"] as const).map(async (rrType) => ({
      rrType,
      answers: await queryDohAnswers(host, rrType, dnsFetcher, options?.signal),
    })),
  );
  for (const { rrType, answers } of results) {
    for (const ans of answers) {
      const ip = ans.data?.trim() ?? "";
      if (!ip) continue;
      if (ans.type === 1 || (ans.type === undefined && rrType === "A")) {
        const v4 = parseStrictIpv4(ip);
        if (v4) {
          if (isPrivateIpv4(v4)) {
            return { ok: false, reason: "SSRF_BLOCKED_RESOLVED_PRIVATE_IP" };
          }
          const normalized = v4.join(".");
          const key = `v4:${normalized}`;
          if (!seenCanonicalIps.has(key)) {
            seenCanonicalIps.add(key);
            pinnedIps.push(normalized);
          }
        }
      } else if (ans.type === 28 || (ans.type === undefined && rrType === "AAAA")) {
        const v6 = parseIpv6Groups(ip);
        if (v6) {
          if (isPrivateIpv6(v6)) {
            return { ok: false, reason: "SSRF_BLOCKED_RESOLVED_PRIVATE_IPV6" };
          }
          const key = `v6:${v6.map((g) => g.toString(16)).join(":")}`;
          if (!seenCanonicalIps.has(key)) {
            seenCanonicalIps.add(key);
            pinnedIps.push(ip.replace(/^\[|\]$/g, "").toLowerCase());
          }
        }
      }
    }
  }

  if (options?.requireDnsAnswer === true && pinnedIps.length === 0) {
    return { ok: false, reason: "SSRF_DNS_UNRESOLVED" };
  }

  return {
    ok: true,
    url: basic.url,
    hostname: host,
    pinnedIps,
  };
}

/** Verifies immediately before outbound send that DNS has not rebound to a private or non-pinned IP. */
export async function verifyNoDnsRebindBeforeSend(
  rawUrl: string,
  pinnedIps: readonly string[],
  dnsFetcher: typeof fetch = fetch,
  options?: { requireDnsAnswer?: boolean },
): Promise<{ ok: true; pinnedIps: string[] } | { ok: false; reason: string }> {
  const second = await resolveAndPinSafeEgressTarget(rawUrl, dnsFetcher, options);
  if (!second.ok) {
    if (
      pinnedIps.length > 0 &&
      (second.reason === "SSRF_BLOCKED_RESOLVED_PRIVATE_IP" ||
        second.reason === "SSRF_BLOCKED_RESOLVED_PRIVATE_IPV6" ||
        second.reason === "SSRF_DNS_UNRESOLVED")
    ) {
      return { ok: false, reason: "SSRF_DNS_REBIND_DETECTED" };
    }
    return second;
  }

  if (pinnedIps.length > 0) {
    if (second.pinnedIps.length === 0) {
      return { ok: false, reason: "SSRF_DNS_REBIND_DETECTED" };
    }
    const allowed = new Set(
      pinnedIps.map((ip) => canonicalizeIpForPin(ip)).filter((key): key is string => key !== null),
    );
    for (const candidate of second.pinnedIps) {
      const key = canonicalizeIpForPin(candidate);
      if (!key || !allowed.has(key)) {
        return { ok: false, reason: "SSRF_DNS_REBIND_DETECTED" };
      }
    }
  }

  return {
    ok: true,
    pinnedIps: second.pinnedIps.length > 0 ? second.pinnedIps : [...pinnedIps],
  };
}

/**
 * Wraps an outbound fetcher with pre-send DNS-rebinding verification and strict hostname + IP-set
 * validation without leaking internal metadata headers to external endpoints.
 *
 * Note: this validates a caller-supplied fetch boundary only. Cloudflare Workers `fetch` lacks
 * socket-level IP pinning; callers must not use this wrapper as proof that a Worker request is
 * pinned. Worker production egress is therefore fail-closed in dispatchOrgWebhooks below until a
 * real proxy/binding contract is supplied.
 */
export function createIpPinnedFetch(
  fetcher: typeof fetch,
  expectedHost: string,
  pinnedIps: readonly string[],
  dnsReverifier?: typeof fetch,
): typeof fetch {
  const normalizedExpectedHost = expectedHost.trim().toLowerCase().replace(/\.$/, "");
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawTargetUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let parsed: URL;
    try {
      parsed = new URL(rawTargetUrl);
    } catch {
      throw new EgressDnsRebindError("INVALID_URL", "Invalid outbound URL.");
    }
    const actualHost = parsed.hostname.toLowerCase().replace(/\.$/, "");
    if (actualHost !== normalizedExpectedHost) {
      throw new EgressDnsRebindError(
        "SSRF_DNS_REBIND_DETECTED",
        "Outbound request hostname drifted from pinned host.",
      );
    }
    if (pinnedIps.length === 0) {
      throw new EgressDnsRebindError(
        "SSRF_DNS_UNRESOLVED",
        "Outbound IP pinning requires at least one resolved public IP address.",
      );
    }
    if (dnsReverifier) {
      const recheck = await verifyNoDnsRebindBeforeSend(rawTargetUrl, pinnedIps, dnsReverifier, {
        requireDnsAnswer: true,
      });
      if (!recheck.ok) {
        throw new EgressDnsRebindError(recheck.reason);
      }
    }
    return fetcher(input, init);
  };
}

// L3: Optional AES-GCM encryption at rest for webhook signing_secret using WEBHOOK_ENCRYPTION_KEY.
async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function toB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function fromB64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function protectSigningSecret(env: Env, plaintext: string): Promise<string> {
  const rawEnv = (env ?? {}) as unknown as Record<string, unknown>;
  const rawKey = rawEnv.WEBHOOK_ENCRYPTION_KEY;
  const keyMaterial = typeof rawKey === "string" ? rawKey.trim() : "";
  if (keyMaterial.length < 16) {
    const isUntouchedLegacyVitestHarness =
      rawEnv.BOOTSTRAP_LOCAL_HARNESS === "vitest" &&
      rawKey === undefined &&
      !Object.prototype.hasOwnProperty.call(rawEnv, "WEBHOOK_ENCRYPTION_KEY") &&
      !("WEBHOOK_ENCRYPTION_KEY" in rawEnv) &&
      !rawEnv.ENV &&
      !isUltraFlagEnabled(rawEnv, "W1_SECURITY_HARDENING_ENABLED");
    if (!isUntouchedLegacyVitestHarness) {
      throw new WebhookKeyMissingError();
    }
    return plaintext;
  }
  const key = await deriveAesKey(keyMaterial);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  return `enc:v1:${toB64(iv)}:${toB64(new Uint8Array(ct))}`;
}

export async function revealSigningSecret(env: Env, stored: string): Promise<string> {
  if (stored === "shredded:v2" || stored.startsWith("shredded:")) {
    throw new Error("KMS_ORG_CRYPTO_SHREDDED");
  }
  if (stored.startsWith("enc:v") && !stored.startsWith("enc:v1:")) {
    throw new Error("UNSUPPORTED_ENVELOPE_VERSION");
  }
  if (!stored.startsWith("enc:v1:")) return stored;
  const rawKey = (env as Env & { WEBHOOK_ENCRYPTION_KEY?: string }).WEBHOOK_ENCRYPTION_KEY;
  const keyMaterial = typeof rawKey === "string" ? rawKey.trim() : "";
  if (keyMaterial.length < 16) {
    throw new WebhookKeyMissingError();
  }
  const [, , ivB64, ctB64] = stored.split(":");
  if (!ivB64 || !ctB64) throw new Error("WEBHOOK_SECRET_CORRUPT");
  const key = await deriveAesKey(keyMaterial);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64(ivB64) as BufferSource },
    key,
    fromB64(ctB64) as BufferSource,
  );
  return new TextDecoder().decode(pt);
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signWebhookPayload(
  secret: string,
  timestampSec: number,
  rawBody: string,
): Promise<string> {
  const mac = await hmacSha256Hex(secret, `${timestampSec}.${rawBody}`);
  return `t=${timestampSec},v1=${mac}`;
}

export async function verifyWebhookSignature(
  secret: string,
  signatureHeader: string | undefined,
  rawBody: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!signatureHeader) return false;
  let tsPart: string | null = null;
  let v1Part: string | null = null;
  for (const part of signatureHeader.split(",")) {
    const [k, v] = part.trim().split("=", 2);
    if (k === "t" && v) tsPart = v;
    if (k === "v1" && v) v1Part = v;
  }
  if (!tsPart || !v1Part || !/^\d{10,12}$/.test(tsPart) || !/^[0-9a-f]{64}$/i.test(v1Part)) {
    return false;
  }
  const ts = Number(tsPart);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > REPLAY_WINDOW_SECONDS) {
    return false;
  }
  const expected = await hmacSha256Hex(secret, `${ts}.${rawBody}`);
  return timingSafeEqualHex(expected, v1Part.toLowerCase());
}

export async function dispatchOrgWebhooks(
  env: Env,
  orgId: string,
  eventType: string,
  eventId: string,
  payload: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
  timeoutMs: number = OUTBOUND_TIMEOUT_MS,
  egressProvider?: TrustedEgressProvider,
): Promise<{ attempted: number; delivered: number; failed: number; blocked: number }> {
  const rows = await env.DB.prepare(
    `SELECT id, org_id, url, signing_secret, events_json, consecutive_failures
     FROM webhook_endpoints
     WHERE org_id = ? AND status = 'active'
     LIMIT 25`,
  )
    .bind(orgId)
    .all<{
      id: string;
      org_id: string;
      url: string;
      signing_secret: string;
      events_json: string;
      consecutive_failures: number;
    }>();

  const rawBody = JSON.stringify({
    id: eventId,
    type: eventType,
    org_id: orgId,
    occurred_at: new Date().toISOString(),
    data: payload,
  });

  const matching = rows.results.filter((endpoint) => {
    try {
      const parsed: unknown = JSON.parse(endpoint.events_json);
      if (!Array.isArray(parsed)) return false;
      const subscribed = parsed.filter((item): item is string => typeof item === "string");
      return subscribed.includes("*") || subscribed.includes(eventType);
    } catch {
      return false;
    }
  });

  let attempted = 0;
  let delivered = 0;
  let failed = 0;
  let blocked = 0;
  let cursor = 0;

  const worker = async () => {
    while (cursor < matching.length) {
      const endpoint = matching[cursor++];
      if (!endpoint) break;
      const outcome = await gateDirectPush(
        env,
        orgId,
        typeof payload.room_id === "string" ? payload.room_id : null,
        "org_webhook",
        endpoint.id,
        eventId,
        eventType,
        payload,
        fetcher,
        timeoutMs,
        undefined,
        egressProvider,
      );
      if (outcome) {
        if (outcome === "delivered") {
          attempted++;
          delivered++;
        } else blocked++;
        continue;
      }
      attempted += 1;
      const deliveryId = createId("whd");
      const nowIso = new Date().toISOString();
      const egress = resolveTrustedEgressProvider(egressProvider);
      if ("ok" in egress) {
        blocked += 1;
        await env.DB.prepare(
          `INSERT INTO webhook_deliveries
             (id, org_id, endpoint_id, event_id, event_type, status, last_error, created_at)
           VALUES (?, ?, ?, ?, ?, 'blocked_ssrf', ?, ?)`,
        )
          .bind(deliveryId, orgId, endpoint.id, eventId, eventType, egress.reason, nowIso)
          .run();
        continue;
      }
      const urlCheck = await resolveAndAssertSafeWebhookUrl(endpoint.url, fetcher);
      if (!urlCheck.ok) {
        blocked += 1;
        await env.DB.prepare(
          `INSERT INTO webhook_deliveries
             (id, org_id, endpoint_id, event_id, event_type, status, last_error, created_at)
           VALUES (?, ?, ?, ?, ?, 'blocked_ssrf', ?, ?)`,
        )
          .bind(deliveryId, orgId, endpoint.id, eventId, eventType, urlCheck.reason, nowIso)
          .run();
        continue;
      }

      let httpStatus: number | null = null;
      let errorMsg: string | null = null;
      let ok = false;

      try {
        const ts = Math.floor(Date.now() / 1000);
        const endpointOrgId = endpoint.org_id || orgId;
        const plainSecret = endpoint.signing_secret.startsWith("enc:v2:")
          ? await decryptOrgEnvelopeV2(env, endpointOrgId, endpoint.signing_secret)
          : await revealSigningSecret(env, endpoint.signing_secret);
        const sig = await signWebhookPayload(plainSecret, ts, rawBody);
        const res = await fetchWithTimeout(
          egress.fetcher,
          urlCheck.url.toString(),
          {
            method: "POST",
            redirect: "manual",
            headers: {
              "content-type": "application/json",
              "user-agent": "Kumiro-Webhooks/1.0",
              "x-kumiro-event": eventType,
              "x-kumiro-delivery": deliveryId,
              "x-kumiro-signature-256": sig,
            },
            body: rawBody,
          },
          timeoutMs,
        );
        httpStatus = res.status;
        if (res.status >= 200 && res.status < 300) {
          ok = true;
        } else {
          errorMsg = `HTTP_${res.status}`;
        }
      } catch (err) {
        errorMsg = err instanceof Error ? err.message.slice(0, 200) : "NETWORK_ERROR";
      }

      if (ok) {
        delivered += 1;
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO webhook_deliveries
               (id, org_id, endpoint_id, event_id, event_type, status, last_http_status, delivered_at, created_at)
             VALUES (?, ?, ?, ?, ?, 'delivered', ?, ?, ?)`,
          ).bind(deliveryId, orgId, endpoint.id, eventId, eventType, httpStatus, nowIso, nowIso),
          env.DB.prepare(
            `UPDATE webhook_endpoints SET consecutive_failures = 0, updated_at = ? WHERE org_id = ? AND id = ?`,
          ).bind(nowIso, orgId, endpoint.id),
        ]);
      } else {
        failed += 1;
        const nextFailures = endpoint.consecutive_failures + 1;
        const nextStatus =
          nextFailures >= CIRCUIT_BREAKER_THRESHOLD ? "disabled_circuit" : "active";
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO webhook_deliveries
               (id, org_id, endpoint_id, event_id, event_type, status, last_http_status, last_error, created_at)
             VALUES (?, ?, ?, ?, ?, 'failed', ?, ?, ?)`,
          ).bind(deliveryId, orgId, endpoint.id, eventId, eventType, httpStatus, errorMsg, nowIso),
          env.DB.prepare(
            `UPDATE webhook_endpoints
             SET consecutive_failures = ?, status = ?, updated_at = ?
             WHERE org_id = ? AND id = ?`,
          ).bind(nextFailures, nextStatus, nowIso, orgId, endpoint.id),
        ]);
      }
    }
  };

  const poolSize = Math.min(OUTBOUND_CONCURRENCY, matching.length);
  if (poolSize > 0) {
    await Promise.all(Array.from({ length: poolSize }, () => worker()));
  }

  return { attempted, delivered, failed, blocked };
}

export async function requireHumanManager(
  c: Ctx,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  const requestId = c.get("requestId");
  if (!isId(orgId, "org")) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Organization was not found.",
            request_id: requestId,
          },
        },
        404,
      ),
    };
  }
  const auth = c.req.header("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const cookieHeader = c.req.header("cookie");
  if (auth.trim() ? !/^hum_[0-9a-f]{64}$/.test(token) : !cookieHeader) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Human session is required.",
            request_id: requestId,
          },
        },
        401,
      ),
    };
  }
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    token ? auth : undefined,
    undefined,
    "organization.policy.manage",
    {
      cookieHeader,
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId) {
    if (principal.reason === "CSRF_INVALID") {
      return {
        ok: false,
        response: c.json(
          {
            error: {
              code: "CSRF_INVALID",
              message: "Valid CSRF double-submit token is required.",
              request_id: requestId,
            },
          },
          403,
        ),
      };
    }
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Human session is not valid.",
            request_id: requestId,
          },
        },
        401,
      ),
    };
  }
  const authz = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: "human",
    actorId: principal.actorId,
    action: "organization.policy.manage",
    resourceType: "organization",
    resourceId: orgId,
  });
  if (authz.decision !== "ALLOW") {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: authz.reason,
            message: "Manager permission is required.",
            request_id: requestId,
          },
        },
        403,
      ),
    };
  }
  return { ok: true, orgId, userId: principal.actorId };
}

export function registerWebhookRoutes(app: ApiApp): void {
  app.post("/orgs/:orgId/webhooks", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const requestId = c.get("requestId");

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid JSON body.", request_id: requestId } },
        400,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Invalid webhook body.", request_id: requestId },
        },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
    const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
    const check = assertSafeWebhookUrl(rawUrl);
    if (!check.ok) {
      return c.json(
        {
          error: {
            code: check.reason,
            message: "Webhook URL was rejected by security policy.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const description =
      typeof rec.description === "string" ? rec.description.trim().slice(0, 200) : "";
    const events =
      Array.isArray(rec.events) &&
      rec.events.length > 0 &&
      rec.events.every((e) => typeof e === "string" && e.length > 0 && e.length <= 64)
        ? [...new Set(rec.events as string[])]
        : ["*"];

    const id = createId("whk");
    const signingSecret = `whsec_${randomHex(24)}`;
    let storedSecret: string;
    try {
      storedSecret = await protectSigningSecret(c.env, signingSecret);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return c.json(
          {
            error: {
              code: "WEBHOOK_ENCRYPTION_KEY_MISSING",
              message: "Webhook encryption key is not configured.",
              request_id: requestId,
            },
          },
          503,
        );
      }
      throw err;
    }
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO webhook_endpoints
         (id, org_id, url, description, signing_secret, events_json, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    )
      .bind(
        id,
        actor.orgId,
        check.url.toString(),
        description,
        storedSecret,
        JSON.stringify(events),
        actor.userId,
        now,
        now,
      )
      .run();

    c.header("cache-control", "no-store");
    return c.json(
      {
        id,
        url: check.url.toString(),
        description,
        events,
        signing_secret: signingSecret,
        status: "active",
        created_at: now,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/webhooks", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;

    const rows = await c.env.DB.prepare(
      `SELECT id, url, description, events_json, status, consecutive_failures, created_at, updated_at
       FROM webhook_endpoints
       WHERE org_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
    )
      .bind(actor.orgId)
      .all<{
        id: string;
        url: string;
        description: string;
        events_json: string;
        status: string;
        consecutive_failures: number;
        created_at: string;
        updated_at: string;
      }>();

    return c.json({
      webhooks: rows.results.map((r) => ({
        id: r.id,
        url: r.url,
        description: r.description,
        events: JSON.parse(r.events_json) as string[],
        status: r.status,
        consecutive_failures: r.consecutive_failures,
        created_at: r.created_at,
        updated_at: r.updated_at,
      })),
    });
  });

  app.delete("/orgs/:orgId/webhooks/:hookId", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const requestId = c.get("requestId");
    const hookId = c.req.param("hookId");
    if (!isId(hookId, "whk")) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Webhook was not found.", request_id: requestId } },
        404,
      );
    }
    const res = await c.env.DB.prepare(`DELETE FROM webhook_endpoints WHERE org_id = ? AND id = ?`)
      .bind(actor.orgId, hookId)
      .run();
    if (res.meta.changes !== 1) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Webhook was not found.", request_id: requestId } },
        404,
      );
    }
    return c.json({ id: hookId, deleted: true });
  });

  app.post("/orgs/:orgId/inbound-hooks", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const requestId = c.get("requestId");

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid JSON body.", request_id: requestId } },
        400,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Invalid inbound hook body.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
    const roomId = typeof rec.room_id === "string" ? rec.room_id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim().slice(0, 80) : "Inbound Hook";
    const targetAction = rec.target_action === "task.create" ? "task.create" : "room.message";

    if (!isId(roomId, "room")) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Valid room_id is required.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const room = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM rooms WHERE org_id = ? AND id = ? AND status = 'active'`,
    )
      .bind(actor.orgId, roomId)
      .first();
    if (!room) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Room was not found.", request_id: requestId } },
        404,
      );
    }

    const id = createId("inh");
    const signingSecret = `inhsec_${randomHex(24)}`;
    let storedSecret: string;
    try {
      storedSecret = await protectSigningSecret(c.env, signingSecret);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return c.json(
          {
            error: {
              code: "WEBHOOK_ENCRYPTION_KEY_MISSING",
              message: "Webhook encryption key is not configured.",
              request_id: requestId,
            },
          },
          503,
        );
      }
      throw err;
    }
    const now = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO inbound_webhook_hooks
         (id, org_id, room_id, name, signing_secret, target_action, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    )
      .bind(id, actor.orgId, roomId, name, storedSecret, targetAction, actor.userId, now)
      .run();

    c.header("cache-control", "no-store");
    return c.json(
      {
        id,
        room_id: roomId,
        name,
        target_action: targetAction,
        signing_secret: signingSecret,
        ingest_path: `/v1/hooks/${id}`,
        created_at: now,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/inbound-hooks", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;

    const rows = await c.env.DB.prepare(
      `SELECT id, room_id, name, target_action, status, created_at
       FROM inbound_webhook_hooks
       WHERE org_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
    )
      .bind(actor.orgId)
      .all<{
        id: string;
        room_id: string;
        name: string;
        target_action: string;
        status: string;
        created_at: string;
      }>();

    return c.json({ inbound_hooks: rows.results });
  });

  app.delete("/orgs/:orgId/inbound-hooks/:hookId", async (c) => {
    const actor = await requireHumanManager(c);
    if (!actor.ok) return actor.response;
    const requestId = c.get("requestId");
    const hookId = c.req.param("hookId");
    if (!isId(hookId, "inh")) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Inbound hook was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }
    const res = await c.env.DB.prepare(
      `DELETE FROM inbound_webhook_hooks WHERE org_id = ? AND id = ?`,
    )
      .bind(actor.orgId, hookId)
      .run();
    if (res.meta.changes !== 1) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Inbound hook was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }
    return c.json({ id: hookId, deleted: true });
  });

  app.post("/v1/hooks/:hookId", async (c) => {
    const requestId = c.get("requestId");
    const hookId = c.req.param("hookId");
    if (!isId(hookId, "inh")) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Inbound hook was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    const hook = await c.env.DB.prepare(
      `SELECT id, org_id, room_id, name, signing_secret, target_action, status, created_by
       FROM inbound_webhook_hooks
       WHERE id = ? AND status = 'active'`,
    )
      .bind(hookId)
      .first<{
        id: string;
        org_id: string;
        room_id: string;
        name: string;
        signing_secret: string;
        target_action: "room.message" | "task.create";
        status: string;
        created_by: string;
      }>();
    if (!hook) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Inbound hook was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    let rawBody: string | null;
    try {
      rawBody = await readBoundedRequestBody(c.req.raw, MAX_INBOUND_BODY_BYTES);
    } catch {
      rawBody = null;
    }
    if (rawBody === null) {
      return c.json(
        {
          error: {
            code: "PAYLOAD_TOO_LARGE",
            message: "Payload exceeds 64 KiB.",
            request_id: requestId,
          },
        },
        413,
      );
    }

    // L2: Per-hook rate limit before heavy signature/dispatch work.
    if (await bumped(c.env.DB, `inh:hook:${hook.id}`, 60, 1)) {
      c.header("retry-after", "60");
      return c.json(
        {
          error: {
            code: "RATE_LIMITED",
            message: "Inbound hook rate limit exceeded.",
            request_id: requestId,
          },
        },
        429,
      );
    }

    const sigHeader = c.req.header("x-kumiro-signature-256");
    let plainSecret: string;
    try {
      plainSecret = hook.signing_secret.startsWith("enc:v2:")
        ? await decryptOrgEnvelopeV2(c.env, hook.org_id, hook.signing_secret)
        : await revealSigningSecret(c.env, hook.signing_secret);
    } catch (err) {
      if (err instanceof WebhookKeyMissingError) {
        return c.json(
          {
            error: {
              code: "WEBHOOK_ENCRYPTION_KEY_MISSING",
              message: "Webhook encryption key is not configured.",
              request_id: requestId,
            },
          },
          503,
        );
      }
      return c.json(
        {
          error: {
            code: "WEBHOOK_SECRET_UNAVAILABLE",
            message: "Webhook signing secret could not be decrypted.",
            request_id: requestId,
          },
        },
        503,
      );
    }
    const verified = await verifyWebhookSignature(plainSecret, sigHeader, rawBody);
    if (!verified) {
      return c.json(
        {
          error: {
            code: "SIGNATURE_INVALID",
            message: "Webhook signature verification failed.",
            request_id: requestId,
          },
        },
        401,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Invalid JSON payload.", request_id: requestId },
        },
        400,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Expected JSON object.", request_id: requestId },
        },
        400,
      );
    }
    const payload = parsed as Record<string, unknown>;
    // L2: Derive deterministic idempotency key from verified v1 signature when x-idempotency-key is absent.
    const v1Match = /v1=([0-9a-f]{64})/i.exec(sigHeader ?? "");
    const sigKey = v1Match?.[1] ? v1Match[1].slice(0, 32).toLowerCase() : randomHex(8);
    const idempotencyKey = `inh_${hook.id.slice(-12)}_${sigKey}`;

    if (hook.target_action === "task.create") {
      const title = typeof payload.title === "string" ? payload.title.trim().slice(0, 120) : "";
      const objective =
        typeof payload.objective === "string" ? payload.objective.trim().slice(0, 2000) : "";
      if (!title || !objective) {
        return c.json(
          {
            error: {
              code: "INVALID_INPUT",
              message: "title and objective are required for task.create hooks.",
              request_id: requestId,
            },
          },
          400,
        );
      }
      const res = await c.env.TASK.getByName(`tasks:${hook.org_id}`).execute({
        orgId: hook.org_id,
        actorType: "human",
        actorId: hook.created_by,
        idempotencyKey,
        command: "create",
        taskId: null,
        assigneeId: null,
        title,
        objective,
        roomId: hook.room_id,
        dependsOn: [],
      });
      if (res.decision !== "ALLOW") {
        return c.json(
          {
            error: {
              code: res.reason,
              message: "Task creation was rejected.",
              request_id: requestId,
            },
          },
          403,
        );
      }
      const activeRoom = await c.env.DB.prepare(
        `SELECT 1 AS ok FROM rooms WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(hook.org_id, hook.room_id)
        .first<{ ok: number }>();
      if (activeRoom?.ok) {
        await markRoomTaintedFromExternalInboundIfEnabled(c.env, {
          orgId: hook.org_id,
          roomId: hook.room_id,
          sourceKind: "inbound_webhook",
          sourceRef: `inbound_hook:${hook.id}:${idempotencyKey}`,
        });
      }
      return c.json(
        { ok: true, action: "task.create", task_id: res.taskId, state: res.state },
        201,
      );
    }

    const text =
      typeof payload.text === "string"
        ? payload.text.trim()
        : typeof payload.body === "string"
          ? payload.body.trim()
          : "";
    if (!text || text.length > 2000) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "text (1..2000 chars) is required for room.message hooks.",
            request_id: requestId,
          },
        },
        400,
      );
    }
    const posted = await c.env.ROOM.getByName(
      `room:${hook.org_id}:${hook.room_id}`,
    ).postInboundWebhookMessage({
      orgId: hook.org_id,
      roomId: hook.room_id,
      hookId: hook.id,
      hookName: hook.name,
      createdBy: hook.created_by,
      body: `[${hook.name}] ${text}`.slice(0, 2000),
      messagePrefix: `[${hook.name}] `,
      idempotencyKey,
    });
    if (posted.decision !== "ALLOW" || !posted.event) {
      return c.json(
        {
          error: {
            code: posted.reason,
            message: "Room message was rejected.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    const activeRoom = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM rooms WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(hook.org_id, hook.room_id)
      .first<{ ok: number }>();
    if (activeRoom?.ok) {
      await markRoomTaintedFromExternalInboundIfEnabled(c.env, {
        orgId: hook.org_id,
        roomId: hook.room_id,
        sourceKind: "inbound_webhook",
        sourceRef: `inbound_hook:${hook.id}:${idempotencyKey}`,
      });
    }
    return c.json(
      { ok: true, action: "room.message", seq: posted.event.seq, event_id: posted.event.event_id },
      201,
    );
  });
}
