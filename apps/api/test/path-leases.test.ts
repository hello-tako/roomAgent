import { describe, expect, it } from "vitest";
import {
  PATH_LEASE_DEFAULT_TTL_S,
  decidePathLease,
  normalizePathPattern,
  normalizePathPatterns,
  pathLeaseTtlSeconds,
  pathLeasesEnabled,
  patternsOverlap,
  writeConflicts,
  type PathLease,
} from "../../../durable-objects/task/src/path-leases";

describe("path leases", () => {
  it("flag only on for '1'", () => {
    expect(pathLeasesEnabled("1")).toBe(true);
    expect(pathLeasesEnabled(undefined)).toBe(false);
    expect(pathLeasesEnabled("true")).toBe(false);
  });
  it("ttl parse and clamp", () => {
    expect(pathLeaseTtlSeconds(undefined)).toBe(PATH_LEASE_DEFAULT_TTL_S);
    expect(pathLeaseTtlSeconds("abc")).toBe(PATH_LEASE_DEFAULT_TTL_S);
    expect(pathLeaseTtlSeconds(1)).toBe(30);
    expect(pathLeaseTtlSeconds(10_000_000)).toBe(86_400);
  });
  it("normalizes and rejects unsafe", () => {
    expect(normalizePathPattern("./src//a.ts")).toBe("src/a.ts");
    expect(normalizePathPattern("../x")).toBeNull();
    expect(normalizePathPattern("/etc")).toBeNull();
    expect(normalizePathPattern("  ")).toBeNull();
    expect(normalizePathPatterns([])).toBeNull();
    expect(normalizePathPatterns(["b", "a", "a"])).toEqual(["a", "b"]);
  });
  it("overlap", () => {
    expect(patternsOverlap("src/a.ts", "src/a.ts")).toBe(true);
    expect(patternsOverlap("src/a.ts", "src/b.ts")).toBe(false);
    expect(patternsOverlap("src/**", "src/deep/x.ts")).toBe(true);
    expect(patternsOverlap("src/**", "lib/x.ts")).toBe(false);
    expect(patternsOverlap("src/*.ts", "src/a.ts")).toBe(true);
    expect(patternsOverlap("src/*.ts", "src/a.md")).toBe(false);
    expect(patternsOverlap("src", "src/a.ts")).toBe(true);
    expect(patternsOverlap("**/a.ts", "src/x/a.ts")).toBe(true);
    // conservative: a path without wildcards may be a directory, so b.ts could contain a.ts
    expect(patternsOverlap("**/a.ts", "src/x/b.ts")).toBe(true);
    expect(patternsOverlap("src/**/a.ts", "lib/x/a.ts")).toBe(false);
    expect(patternsOverlap("src/*.ts", "src/a*")).toBe(true);
  });
  const held: PathLease = {
    id: "l1",
    holderId: "a",
    patterns: ["src/**"],
    mode: "exclusive",
    expiresAtMs: 2_000,
  };
  it("conflict with exclusive", () => {
    const d = decidePathLease(
      { holderId: "b", patterns: ["src/x.ts"], mode: "shared", nowMs: 1_000 },
      [held],
    );
    expect(d.ok).toBe(false);
    if (!d.ok && d.reason === "PATH_LEASE_CONFLICT") expect(d.conflicts[0]?.leaseId).toBe("l1");
  });
  it("same holder, expired, disjoint and shared+shared are fine", () => {
    expect(
      decidePathLease({ holderId: "a", patterns: ["src/x.ts"], mode: "exclusive", nowMs: 1_000 }, [
        held,
      ]).ok,
    ).toBe(true);
    expect(
      decidePathLease({ holderId: "b", patterns: ["src/x.ts"], mode: "exclusive", nowMs: 2_000 }, [
        held,
      ]).ok,
    ).toBe(true);
    expect(
      decidePathLease({ holderId: "b", patterns: ["docs/x.md"], mode: "exclusive", nowMs: 1_000 }, [
        held,
      ]).ok,
    ).toBe(true);
    const sh: PathLease = { ...held, mode: "shared" };
    expect(
      decidePathLease({ holderId: "b", patterns: ["src/x.ts"], mode: "shared", nowMs: 1_000 }, [sh])
        .ok,
    ).toBe(true);
  });
  it("invalid patterns", () => {
    expect(
      decidePathLease({ holderId: "b", patterns: ["../x"], mode: "shared", nowMs: 0 }, []),
    ).toEqual({
      ok: false,
      reason: "INVALID_PATTERNS",
    });
  });
  it("granted expiry", () => {
    const d = decidePathLease(
      { holderId: "b", patterns: ["a"], mode: "shared", nowMs: 1000, ttlS: 60 },
      [],
    );
    expect(d.ok && d.expiresAtMs).toBe(61_000);
  });
  it("writeConflicts", () => {
    expect(writeConflicts("src/a.ts", "b", [held], 1_000)).toHaveLength(1);
    expect(writeConflicts("src/a.ts", "a", [held], 1_000)).toHaveLength(0);
    expect(writeConflicts("../x", "b", [held], 1_000)).toHaveLength(0);
  });
});
