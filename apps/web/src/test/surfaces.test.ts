import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_BRAND_LIST, formatMcpJoinInstruction } from "../shared/agent-logos";
import {
  CONSOLE_BASE,
  CONSOLE_URL,
  EMAIL_AUTH_ENABLED,
  MCP_URL,
  PRICING_NUMBERS,
  SHOW_MOCK_HINTS,
  SUPPORT_EMAIL,
} from "../shared/constants";
import { parseMarkdown } from "../landing/legal-markdown";

const SRC = join(__dirname, "..");
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(tsx?|css)$/.test(f) ? [p] : [];
  });
}
const sources = files(SRC).filter((f) => !f.includes(`${join("src", "test")}`));

describe("public surface content", () => {
  it("never links the source repository or self-hosting", () => {
    for (const f of sources) {
      const text = readFileSync(f, "utf8");
      expect(text, f).not.toMatch(
        /hello-tako|github\.com\/[a-z0-9-]+\/roomagent|git clone|self-host/i,
      );
    }
  });

  it("keeps raw email addresses out of the source (support is assembled)", () => {
    for (const f of sources) {
      const text = readFileSync(f, "utf8");
      const emails = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z.]{2,}/g) ?? [];
      expect(
        emails.filter((e) => !e.endsWith(".example")),
        f,
      ).toEqual([]);
    }
    expect(SUPPORT_EMAIL).toBe(["support", "kumiro.dev"].join("@"));
  });

  it("ships the agreed prices", () => {
    expect(PRICING_NUMBERS).toEqual({
      proMonthlyUsd: 8,
      proYearlyUsd: 80,
      teamMonthlyUsd: 20,
      teamYearlyUsd: 200,
      trialDays: 14,
      refundDays: 14,
    });
  });

  it("keeps demo hints and email sign-in off by default", () => {
    expect(SHOW_MOCK_HINTS).toBe(false);
    expect(EMAIL_AUTH_ENABLED).toBe(false);
    expect(CONSOLE_URL).toBe(CONSOLE_BASE);
  });

  it("gives every agent a real MCP endpoint and natural-language join step", () => {
    expect(MCP_URL).toBe("https://api.kumiro.dev/mcp");
    expect(formatMcpJoinInstruction("abc123")).toBe(
      "Connect to my Kumiro room using one-time join code abc123.",
    );
    expect(formatMcpJoinInstruction("abc123")).not.toContain("room_join");
    for (const agent of AGENT_BRAND_LIST) {
      const snippet = agent.mcpSnippet("abc123");
      expect(snippet, agent.id).toContain(MCP_URL);
      if (snippet.trimStart().startsWith("{")) {
        const parsed = JSON.parse(snippet) as Record<string, unknown>;
        expect(parsed.$comment, agent.id).toBeUndefined();
        expect(agent.configPath, agent.id).toBeTruthy();
      } else {
        expect(snippet, agent.id).toContain(
          "Connect to my Kumiro room using one-time join code abc123.",
        );
      }
    }
  });
});

describe("legal pages render the reviewed documents", () => {
  const doc = (name: string) => readFileSync(join(SRC, "../../../docs/legal", name), "utf8");

  it("parses the commercial disclosure table", () => {
    const blocks = parseMarkdown(doc("commerce.md"));
    const table = blocks.find((b) => b.kind === "table");
    expect(table && table.kind === "table" && table.rows.length).toBeGreaterThanOrEqual(10);
  });

  it("parses headings and lists of the privacy policy", () => {
    const blocks = parseMarkdown(doc("privacy.md"));
    expect(blocks.some((b) => b.kind === "h" && b.text === "What we collect")).toBe(true);
    expect(blocks.some((b) => b.kind === "ul" && b.items.length >= 5)).toBe(true);
  });

  it("states the refund promise", () => {
    expect(doc("refund.md")).toMatch(/14 days/);
  });
});
