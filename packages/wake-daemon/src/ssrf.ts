import { isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { lookup } from "node:dns/promises";

const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function normalizeHost(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$|\.$/g, "");
}

function decodeMappedIpv4(ip6: string): string | null {
  const lower = ip6.toLowerCase();
  if (!lower.startsWith("::ffff:")) return null;
  const rest = lower.slice("::ffff:".length);
  if (isIP(rest) === 4) return rest;
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
  if (!hexMatch) return null;
  const hi = Number.parseInt(hexMatch[1]!, 16);
  const lo = Number.parseInt(hexMatch[2]!, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isLoopbackHostname(host: string): boolean {
  const h = normalizeHost(host);
  if (h === "localhost" || h === "::1") return true;
  const mapped = decodeMappedIpv4(h);
  if (mapped) return mapped.startsWith("127.");
  return isIP(h) === 4 && h.startsWith("127.");
}

function isBlockedIpv6(normalized: string): boolean {
  const mapped = decodeMappedIpv4(normalized);
  if (mapped) return blocked(mapped);
  const parts = normalized.split(":");
  const firstRaw = parts[0] ?? "";
  if (!/^[0-9a-f]{1,4}$/.test(firstRaw)) return true;
  const first = Number.parseInt(firstRaw, 16);
  // Only allow global unicast 2000::/3 (0x2000..0x3fff).
  if (first < 0x2000 || first > 0x3fff) return true;
  // Block 6to4 (2002::/16).
  if (first === 0x2002) return true;
  if (first === 0x2001) {
    const secondRaw = parts[1] ?? "";
    const second = /^[0-9a-f]{1,4}$/.test(secondRaw) ? Number.parseInt(secondRaw, 16) : 0;
    // Block Teredo (2001:0::/32), Benchmarking (2001:2::/48), ORCHID (2001:10::/28),
    // ORCHIDv2 (2001:20::/28), and Documentation (2001:db8::/32).
    if (
      second === 0x0000 ||
      second === 0x0002 ||
      (second >= 0x0010 && second <= 0x002f) ||
      second === 0x0db8
    ) {
      return true;
    }
  }
  return false;
}

function blocked(ip: string): boolean {
  const normalized = normalizeHost(ip);
  if (isIP(normalized) === 6) {
    return isBlockedIpv6(normalized);
  }
  const [a, b = 0] = normalized.split(".").map(Number);
  return (
    !a ||
    a >= 224 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 100 && b >= 64 && b < 128) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

export function validateWebhookUrl(raw: string): URL {
  const u = new URL(raw);
  const h = normalizeHost(u.hostname);
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.hash ||
    (!isIP(h) && (!h.includes(".") || /\.(localhost|local|internal|home\.arpa)$/.test(h))) ||
    (isIP(h) && blocked(h))
  ) {
    throw new Error("WEBHOOK_BLOCKED");
  }
  return u;
}

export function validateLlmBaseUrl(raw: string, allowLoopbackHttp = false): URL {
  const u = new URL(raw);
  const h = normalizeHost(u.hostname);
  if (u.username || u.password || u.hash) {
    throw new Error("LLM_URL_BLOCKED");
  }
  const loopback = isLoopbackHostname(h);
  if (loopback) {
    if (!allowLoopbackHttp) throw new Error("LLM_URL_BLOCKED");
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("LLM_URL_BLOCKED");
    return u;
  }
  if (
    u.protocol !== "https:" ||
    (!isIP(h) && (!h.includes(".") || /\.(localhost|local|internal|home\.arpa)$/.test(h))) ||
    (isIP(h) && blocked(h))
  ) {
    throw new Error("LLM_URL_BLOCKED");
  }
  return u;
}

// Use the validated address for the TLS connection, retaining the original hostname for SNI.
export async function postSigned(
  url: URL,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<void> {
  const addresses = await lookup(normalizeHost(url.hostname), { all: true });
  if (!addresses.length || addresses.some((a) => blocked(a.address))) {
    throw new Error("WEBHOOK_BLOCKED");
  }
  const { address, family } = addresses[0]!;
  await new Promise<void>((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        agent: false,
        method: "POST",
        headers,
        signal,
        family,
        lookup: (_host, _options, done) => done(null, address, family),
      },
      (res) => {
        res.resume();
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new Error("WEBHOOK_FAILED"));
      },
    );
    req.on("error", reject).end(body);
  });
}

export async function postPinnedJson(
  url: URL,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  options?: { allowLoopback?: boolean; maxBytes?: number },
): Promise<{ status: number; text: string }> {
  const allowLoopback = options?.allowLoopback === true;
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  // Defense-in-depth: always re-validate protocol, userinfo, hash, host suffix, and literal IPs.
  const validated = validateLlmBaseUrl(url.toString(), allowLoopback);
  const host = normalizeHost(validated.hostname);
  const loopbackHost = isLoopbackHostname(host);
  const addresses = await lookup(host, { all: true });
  if (!addresses.length) throw new Error("LLM_URL_BLOCKED");
  if (loopbackHost) {
    if (!allowLoopback || addresses.some((a) => !isLoopbackHostname(a.address))) {
      throw new Error("LLM_URL_BLOCKED");
    }
  } else if (addresses.some((a) => blocked(a.address))) {
    throw new Error("LLM_URL_BLOCKED");
  }
  const { address, family } = addresses[0]!;
  const transport = validated.protocol === "http:" ? httpRequest : httpsRequest;
  return await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = transport(
      validated,
      {
        agent: false,
        method: "POST",
        headers,
        signal,
        family,
        lookup: (_host, _options, done) => done(null, address, family),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new Error("LLM_REDIRECT_BLOCKED"));
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let settled = false;
        res.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > maxBytes) {
            settled = true;
            res.destroy();
            reject(new Error("LLM_RESPONSE_TOO_LARGE"));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({ status, text: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
      },
    );
    req.on("error", reject).end(body);
  });
}
