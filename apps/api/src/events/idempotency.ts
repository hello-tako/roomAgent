import { sha256Hex } from "@ai-company/domain";

/**
 * V14 P1 (C1): deterministic idempotency for inbound adapter events.
 *
 * Behind `KUMIRO_V14_EVENT_IDEMPOTENCY` (default "0"). When on, an inbound
 * adapter event that carries a caller-supplied message id (A2A `message.messageId`)
 * maps to a stable id, so a client retry of the same message returns the event it
 * already created instead of appending a duplicate.
 */
export function isEventIdempotencyEnabled(env: unknown): boolean {
  const value = (env as { KUMIRO_V14_EVENT_IDEMPOTENCY?: unknown } | null | undefined)
    ?.KUMIRO_V14_EVENT_IDEMPOTENCY;
  return value === "1" || value === "true";
}

const CLIENT_MESSAGE_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/** Returns the caller message id when it is safe to key on, else null (no dedupe). */
export function normalizeClientMessageId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return CLIENT_MESSAGE_ID.test(trimmed) ? trimmed : null;
}

/**
 * Stable id `${prefix}${hex}` from the scope parts. Parts are joined with a NUL
 * separator so ("ab","c") and ("a","bc") never collide.
 */
export async function deriveIdempotentId(
  prefix: string,
  parts: readonly string[],
  hexLength: number,
): Promise<string> {
  const digest = await sha256Hex(parts.join("\u0000"));
  return `${prefix}${digest.slice(0, Math.max(8, Math.min(64, hexLength)))}`;
}
