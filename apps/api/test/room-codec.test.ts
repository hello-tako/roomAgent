import { describe, expect, it } from "vitest";
import {
  parseTypingFrame,
  w3Base64ToUint8,
  w3IsSurrogateSplit,
  w3Uint8ToBase64,
} from "../../../durable-objects/room/src/room-codec";

describe("room-codec", () => {
  it("parses typing frames", () => {
    expect(parseTypingFrame("nope")).toBeUndefined();
    expect(parseTypingFrame('{"type":"chat"}')).toBeUndefined();
    expect(parseTypingFrame('{"type":"typing","is_typing":true}')).toEqual({ isTyping: true });
    expect(parseTypingFrame('{"type":"typing","data":{"is_typing":false}}')).toEqual({
      isTyping: false,
    });
    expect(parseTypingFrame('{"type":"typing","v":2,"is_typing":true}')).toBeNull();
    expect(parseTypingFrame('{"type":"typing"}')).toBeNull();
  });
  it("round-trips base64 incl. large buffers", () => {
    const bytes = new Uint8Array(20000).map((_, i) => i % 251);
    expect(w3Base64ToUint8(w3Uint8ToBase64(bytes))).toEqual(bytes);
  });
  it("detects surrogate splits", () => {
    const t = "a\u{1F600}b";
    expect(w3IsSurrogateSplit(t, 2)).toBe(true);
    expect(w3IsSurrogateSplit(t, 1)).toBe(false);
    expect(w3IsSurrogateSplit(t, 0)).toBe(false);
  });
});
