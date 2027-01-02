import { describe, expect, it, vi } from "vitest";
import { dispatchGitHubMeshEvent } from "../src/github-mesh-dispatch";

const sha = "b".repeat(40);
const payload = {
  action: "completed",
  installation: { id: 7 },
  repository: { full_name: "Octo/Repo" },
  check_run: { head_sha: sha, conclusion: "failure" },
};

function env(rooms: string[]) {
  const bind = vi.fn().mockReturnValue({
    all: async () => ({ results: rooms.map((room_id) => ({ room_id, org_id: "org_load" })) }),
  });
  return {
    KUMIRO_V14_GITHUB_APP: "1",
    KUMIRO_V14_GITHUB_WAKE: "1",
    DB: { prepare: vi.fn().mockReturnValue({ bind }) },
  };
}

describe("github mesh dispatch load (50 rooms)", () => {
  const rooms = Array.from({ length: 50 }, (_, i) => `room-${i}`);

  it("wakes all 50 bound rooms exactly once each", async () => {
    const seen: string[] = [];
    const sink = vi.fn(async (target: { roomId: string }) => {
      seen.push(target.roomId);
    });
    expect(await dispatchGitHubMeshEvent(env(rooms), "check_run", payload, sink)).toBe(50);
    expect(new Set(seen).size).toBe(50);
  });

  it("isolates failures: 10 failing sinks still wake the other 40", async () => {
    const sink = vi.fn(async (target: { roomId: string }) => {
      if (Number(target.roomId.split("-")[1]) % 5 === 0) throw new Error("boom");
    });
    expect(await dispatchGitHubMeshEvent(env(rooms), "check_run", payload, sink)).toBe(40);
    expect(sink).toHaveBeenCalledTimes(50);
  });

  it("handles 20 concurrent events without cross-talk", async () => {
    const sink = vi.fn();
    const counts = await Promise.all(
      Array.from({ length: 20 }, () =>
        dispatchGitHubMeshEvent(env(rooms), "check_run", payload, sink),
      ),
    );
    expect(counts.every((n) => n === 50)).toBe(true);
    expect(sink).toHaveBeenCalledTimes(1000);
  });
});
