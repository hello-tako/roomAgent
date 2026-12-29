import { describe, expect, it } from "vitest";
import { bindRepoToRoom, listRoomsForRepo, unbindRepoFromRoom } from "../src/github-bind-store";

function fakeD1() {
  const rows: { room: string; repo: string; created_at: number }[] = [];
  const prepare = (sql: string) => {
    let args: unknown[] = [];
    const st = {
      bind(...v: unknown[]) {
        args = v;
        return st;
      },
      async run() {
        if (sql.startsWith("INSERT")) {
          const [room, repo, created_at] = args as [string, string, number];
          if (!rows.some((r) => r.room === room && r.repo === repo))
            rows.push({ room, repo, created_at });
        } else {
          const i = rows.findIndex((r) => r.room === args[0] && r.repo === args[1]);
          if (i >= 0) rows.splice(i, 1);
        }
      },
      async all() {
        return { results: rows.filter((r) => r.repo === args[0]).map((r) => ({ room: r.room })) };
      },
    };
    return st;
  };
  return { rows, DB: { prepare } };
}

describe("github bind store (KUMIRO_V14_GITHUB_APP)", () => {
  it("does nothing when the flag is off", async () => {
    const f = fakeD1();
    expect(await bindRepoToRoom({ DB: f.DB }, "r1", "A/B", 1)).toBeNull();
    expect(await listRoomsForRepo({ DB: f.DB }, "a/b")).toEqual([]);
    expect(await unbindRepoFromRoom({ DB: f.DB }, "r1", "a/b")).toBe(false);
    expect(f.rows).toHaveLength(0);
  });

  it("binds idempotently, lists by normalised repo, unbinds", async () => {
    const f = fakeD1();
    const env = { DB: f.DB, KUMIRO_V14_GITHUB_APP: "1" };
    expect(await bindRepoToRoom(env, "r1", "https://github.com/Foo/Bar.git", 1)).toBe("foo/bar");
    await bindRepoToRoom(env, "r1", "foo/bar", 2);
    await bindRepoToRoom(env, "r2", "foo/bar", 3);
    expect(f.rows).toHaveLength(2);
    expect(await listRoomsForRepo(env, "FOO/bar")).toEqual(["r1", "r2"]);
    expect(await unbindRepoFromRoom(env, "r1", "foo/bar")).toBe(true);
    expect(await listRoomsForRepo(env, "foo/bar")).toEqual(["r2"]);
  });

  it("rejects invalid repo names and swallows D1 errors", async () => {
    const f = fakeD1();
    const env = { DB: f.DB, KUMIRO_V14_GITHUB_APP: "1" };
    expect(await bindRepoToRoom(env, "r1", "not a repo", 1)).toBeNull();
    const bad = {
      KUMIRO_V14_GITHUB_APP: "1",
      DB: {
        prepare: () => {
          throw new Error("x");
        },
      },
    };
    expect(await bindRepoToRoom(bad, "r1", "a/b", 1)).toBeNull();
    expect(await listRoomsForRepo(bad, "a/b")).toEqual([]);
  });
});
