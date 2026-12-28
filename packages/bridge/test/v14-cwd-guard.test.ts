import { describe, expect, it } from "vitest";
import { assertCwdAllowed } from "../src/cwd-guard.js";

describe("assertCwdAllowed", () => {
  it("is a no-op when flag is off", () => {
    expect(() => assertCwdAllowed("/etc", {})).not.toThrow();
  });
  it("allows cwd inside a root", () => {
    const env = { KUMIRO_V14_PATH_ALLOWLIST: "1", KUMIRO_ALLOWED_ROOTS: "/work/a" };
    expect(() => assertCwdAllowed("/work/a/sub", env)).not.toThrow();
    expect(() => assertCwdAllowed("/work/a", env)).not.toThrow();
  });
  it("rejects outside, traversal and missing roots", () => {
    const env = { KUMIRO_V14_PATH_ALLOWLIST: "1", KUMIRO_ALLOWED_ROOTS: "/work/a" };
    expect(() => assertCwdAllowed("/work/b", env)).toThrow();
    expect(() => assertCwdAllowed("/work/a/../b", env)).toThrow();
    expect(() => assertCwdAllowed("/work/a", { KUMIRO_V14_PATH_ALLOWLIST: "1" })).toThrow();
  });
});
