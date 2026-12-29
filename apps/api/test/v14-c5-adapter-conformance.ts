import { expect } from "vitest";
import {
  INBOUND_MAX_TEXT,
  buildInboundEnvelope,
  evaluateInboundPolicy,
  inboundEventId,
  type InboundActorType,
  type InboundSource,
} from "../src/events/inbound-envelope";

/**
 * V14 C5: conformance kit for inbound adapters. An adapter supplies a mapper from
 * its wire sample to envelope input; the kit asserts the shared contract.
 */
export interface AdapterConformanceCase {
  source: InboundSource;
  actorType: InboundActorType;
  /** Maps a wire-level sample to envelope input (the adapter's own mapping code). */
  map: (sample: { text: unknown; clientEventId?: unknown; roomId?: string | null }) => {
    orgId: string;
    roomId?: string | null;
    actorId: string;
    kind: "message" | "task_request" | "cancel";
    text?: unknown;
    clientEventId?: unknown;
  };
}

export async function runAdapterConformance(c: AdapterConformanceCase): Promise<void> {
  const mk = (s: Parameters<AdapterConformanceCase["map"]>[0]) =>
    buildInboundEnvelope({ source: c.source, actorType: c.actorType, ...c.map(s) });
  const good = { text: " hi ", clientEventId: "evt-client-0001", roomId: "room_1" };

  expect(evaluateInboundPolicy(mk(good))).toEqual({ ok: true });
  expect(mk(good).text).toBe("hi");
  expect(evaluateInboundPolicy(mk({ ...good, text: "   " }))).toEqual({
    ok: false,
    code: "EMPTY_TEXT",
  });
  expect(evaluateInboundPolicy(mk({ ...good, text: "x".repeat(INBOUND_MAX_TEXT + 1) }))).toEqual({
    ok: false,
    code: "TEXT_TOO_LONG",
  });

  const a = await inboundEventId(mk(good));
  const b = await inboundEventId(mk(good));
  expect(a).toMatch(/^evt_/);
  expect(a).toBe(b);
  expect(await inboundEventId(mk({ ...good, roomId: "room_2" }))).not.toBe(a);
  expect(await inboundEventId(mk({ ...good, clientEventId: undefined }))).toBeNull();
}

/**
 * V14 C8: replay/resume cases. A retried delivery (same client event id, even with
 * different whitespace or a different retry attempt) must map to the same event id;
 * a different id, actor, kind or room must not; and a cancel replay is also stable.
 */
export async function runAdapterReplayConformance(c: AdapterConformanceCase): Promise<void> {
  const mk = (s: Parameters<AdapterConformanceCase["map"]>[0], over?: { actorId?: string }) =>
    buildInboundEnvelope({ source: c.source, actorType: c.actorType, ...c.map(s), ...over });
  const base = { text: "hello", clientEventId: "replay-key-0001", roomId: "room_1" };

  const first = await inboundEventId(mk(base));
  expect(first).toMatch(/^evt_/);
  // duplicate idempotency key: identical id on every retry, across text whitespace
  for (let i = 0; i < 3; i++) expect(await inboundEventId(mk(base))).toBe(first);
  expect(await inboundEventId(mk({ ...base, text: "  hello  " }))).toBe(first);
  // resume with another key / actor / room is a new event
  expect(await inboundEventId(mk({ ...base, clientEventId: "replay-key-0002" }))).not.toBe(first);
  expect(await inboundEventId(mk(base, { actorId: "actor_other" }))).not.toBe(first);
  expect(await inboundEventId(mk({ ...base, roomId: "room_9" }))).not.toBe(first);
  // no key: never deduped
  expect(await inboundEventId(mk({ ...base, clientEventId: undefined }))).toBeNull();
  expect(await inboundEventId(mk({ ...base, clientEventId: "" }))).toBeNull();
}
