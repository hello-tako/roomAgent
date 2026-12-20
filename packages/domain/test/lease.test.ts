import { describe, expect, it } from "vitest";
import { isChangedPath, isLeaseGlob, matchGlob, pathCoveredByGlob } from "../src/index";

describe("lease path and deterministic glob matching", () => {
  it("allows Next.js [id], spaces, and Unicode in changed file paths while rejecting traversal", () => {
    expect(isChangedPath("apps/web/src/app/users/[id]/page.tsx")).toBe(true);
    expect(isChangedPath("docs/design notes/café spec.md")).toBe(true);
    expect(isChangedPath("src/index.ts")).toBe(true);

    expect(isChangedPath("")).toBe(false);
    expect(isChangedPath("   ")).toBe(false);
    expect(isChangedPath("/etc/passwd")).toBe(false);
    expect(isChangedPath("src/../secret.ts")).toBe(false);
    expect(isChangedPath("src/./file.ts")).toBe(false);
    expect(isChangedPath("src//file.ts")).toBe(false);
    expect(isChangedPath("src\\file.ts")).toBe(false);
    expect(isChangedPath("src/\x00file.ts")).toBe(false);
  });

  it("matches single and double-star globs accurately including empty dir segments", () => {
    expect(pathCoveredByGlob("apps/web/src/app/users/[id]/page.tsx", "apps/web/**")).toBe(true);
    expect(pathCoveredByGlob("src/page.tsx", "src/**/page.tsx")).toBe(true);
    expect(pathCoveredByGlob("src/a/b/page.tsx", "src/**/page.tsx")).toBe(true);
    expect(pathCoveredByGlob("page.tsx", "**/page.tsx")).toBe(true);
    expect(pathCoveredByGlob("a/b/page.tsx", "**/page.tsx")).toBe(true);
    expect(pathCoveredByGlob("src/a/b.ts", "src/*.ts")).toBe(false);
    expect(pathCoveredByGlob("src/a.ts", "src/*.ts")).toBe(true);
    expect(pathCoveredByGlob("src/a1.ts", "src/a?.ts")).toBe(true);
    expect(pathCoveredByGlob("src/ab.ts", "src/a[bc].ts")).toBe(true);
    expect(pathCoveredByGlob("src/ad.ts", "src/a[!bc].ts")).toBe(true);
  });

  it("handles malformed bracket globs cleanly and finishes adversarial ReDoS inputs in linear time", () => {
    expect(isLeaseGlob("src/[unclosed.ts")).toBe(true);
    expect(matchGlob("src/[unclosed.ts", "src/[unclosed.ts")).toBe(true);
    const start = Date.now();
    const evilGlob = "*a".repeat(25) + "b";
    const evilPath = "a".repeat(80);
    expect(matchGlob(evilGlob, evilPath)).toBe(false);
    expect(Date.now() - start).toBeLessThan(100);
  });
});
