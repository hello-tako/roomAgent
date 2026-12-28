import { describe, expect, it } from "vitest";
import {
  isProtocolNegotiationEnabled,
  negotiateProtocolVersion,
  parseProtocolVersions,
} from "../src/events/protocol-version";

describe("V14 C6 protocol version negotiation", () => {
  it("flag is off by default", () => {
    expect(isProtocolNegotiationEnabled({})).toBe(false);
    expect(isProtocolNegotiationEnabled(undefined)).toBe(false);
    expect(isProtocolNegotiationEnabled({ KUMIRO_V14_PROTOCOL_NEGOTIATION: "0" })).toBe(false);
    expect(isProtocolNegotiationEnabled({ KUMIRO_V14_PROTOCOL_NEGOTIATION: "1" })).toBe(true);
  });
  it("parses offers and drops junk", () => {
    expect(parseProtocolVersions("v2, 1,1,x,0,9999")).toEqual([1, 2]);
    expect(parseProtocolVersions(5)).toEqual([]);
  });
  it("picks highest common version", () => {
    expect(negotiateProtocolVersion("1,2", [1, 2, 3])).toEqual({ ok: true, version: 2 });
    expect(negotiateProtocolVersion("v1")).toEqual({ ok: true, version: 1 });
  });
  it("defaults to server highest with no offer", () => {
    expect(negotiateProtocolVersion(undefined, [1, 2])).toEqual({ ok: true, version: 2 });
  });
  it("rejects when nothing in common", () => {
    expect(negotiateProtocolVersion("7")).toEqual({
      ok: false,
      reason: "no_common_version",
      supported: [1],
    });
  });
});
