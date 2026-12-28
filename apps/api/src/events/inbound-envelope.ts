import { deriveIdempotentId, normalizeClientMessageId } from "./idempotency";

/**
 * V14 P1 (C2): one normalized envelope + pure policy check for inbound adapter
 * events (A2A, ACP, webhook/chat-bridge). Adapters map their wire format to an
 * envelope, then share one policy decision and one deterministic event id.
 *
 * Behind `KUMIRO_V14_UNIFIED_ADAPTERS` (default "0"). This module is pure; wiring
 * adapters to it is done per adapter in later slices.
 */
export function isUnifiedAdaptersEnabled(env: unknown): boolean {
  const value = (env as { KUMIRO_V14_UNIFIED_ADAPTERS?: unknown } | null | undefined)
    ?.KUMIRO_V14_UNIFIED_ADAPTERS;
  return value === "1" || value === "true";
}

export type InboundSource = "a2a" | "acp" | "webhook";
export type InboundActorType = "employee" | "human" | "bridge" | "service";
export type InboundKind = "message" | "task_request" | "cancel";

export const INBOUND_MAX_TEXT = 8000;

export interface InboundEnvelope {
  source: InboundSource;
  orgId: string;
  roomId: string | null;
  actorType: InboundActorType;
  actorId: string;
  kind: InboundKind;
  text: string;
  clientEventId: string | null;
}

export type InboundDecision =
  | { ok: true }
  | {
      ok: false;
      code: "MISSING_ACTOR" | "MISSING_ORG" | "ROOM_REQUIRED" | "EMPTY_TEXT" | "TEXT_TOO_LONG";
    };

export function buildInboundEnvelope(input: {
  source: InboundSource;
  orgId: string;
  roomId?: string | null;
  actorType: InboundActorType;
  actorId: string;
  kind: InboundKind;
  text?: unknown;
  clientEventId?: unknown;
}): InboundEnvelope {
  return {
    source: input.source,
    orgId: input.orgId,
    roomId: input.roomId ?? null,
    actorType: input.actorType,
    actorId: input.actorId,
    kind: input.kind,
    text: typeof input.text === "string" ? input.text.trim() : "",
    clientEventId: normalizeClientMessageId(input.clientEventId),
  };
}

/** Same rules for every adapter; `cancel` needs no text. */
export function evaluateInboundPolicy(envelope: InboundEnvelope): InboundDecision {
  if (!envelope.orgId) return { ok: false, code: "MISSING_ORG" };
  if (!envelope.actorId) return { ok: false, code: "MISSING_ACTOR" };
  if (envelope.kind !== "cancel" && !envelope.roomId) return { ok: false, code: "ROOM_REQUIRED" };
  if (envelope.kind === "cancel") return { ok: true };
  if (envelope.text.length === 0) return { ok: false, code: "EMPTY_TEXT" };
  if (envelope.text.length > INBOUND_MAX_TEXT) return { ok: false, code: "TEXT_TOO_LONG" };
  return { ok: true };
}

/**
 * Stable event id for an envelope with a client event id; null when the caller sent
 * none (no dedupe). The source is part of the scope so adapters never collide.
 */
export async function inboundEventId(envelope: InboundEnvelope): Promise<string | null> {
  if (!envelope.clientEventId) return null;
  return deriveIdempotentId(
    "evt_",
    [
      envelope.orgId,
      envelope.source,
      envelope.actorType,
      envelope.actorId,
      envelope.roomId ?? "",
      envelope.kind,
      envelope.clientEventId,
    ],
    32,
  );
}
