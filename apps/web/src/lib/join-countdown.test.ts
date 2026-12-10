import { describe, expect, it } from "vitest";
import { buildJoinSnippet, getJoinCountdown } from "./join-countdown";

describe("join code TTL countdown & snippets", () => {
  it("formats MM:SS remaining time and flags urgent/expired states", () => {
    const now = Date.parse("2026-12-10T10:00:00.000Z");
    expect(getJoinCountdown("2026-12-10T10:09:42.000Z", now)).toEqual({
      remainingSeconds: 582,
      formatted: "09:42",
      expired: false,
      urgent: false,
    });
    expect(getJoinCountdown("2026-12-10T10:00:30.000Z", now)).toEqual({
      remainingSeconds: 30,
      formatted: "00:30",
      expired: false,
      urgent: true,
    });
    expect(getJoinCountdown("2026-12-10T09:59:59.000Z", now)).toEqual({
      remainingSeconds: 0,
      formatted: "00:00",
      expired: true,
      urgent: false,
    });
  });

  it("generates preset-specific bridge commands and custom MCP JSON", () => {
    const fakeCode = "0123456789abcdef";
    const claude = buildJoinSnippet("claude", "http://127.0.0.1:8787/mcp", fakeCode, "Claude 1");
    expect(claude).toContain(`roomagent-bridge join --code ${fakeCode} --name claude-1`);
    expect(claude).toContain("claude mcp add --transport http roomagent");

    const gemini = buildJoinSnippet("gemini", "http://127.0.0.1:8787/mcp", fakeCode, "Gemini 1");
    expect(gemini).toContain(`roomagent-bridge join --code ${fakeCode} --name gemini-1`);

    const custom = buildJoinSnippet("custom", "http://127.0.0.1:8787/mcp", fakeCode, "CustomBot");
    const parsed = JSON.parse(custom) as { mcpServers: { roomagent: { url: string } } };
    expect(parsed.mcpServers.roomagent.url).toBe("http://127.0.0.1:8787/mcp");
  });
});
