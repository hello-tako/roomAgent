import { describe, expect, it } from "vitest";
import { isGitHubAppEnabled, normalizeRepoFullName, roomsForRepo } from "../src/github-room-bind";

describe("github room bind", () => {
  it("flag default off", () => {
    expect(isGitHubAppEnabled({})).toBe(false);
    expect(isGitHubAppEnabled({ KUMIRO_V14_GITHUB_APP: "1" })).toBe(true);
  });
  it("normalizes repo names", () => {
    expect(normalizeRepoFullName("Foo/Bar")).toBe("foo/bar");
    expect(normalizeRepoFullName("https://github.com/Foo/Bar.git")).toBe("foo/bar");
    expect(normalizeRepoFullName("foo")).toBeNull();
    expect(normalizeRepoFullName("a/b/c")).toBeNull();
    expect(normalizeRepoFullName("foo/ba r")).toBeNull();
  });
  it("routes to bound rooms only", () => {
    const b = [
      { room: "r1", repo: "Foo/Bar" },
      { room: "r2", repo: "foo/bar" },
      { room: "r3", repo: "x/y" },
    ];
    expect(roomsForRepo(b, "FOO/bar").sort()).toEqual(["r1", "r2"]);
    expect(roomsForRepo(b, "nope/none")).toEqual([]);
    expect(roomsForRepo(b, "bad")).toEqual([]);
  });
});
