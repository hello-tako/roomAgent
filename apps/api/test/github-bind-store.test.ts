import { describe, expect, it } from "vitest";
import {
  bindRepoToRoom,
  listBoundRoomsForEvent,
  unbindRepoFromRoom,
} from "../src/github-bind-store";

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
    expect(await listBoundRoomsForEvent({ DB: f.DB }, "a/b", "1")).toEqual([]);
    expect(await unbindRepoFromRoom({ DB: f.DB }, "r1", "a/b")).toBe(false);
    expect(f.rows).toHaveLength(0);
  });

  it("binds idempotently with a normalised repo and unbinds", async () => {
    const f = fakeD1();
    const env = { DB: f.DB, KUMIRO_V14_GITHUB_APP: "1" };
    expect(await bindRepoToRoom(env, "r1", "https://github.com/Foo/Bar.git", 1)).toBe("foo/bar");
    await bindRepoToRoom(env, "r1", "foo/bar", 2);
    await bindRepoToRoom(env, "r2", "foo/bar", 3);
    expect(f.rows.map((r) => [r.room, r.repo])).toEqual([
      ["r1", "foo/bar"],
      ["r2", "foo/bar"],
    ]);
    expect(await unbindRepoFromRoom(env, "r1", "foo/bar")).toBe(true);
    expect(f.rows.map((r) => r.room)).toEqual(["r2"]);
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
    expect(await listBoundRoomsForEvent(bad, "a/b", "1")).toEqual([]);
  });
});
