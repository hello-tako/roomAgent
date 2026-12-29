import { describe, expect, it } from "vitest";
import {
  isHumanSessionId,
  readAttachment,
  readHumanAttachment,
  readSocketAttachment,
} from "../../../durable-objects/room/src/room-socket";

const ws = (value: unknown) => ({ deserializeAttachment: () => value }) as unknown as WebSocket;
const hex = "a".repeat(64);

describe("room-socket", () => {
  it("rejects malformed attachments", () => {
    expect(readSocketAttachment(ws(null))).toBeNull();
    expect(readSocketAttachment(ws({ authenticated: "yes", authDeadlineAt: 1 }))).toBeNull();
    expect(readSocketAttachment(ws({ authenticated: true, authDeadlineAt: Infinity }))).toBeNull();
  });
  it("keeps only valid optional fields", () => {
    const a = readSocketAttachment(
      ws({
        authenticated: false,
        authDeadlineAt: 5,
        expiresAt: "x",
        employeeId: 3,
        actorType: "bot",
      }),
    );
    expect(a).toEqual({ authenticated: false, authDeadlineAt: 5 });
  });
  it("accepts human session ids", () => {
    expect(isHumanSessionId(hex)).toBe(true);
    expect(isHumanSessionId("nope")).toBe(false);
    expect(isHumanSessionId(5)).toBe(false);
  });
  it("requires authentication for agent/human readers", () => {
    expect(readAttachment(ws({ authenticated: false, authDeadlineAt: 1 }))).toBeNull();
    expect(readHumanAttachment(ws({ authenticated: true, authDeadlineAt: 1 }))).toBeNull();
    expect(
      readHumanAttachment(
        ws({
          authenticated: true,
          authDeadlineAt: 1,
          actorType: "human",
          userId: "bad",
          sessionId: hex,
        }),
      ),
    ).toBeNull();
  });
});
