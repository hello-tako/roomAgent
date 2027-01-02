import { describe, expect, it, vi } from "vitest";
import { dispatchGitHubMeshEvent } from "../src/github-mesh-dispatch";

const sha = "a".repeat(40);
const payload = {
  action: "completed",
  installation: { id: 42 },
  repository: { full_name: "Octo/Repo" },
  check_run: { head_sha: sha, conclusion: "failure" },
};

function envWith(
  rooms: string[],
  flags = { KUMIRO_V14_GITHUB_APP: "1", KUMIRO_V14_GITHUB_WAKE: "1" },
) {
  const bind = vi.fn().mockReturnValue({
    all: async () => ({ results: rooms.map((room_id) => ({ room_id, org_id: "org_a" })) }),
  });
  const DB = { prepare: vi.fn().mockReturnValue({ bind }) };
  return { env: { ...flags, DB }, bind, DB };
}

describe("dispatchGitHubMeshEvent", () => {
  it("wakes every room resolved for the webhook's installation", async () => {
    const { env, bind } = envWith(["r1", "r2"]);
    const sink = vi.fn();
    expect(await dispatchGitHubMeshEvent(env, "check_run", payload, sink)).toBe(2);
    expect(bind).toHaveBeenCalledWith("42", "octo/repo");
    expect(sink).toHaveBeenCalledWith(
      { orgId: "org_a", roomId: "r1" },
      expect.objectContaining({ reason: "ci_failed" }),
    );
  });
  it("is off by default and without a sink", async () => {
    const sink = vi.fn();
    expect(
      await dispatchGitHubMeshEvent(envWith(["r1"], {} as never).env, "check_run", payload, sink),
    ).toBe(0);
    expect(await dispatchGitHubMeshEvent(envWith(["r1"]).env, "check_run", payload, null)).toBe(0);
    expect(sink).not.toHaveBeenCalled();
  });
  it("never looks up rooms for a payload without an installation id", async () => {
    const { env, DB } = envWith(["r1"]);
    const sink = vi.fn();
    const noInstallation = { ...payload, installation: undefined };
    expect(await dispatchGitHubMeshEvent(env, "check_run", noInstallation, sink)).toBe(0);
    expect(
      await dispatchGitHubMeshEvent(
        env,
        "check_run",
        { ...payload, installation: { id: "12; DROP" } },
        sink,
      ),
    ).toBe(0);
    expect(DB.prepare).not.toHaveBeenCalled();
    expect(sink).not.toHaveBeenCalled();
  });
  it("ignores unsupported events and survives a failing sink", async () => {
    const sink = vi.fn().mockRejectedValueOnce(new Error("x"));
    expect(await dispatchGitHubMeshEvent(envWith(["r1"]).env, "ping", {}, sink)).toBe(0);
    expect(
      await dispatchGitHubMeshEvent(envWith(["r1", "r2"]).env, "check_run", payload, sink),
    ).toBe(1);
  });
});
