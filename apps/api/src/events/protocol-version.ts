/**
 * V14 P1 (C6): Kumiro Agent Protocol version negotiation (pure helpers).
 *
 * Behind `KUMIRO_V14_PROTOCOL_NEGOTIATION` (default "0"). Not wired to any route yet.
 */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly number[] = [1];

export function isProtocolNegotiationEnabled(env: unknown): boolean {
  const value = (env as { KUMIRO_V14_PROTOCOL_NEGOTIATION?: unknown } | null | undefined)
    ?.KUMIRO_V14_PROTOCOL_NEGOTIATION;
  return value === "1" || value === "true";
}

/** Parses "1", "v1", "1,2" or "v1, v2" into unique positive integers; invalid tokens are dropped. */
export function parseProtocolVersions(raw: unknown): number[] {
  if (typeof raw !== "string") return [];
  const out = new Set<number>();
  for (const token of raw.split(",")) {
    const match = /^v?(\d{1,3})$/i.exec(token.trim());
    if (!match) continue;
    const n = Number(match[1]);
    if (n >= 1) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

export type NegotiationResult =
  | { ok: true; version: number }
  | { ok: false; reason: "no_common_version"; supported: readonly number[] };

/** Highest version both sides support. A client that offers nothing gets the server's highest. */
export function negotiateProtocolVersion(
  clientOffer: unknown,
  supported: readonly number[] = SUPPORTED_PROTOCOL_VERSIONS,
): NegotiationResult {
  const offered = parseProtocolVersions(clientOffer);
  if (offered.length === 0) {
    return { ok: true, version: Math.max(...supported) };
  }
  const common = offered.filter((v) => supported.includes(v));
  if (common.length === 0) return { ok: false, reason: "no_common_version", supported };
  return { ok: true, version: Math.max(...common) };
}

/** Extra Agent Card fields advertising Kumiro protocol versions; empty object when the flag is off. */
export function agentCardProtocolFields(env: unknown): {
  kumiroProtocol?: { versions: readonly number[]; preferred: number };
} {
  if (!isProtocolNegotiationEnabled(env)) return {};
  return {
    kumiroProtocol: {
      versions: SUPPORTED_PROTOCOL_VERSIONS,
      preferred: Math.max(...SUPPORTED_PROTOCOL_VERSIONS),
    },
  };
}

/**
 * Request gate for the `x-kumiro-protocol` header. Returns an error descriptor only when the flag is on,
 * the client offered versions, and none is supported; otherwise null (no header = server highest).
 */
export function protocolHeaderRejection(
  env: unknown,
  headerValue: string | null | undefined,
): { supported: readonly number[] } | null {
  if (!isProtocolNegotiationEnabled(env)) return null;
  if (!headerValue) return null;
  const result = negotiateProtocolVersion(headerValue);
  return result.ok ? null : { supported: result.supported };
}
