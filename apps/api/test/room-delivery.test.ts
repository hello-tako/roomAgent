import { describe, expect, it } from "vitest";
import {
  DELIVERY_RANK,
  MODE_PRIORITY,
  VALID_DELIVERY_MODES,
  asDeliveryMode,
} from "../../../durable-objects/room/src/room-delivery";

describe("room-delivery", () => {
  it("ranks delivery statuses monotonically", () => {
    expect(DELIVERY_RANK.delivered).toBeLessThan(DELIVERY_RANK.seen);
    expect(DELIVERY_RANK.seen).toBeLessThan(DELIVERY_RANK.working);
    expect(DELIVERY_RANK.working).toBeLessThan(DELIVERY_RANK.done);
    expect(DELIVERY_RANK.done).toBe(DELIVERY_RANK.failed);
  });
  it("coerces unknown modes to stream", () => {
    expect(asDeliveryMode("bridge")).toBe("bridge");
    expect(asDeliveryMode("nope")).toBe("stream");
    expect(asDeliveryMode(undefined)).toBe("stream");
    expect(VALID_DELIVERY_MODES.size).toBe(5);
  });
  it("prefers hosted_runner over push over bridge over stream", () => {
    expect(MODE_PRIORITY.hosted_runner).toBeLessThan(MODE_PRIORITY.push);
    expect(MODE_PRIORITY.push).toBeLessThan(MODE_PRIORITY.bridge);
    expect(MODE_PRIORITY.bridge).toBeLessThan(MODE_PRIORITY.stream);
    expect(MODE_PRIORITY.manual).toBe(99);
  });
});
