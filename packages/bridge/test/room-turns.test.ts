import { expect, it } from "vitest";
import { shouldReplyToRoomMessage } from "../src/chat-reply.js";

it("allows the fourth explicitly mentioned bridge unless the local guard is stricter", () => {
  const message = {
    actorId: "placeholder-third",
    employeeId: "placeholder-fourth",
    displayName: "placeholder-fourth",
    body: "@placeholder-fourth hello",
    trigger: "mention" as const,
    actorType: "employee",
    replyDepth: 3,
  };
  expect(shouldReplyToRoomMessage(message)).toBe(true);
  expect(shouldReplyToRoomMessage({ ...message, maxReplyDepth: 2 })).toBe(false);
  expect(shouldReplyToRoomMessage({ ...message, replyDepth: 4 })).toBe(false);
});
