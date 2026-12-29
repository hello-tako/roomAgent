import { describe, expect, it } from "vitest";
import {
  allow,
  alreadyMember,
  clientTaskCommand,
  deny,
  isMcpWakeEventType,
  parseData,
  tenantMismatch,
} from "../../../durable-objects/room/src/room-helpers";

describe("room-helpers", () => {
  it("maps client task commands", () => {
    expect(clientTaskCommand("task.ack")).toBe("ack");
    expect(clientTaskCommand("task.start")).toBe("start");
    expect(clientTaskCommand("task.submit")).toBe("submit");
    expect(clientTaskCommand("task.other")).toBeNull();
  });
  it("builds decisions", () => {
    expect(deny("X", 3)).toEqual({ decision: "DENY", reason: "X", seq: 3 });
    expect(allow(4)).toEqual({ decision: "ALLOW", reason: "ALLOWED", seq: 4 });
  });
  it("allowlists MCP wake event types", () => {
    expect(isMcpWakeEventType("task.created")).toBe(true);
    expect(isMcpWakeEventType("message.created")).toBe(false);
  });
  it("parseData keeps scalars and options only", () => {
    expect(parseData('{"a":"x","b":1,"c":null,"d":{"z":1},"options":[1]}')).toEqual({
      a: "x",
      b: 1,
      c: null,
      options: [1],
    });
    expect(parseData("[1]")).toEqual({});
    expect(parseData("null")).toEqual({});
  });
  it("classifies errors", () => {
    expect(alreadyMember(new Error("x room_memberships.org_id y"))).toBe(true);
    expect(alreadyMember("nope")).toBe(false);
    expect(tenantMismatch(new Error("TENANT_MISMATCH"))).toBe(true);
    expect(tenantMismatch(new Error("other"))).toBe(false);
  });
});
