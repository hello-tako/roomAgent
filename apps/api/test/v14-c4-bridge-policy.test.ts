import { describe, expect, it } from "vitest";
import {
  buildInboundEnvelope,
  evaluateInboundPolicy,
  isUnifiedAdaptersEnabled,
} from "../src/events/inbound-envelope";

describe("V14 C4 bridge inbound policy mapping", () => {
  const base = {
    source: "webhook" as const,
    orgId: "org_1",
    roomId: "room_1",
    actorType: "bridge" as const,
    actorId: "brg_1",
    kind: "message" as const,
    clientEventId: "tg:1:42",
  };

  it("accepts a normal bridge message", () => {
    expect(evaluateInboundPolicy(buildInboundEnvelope({ ...base, text: "hi" }))).toEqual({
      ok: true,
    });
  });

  it("rejects empty text and missing room", () => {
    expect(evaluateInboundPolicy(buildInboundEnvelope({ ...base, text: "  " }))).toEqual({
      ok: false,
      code: "EMPTY_TEXT",
    });
    expect(
      evaluateInboundPolicy(buildInboundEnvelope({ ...base, roomId: null, text: "hi" })),
    ).toEqual({ ok: false, code: "ROOM_REQUIRED" });
  });

  it("flag defaults off", () => {
    expect(isUnifiedAdaptersEnabled({})).toBe(false);
    expect(isUnifiedAdaptersEnabled({ KUMIRO_V14_UNIFIED_ADAPTERS: "1" })).toBe(true);
  });
});
