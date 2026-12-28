import { describe, expect, it } from "vitest";
import {
  INBOUND_MAX_TEXT,
  buildInboundEnvelope,
  evaluateInboundPolicy,
  inboundEventId,
  isUnifiedAdaptersEnabled,
} from "../src/events/inbound-envelope";

const base = {
  source: "a2a" as const,
  orgId: "org_1",
  roomId: "room_1",
  actorType: "employee" as const,
  actorId: "emp_1",
  kind: "message" as const,
  text: "  hello  ",
  clientEventId: "client-msg-0001",
};

describe("V14 C2 inbound envelope", () => {
  it("flag defaults off", () => {
    expect(isUnifiedAdaptersEnabled({})).toBe(false);
    expect(isUnifiedAdaptersEnabled({ KUMIRO_V14_UNIFIED_ADAPTERS: "0" })).toBe(false);
    expect(isUnifiedAdaptersEnabled({ KUMIRO_V14_UNIFIED_ADAPTERS: "1" })).toBe(true);
    expect(isUnifiedAdaptersEnabled(undefined)).toBe(false);
  });

  it("normalizes text and drops unsafe client ids", () => {
    const e = buildInboundEnvelope(base);
    expect(e.text).toBe("hello");
    expect(e.clientEventId).toBe("client-msg-0001");
    expect(buildInboundEnvelope({ ...base, clientEventId: "x y" }).clientEventId).toBeNull();
    expect(buildInboundEnvelope({ ...base, text: 5 }).text).toBe("");
  });

  it("applies one policy to all sources", () => {
    for (const source of ["a2a", "acp", "webhook"] as const) {
      expect(evaluateInboundPolicy(buildInboundEnvelope({ ...base, source }))).toEqual({
        ok: true,
      });
    }
    expect(evaluateInboundPolicy(buildInboundEnvelope({ ...base, text: " " }))).toEqual({
      ok: false,
      code: "EMPTY_TEXT",
    });
    expect(
      evaluateInboundPolicy(
        buildInboundEnvelope({ ...base, text: "a".repeat(INBOUND_MAX_TEXT + 1) }),
      ),
    ).toEqual({ ok: false, code: "TEXT_TOO_LONG" });
    expect(evaluateInboundPolicy(buildInboundEnvelope({ ...base, roomId: null }))).toEqual({
      ok: false,
      code: "ROOM_REQUIRED",
    });
    expect(evaluateInboundPolicy(buildInboundEnvelope({ ...base, actorId: "" }))).toEqual({
      ok: false,
      code: "MISSING_ACTOR",
    });
    expect(evaluateInboundPolicy(buildInboundEnvelope({ ...base, orgId: "" }))).toEqual({
      ok: false,
      code: "MISSING_ORG",
    });
  });

  it("cancel needs neither room nor text", () => {
    const e = buildInboundEnvelope({ ...base, kind: "cancel", roomId: null, text: undefined });
    expect(evaluateInboundPolicy(e)).toEqual({ ok: true });
  });

  it("event id is stable, scoped by source, null without client id", async () => {
    const a = await inboundEventId(buildInboundEnvelope(base));
    const b = await inboundEventId(buildInboundEnvelope(base));
    const c = await inboundEventId(buildInboundEnvelope({ ...base, source: "acp" }));
    expect(a).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(await inboundEventId(buildInboundEnvelope({ ...base, clientEventId: null }))).toBeNull();
  });
});
