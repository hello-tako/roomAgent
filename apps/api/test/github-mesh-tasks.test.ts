import { describe, expect, it, vi } from "vitest";
import { dispatchGitHubTaskEvent } from "../src/github-mesh-tasks";

const payload = {
  action: "opened",
  installation: { id: 42 },
  repository: { full_name: "Octo/Repo" },
  issue: { number: 3, title: "Bug\nreport" },
};

function envWith(rooms: string[], flags: Record<string, string> = ON) {
  const bind = vi.fn().mockReturnValue({
    all: async () => ({ results: rooms.map((room_id) => ({ room_id, org_id: "org_a" })) }),
  });
  return { env: { ...flags, DB: { prepare: vi.fn().mockReturnValue({ bind }) } }, bind };
}
const ON = { KUMIRO_V14_GITHUB_APP: "1", KUMIRO_V14_GITHUB_TASKS: "1" };

describe("dispatchGitHubTaskEvent", () => {
  it("hands a sanitised task draft to every bound room", async () => {
    const sink = vi.fn();
    const { env } = envWith(["r1", "r2"]);
    expect(await dispatchGitHubTaskEvent(env, "issues", payload, sink)).toBe(2);
    expect(sink).toHaveBeenCalledWith(
      { orgId: "org_a", roomId: "r1" },
      expect.objectContaining({ source: "github_issue", title: "Bug report" }),
    );
  });
  it("is off by default, without a sink, and for unsupported events", async () => {
    const sink = vi.fn();
    expect(await dispatchGitHubTaskEvent(envWith(["r1"], {}).env, "issues", payload, sink)).toBe(0);
    expect(await dispatchGitHubTaskEvent(envWith(["r1"]).env, "issues", payload, null)).toBe(0);
    expect(await dispatchGitHubTaskEvent(envWith(["r1"]).env, "ping", {}, sink)).toBe(0);
    expect(
      await dispatchGitHubTaskEvent(
        envWith(["r1"]).env,
        "issues",
        { ...payload, installation: undefined },
        sink,
      ),
    ).toBe(0);
    expect(sink).not.toHaveBeenCalled();
  });
  it("survives a failing room sink", async () => {
    const sink = vi.fn().mockRejectedValueOnce(new Error("x"));
    expect(await dispatchGitHubTaskEvent(envWith(["r1", "r2"]).env, "issues", payload, sink)).toBe(
      1,
    );
  });
});
