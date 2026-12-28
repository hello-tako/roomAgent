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
