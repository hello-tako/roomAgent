import { describe, expect, it } from "vitest";
import { buildInboundEnvelope, inboundEventId } from "../src/events/inbound-envelope";
import {
  runAdapterConformance,
  runAdapterReplayConformance,
  type AdapterConformanceCase,
} from "./v14-c5-adapter-conformance";

const mapper: AdapterConformanceCase["map"] = (s) => ({
  orgId: "org_1",
  roomId: s.roomId ?? "room_1",
  actorId: "actor_1",
  kind: "message",
  text: s.text,
  clientEventId: s.clientEventId,
});

describe("V14 C5 adapter conformance", () => {
  it("a2a conforms", () =>
    runAdapterConformance({ source: "a2a", actorType: "employee", map: mapper }));
  it("acp conforms", () =>
    runAdapterConformance({ source: "acp", actorType: "employee", map: mapper }));
  it("webhook conforms", () =>
    runAdapterConformance({ source: "webhook", actorType: "bridge", map: mapper }));

  it("sources never collide on the same client event id", async () => {
    const mk = (source: "a2a" | "acp" | "webhook") =>
      inboundEventId(
        buildInboundEnvelope({
          source,
          orgId: "o",
          roomId: "r",
          actorType: "employee",
          actorId: "a",
          kind: "message",
          text: "t",
          clientEventId: "same-id-0001",
        }),
      );
    const ids = await Promise.all([mk("a2a"), mk("acp"), mk("webhook")]);
    expect(new Set(ids).size).toBe(3);
  });

  it.each([
    ["a2a", "employee"],
    ["acp", "employee"],
    ["webhook", "bridge"],
  ] as const)("%s replay/resume conforms", (source, actorType) =>
    runAdapterReplayConformance({ source, actorType, map: mapper }),
  );
});
