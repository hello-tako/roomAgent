import { describe, expect, it } from "vitest";
import {
  formatLeaseConflictMessage,
  leaseConflictMessageEnabled,
} from "../src/collab/lease-conflict-message";

describe("lease conflict message", () => {
  it("flag only on for '1'", () => {
    expect(leaseConflictMessageEnabled("1")).toBe(true);
    expect(leaseConflictMessageEnabled("0")).toBe(false);
    expect(leaseConflictMessageEnabled(undefined)).toBe(false);
  });
  it("returns null when empty", () => {
    expect(
      formatLeaseConflictMessage({ requesterName: "A", requestedPaths: [], holders: [] }),
    ).toBeNull();
  });
  it("names holders and paths", () => {
    const m = formatLeaseConflictMessage({
      requesterName: "Codex",
      requestedPaths: ["src/a/**"],
      holders: [{ employeeId: "e1", taskId: "t1", paths: ["src/a/x.ts"] }],
      nameOf: (id) => (id === "e1" ? "Claude" : undefined),
    });
    expect(m).toContain("Codex asked for src/a/**");
    expect(m).toContain("Claude (task t1) on src/a/x.ts");
  });
  it("strips newlines and caps lists", () => {
    const m = formatLeaseConflictMessage({
      requesterName: "A\nB",
      requestedPaths: Array.from({ length: 8 }, (_, i) => `p${i}`),
      holders: Array.from({ length: 7 }, (_, i) => ({ employeeId: `e${i}` })),
    })!;
    expect(m).not.toContain("\n");
    expect(m).toContain("and 3 more");
    expect(m).toContain("and 2 more");
  });
});
