import { describe, expect, it } from "vitest";
import { AGENT_PALETTE, getAgentColor, getInitials, hashEmployeeId } from "./agent-colors";

describe("deterministic agent colors", () => {
  it("hashes an employee_id consistently into one of the 8 palette slots", () => {
    const ids = [
      "emp_claude_01",
      "emp_codex_02",
      "emp_gemini_03",
      "emp_custom_04",
      "emp_01J9Z123456789ABCDEF",
    ];
    for (const id of ids) {
      const first = getAgentColor(id);
      const second = getAgentColor(id);
      expect(first).toEqual(second);
      expect(first.index).toBeGreaterThanOrEqual(0);
      expect(first.index).toBeLessThan(AGENT_PALETTE.length);
      expect(hashEmployeeId(id)).toBe(first.index);
    }
  });

  it("handles empty ids and extracts readable initials", () => {
    expect(getAgentColor("").index).toBe(0);
    expect(getInitials("Claude Code")).toBe("CC");
    expect(getInitials("gemini-1")).toBe("G1");
    expect(getInitials("Codex")).toBe("CO");
    expect(getInitials("")).toBe("?");
  });
});
