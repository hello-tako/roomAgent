import { describe, expect, it } from "vitest";
import { ApiError, errorText, roomSocketUrl } from "../api/kumiro";
import { matchesHeadShaPrefix } from "../console/PullRequestsAndGovernancePages";
import { isSafeHttpUrl, parseMarkdownBlocks } from "../console/RoomMarkdown";
import { buildHumanHelloFrame, parseRoomSocketFrame } from "../console/useRoomSocket";
import { localeFromLanguages } from "../shared/i18n";

describe("visible error codes", () => {
  it("puts the API code in the message once", () => {
    expect(new ApiError(404, "NOT_FOUND", "Room not found.").message).toBe(
      "Room not found. (NOT_FOUND)",
    );
    expect(new ApiError(401, "SESSION_INVALID", "SESSION_INVALID").message).toBe("SESSION_INVALID");
  });
  it("names the error type for non-API failures", () => {
    const dom = new Error("The object can not be found here.");
    dom.name = "NotFoundError";
    expect(errorText(dom, "Could not create the room.")).toBe(
      "Could not create the room. (NotFoundError: The object can not be found here.)",
    );
    expect(errorText(null, "Fallback")).toBe("Fallback");
  });
});

describe("browser language", () => {
  it("picks Vietnamese and Japanese phones natively so page translation is not needed", () => {
    expect(localeFromLanguages(["vi-VN", "en-US"])).toBe("vi");
    expect(localeFromLanguages(["ja-JP"])).toBe("ja");
    expect(localeFromLanguages(["fr-FR", "en-GB"])).toBe("en");
    expect(localeFromLanguages([])).toBe("en");
    expect(localeFromLanguages(undefined)).toBe("en");
  });
});

describe("Wave 4 Console V7", () => {
  it("builds RoomDO human session.hello frames and parses live socket envelopes", () => {
    const frame = JSON.parse(buildHumanHelloFrame("session-demo", 42)) as {
      v: number;
      type: string;
      last_seen_seq: number;
      data: { actor_type: string; token: string };
    };
    expect(frame.v).toBe(1);
    expect(frame.type).toBe("session.hello");
    expect(frame.last_seen_seq).toBe(42);
    expect(frame.data.actor_type).toBe("human");
    expect(frame.data.token).toBe("session-demo");
    expect(roomSocketUrl("org_123", "room_456")).toContain("/orgs/org_123/rooms/room_456/socket");

    expect(
      parseRoomSocketFrame(JSON.stringify({ v: 1, type: "session.ready" }), "room_456").kind,
    ).toBe("ready");

    const msg = parseRoomSocketFrame(
      JSON.stringify({
        v: 1,
        type: "room.message",
        event_id: "evt_1",
        seq: 43,
        ts: "2026-12-13T10:00:00Z",
        data: { actor_type: "human", actor_id: "usr_1", body: "Ship it!" },
      }),
      "room_456",
    );
    expect(msg.kind).toBe("event");
    expect(msg.event?.seq).toBe(43);
    expect(msg.event?.body).toBe("Ship it!");
  });

  it("requires exact 7-character head SHA confirmation before squash merge", () => {
    const sha = "abc1234999";
    expect(matchesHeadShaPrefix("", sha)).toBe(false);
    expect(matchesHeadShaPrefix("abc123", sha)).toBe(false);
    expect(matchesHeadShaPrefix("abc1234", sha)).toBe(true);
    expect(matchesHeadShaPrefix("  ABC1234  ", sha)).toBe(true);
    expect(matchesHeadShaPrefix("zzz9999", sha)).toBe(false);
  });

  it("parses Markdown blocks safely and validates HTTP(S) URLs", () => {
    const sample =
      "Hello **team** @Claude\n\n> Check diff\n\n- One\n- Two\n\n```ts\nconst x = 1;\n```";
    const blocks = parseMarkdownBlocks(sample);
    expect(blocks.map((b) => b.type)).toEqual(["paragraph", "quote", "list", "code"]);
    expect(isSafeHttpUrl("https://api.kumiro.test/docs")).toBe(true);
    expect(isSafeHttpUrl("not-a-url")).toBe(false);
  });
});
