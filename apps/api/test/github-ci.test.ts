import { describe, expect, it } from "vitest";
import { getPullRequestCiState } from "../src/github-ci";

const REPO = "hello-tako/roomagent";
const SHA = "a".repeat(40);

function clientFor(options: {
  headSha?: string;
  protectionStatus?: number;
  protection?: unknown;
  runs?: unknown[];
}) {
  const calls: string[] = [];
  const client = {
    request: async (_installationId: number | string, path: string) => {
      calls.push(path);
      if (path.includes("/pulls/")) {
        return Response.json({
          head: { sha: options.headSha ?? SHA },
          base: { ref: "main" },
        });
      }
      if (path.includes("/protection/required_status_checks")) {
        if (options.protectionStatus === 404) return new Response(null, { status: 404 });
        return Response.json(options.protection ?? { contexts: [], checks: [] }, {
          status: options.protectionStatus ?? 200,
        });
      }
      if (path.includes("/check-runs")) {
        return Response.json({
          total_count: options.runs?.length ?? 0,
          check_runs: options.runs ?? [],
        });
      }
      throw new Error(`Unexpected GitHub request: ${path}`);
    },
  };
  return { client, calls };
}

function check(
  name: string,
  status = "completed",
  conclusion: string | null = "success",
  id = 1,
  appId = 17,
) {
  return { id, name, status, conclusion, app: { id: appId } };
}

describe("GitHub branch-protection CI evaluation", () => {
  it("requires at least one completed successful check when the branch is unprotected", async () => {
    const passing = clientFor({ protectionStatus: 404, runs: [check("build")] });
    await expect(getPullRequestCiState(passing.client, "17", REPO, 42, SHA)).resolves.toBe(
      "success",
    );

    const failing = clientFor({
      protectionStatus: 404,
      runs: [check("build"), check("lint", "completed", "failure", 2)],
    });
    await expect(getPullRequestCiState(failing.client, "17", REPO, 42, SHA)).resolves.toBe(
      "failure",
    );

    const empty = clientFor({ protectionStatus: 404, runs: [] });
    await expect(getPullRequestCiState(empty.client, "17", REPO, 42, SHA)).resolves.toBe("unknown");
  });

  it("gates on protected required contexts and ignores unrelated checks", async () => {
    const client = clientFor({
      protection: {
        contexts: ["required-build"],
        checks: [{ context: "required-lint", app_id: 17 }],
      },
      runs: [
        check("required-build", "completed", "success", 1),
        check("required-lint", "completed", "success", 2),
        check("optional-preview", "completed", "failure", 3),
      ],
    });
    await expect(getPullRequestCiState(client.client, "17", REPO, 42, SHA)).resolves.toBe(
      "success",
    );

    const failed = clientFor({
      protection: { contexts: ["required-build"] },
      runs: [check("required-build", "completed", "failure")],
    });
    await expect(getPullRequestCiState(failed.client, "17", REPO, 42, SHA)).resolves.toBe(
      "failure",
    );

    const missing = clientFor({
      protection: { contexts: ["required-build"] },
      runs: [check("optional-preview")],
    });
    await expect(getPullRequestCiState(missing.client, "17", REPO, 42, SHA)).resolves.toBe(
      "pending",
    );
  });

  it("uses the latest required run and blocks when GitHub head has moved", async () => {
    const rerun = clientFor({
      protection: { contexts: ["required-build"] },
      runs: [
        check("required-build", "completed", "failure", 1),
        check("required-build", "completed", "success", 2),
      ],
    });
    await expect(getPullRequestCiState(rerun.client, "17", REPO, 42, SHA)).resolves.toBe("success");

    const moved = clientFor({ headSha: "b".repeat(40), runs: [check("build")] });
    await expect(getPullRequestCiState(moved.client, "17", REPO, 42, SHA)).resolves.toBe("pending");
    expect(moved.calls).toHaveLength(1);
  });

  it("fails closed when branch protection cannot be read", async () => {
    const denied = clientFor({ protectionStatus: 403, runs: [check("build")] });
    await expect(getPullRequestCiState(denied.client, "17", REPO, 42, SHA)).resolves.toBe(
      "unknown",
    );
  });
});
