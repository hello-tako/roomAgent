// V14 F2 piece 1: stateless room-scoped tokens (HMAC-SHA256), pure helpers.
// Not wired into any route yet. Gate: KUMIRO_V14_ROOM_TOKENS === "1".

export type RoomTokenClaims = {
  room: string;
  sub: string;
  scopes: string[];
  exp: number; // unix seconds
};

const PREFIX = "kmr_rs_";
const MAX_TTL_SECONDS = 24 * 3600;

export function isRoomTokensEnabled(env: { KUMIRO_V14_ROOM_TOKENS?: string }): boolean {
  return env.KUMIRO_V14_ROOM_TOKENS === "1";
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signRoomToken(
  secret: string,
  claims: RoomTokenClaims,
  nowSeconds: number,
): Promise<string> {
  if (!secret) throw new Error("secret required");
  if (claims.exp <= nowSeconds || claims.exp - nowSeconds > MAX_TTL_SECONDS) {
    throw new Error("invalid ttl");
  }
  const body = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret),
    new TextEncoder().encode(body),
  );
  return `${PREFIX}${body}.${b64url(new Uint8Array(sig))}`;
}

export async function verifyRoomToken(
  secret: string,
  token: string,
  expected: { room: string; scope?: string },
  nowSeconds: number,
): Promise<RoomTokenClaims | null> {
  if (!secret || !token.startsWith(PREFIX)) return null;
  const [body, sig, extra] = token.slice(PREFIX.length).split(".");
  if (!body || !sig || extra !== undefined) return null;
  const sigBytes = fromB64url(sig);
  if (!sigBytes) return null;
  const ok = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    sigBytes,
    new TextEncoder().encode(body),
  );
  if (!ok) return null;
  const raw = fromB64url(body);
  if (!raw) return null;
  let claims: RoomTokenClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(raw)) as RoomTokenClaims;
  } catch {
    return null;
  }
  if (
    typeof claims.room !== "string" ||
    typeof claims.sub !== "string" ||
    !Array.isArray(claims.scopes) ||
    typeof claims.exp !== "number"
  )
    return null;
  if (claims.exp <= nowSeconds) return null;
  if (claims.room !== expected.room) return null;
  if (expected.scope && !claims.scopes.includes(expected.scope)) return null;
  return claims;
}

export type RoomTokenGateResult =
  | { decision: "SKIP" }
  | { decision: "ALLOW"; claims: RoomTokenClaims }
  | { decision: "DENY"; reason: "ROOM_TOKEN_INVALID" };

/**
 * Exported hook for gateway-auth (V14 F2 piece 2). Returns SKIP when the flag is off,
 * the secret is missing, or the bearer is not a room-scoped token, so existing auth
 * paths are untouched. Not yet called by any route.
 */
export async function gateRoomScopedBearer(
  env: { KUMIRO_V14_ROOM_TOKENS?: string; KUMIRO_ROOM_TOKEN_SECRET?: string },
  authorization: string | undefined,
  expected: { room: string; scope?: string },
  nowSeconds: number,
): Promise<RoomTokenGateResult> {
  if (!isRoomTokensEnabled(env) || !env.KUMIRO_ROOM_TOKEN_SECRET) return { decision: "SKIP" };
  const raw = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!raw.startsWith(PREFIX)) return { decision: "SKIP" };
  const claims = await verifyRoomToken(env.KUMIRO_ROOM_TOKEN_SECRET, raw, expected, nowSeconds);
  return claims
    ? { decision: "ALLOW", claims }
    : { decision: "DENY", reason: "ROOM_TOKEN_INVALID" };
}
