import { isIP } from "node:net";
import { request } from "node:https";
import { lookup } from "node:dns/promises";

function blocked(ip: string) {
  if (isIP(ip) === 6) return !/^[23][a-f0-9]{3}:/.test(ip) || /^(2001:|2002:)/.test(ip);
  const [a, b = 0] = ip.split(".").map(Number);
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
export function validateWebhookUrl(raw: string) {
  const u = new URL(raw),
    h = u.hostname.replace(/^\[|\]$|\.$/g, "");
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.hash ||
    (!isIP(h) && (!h.includes(".") || /\.(localhost|local|internal|home\.arpa)$/.test(h))) ||
    (isIP(h) && blocked(h))
  )
    throw new Error("WEBHOOK_BLOCKED");
  return u;
}
// Use the validated address for the TLS connection, retaining the original hostname for SNI.
export async function postSigned(
  url: URL,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
) {
  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true });
  if (!addresses.length || addresses.some((a) => blocked(a.address)))
    throw new Error("WEBHOOK_BLOCKED");
  const { address, family } = addresses[0]!;
  await new Promise<void>((resolve, reject) => {
    const req = request(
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
