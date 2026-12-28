import { describe, expect, it } from "vitest";
import { checkPathAllowed, isPathAllowlistEnabled } from "../src/path-allowlist.ts";

describe("path allowlist", () => {
  it("flag default off", () => {
    expect(isPathAllowlistEnabled({})).toBe(false);
    expect(isPathAllowlistEnabled({ KUMIRO_V14_PATH_ALLOWLIST: "1" })).toBe(true);
  });
  it("allows inside root and root itself", () => {
    expect(checkPathAllowed("src/a.ts", ["/w/proj"], "/w/proj").ok).toBe(true);
    expect(checkPathAllowed("/w/proj", ["/w/proj"], "/w").ok).toBe(true);
  });
  it("blocks traversal, siblings, and bad input", () => {
    expect(checkPathAllowed("../etc/passwd", ["/w/proj"], "/w/proj").ok).toBe(false);
    expect(checkPathAllowed("/w/proj2/x", ["/w/proj"], "/w").ok).toBe(false);
    expect(checkPathAllowed("", ["/w/proj"], "/w").ok).toBe(false);
    expect(checkPathAllowed("a\0b", ["/w/proj"], "/w").ok).toBe(false);
    expect(checkPathAllowed("a", [], "/w").ok).toBe(false);
  });
});
