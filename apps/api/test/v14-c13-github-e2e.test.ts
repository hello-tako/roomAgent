import { describe, expect, it } from "vitest";
import { parseGitHubEvent } from "../src/github-events";
import { planGitHubActions } from "../src/github-mesh-actions";
import { applyGitHubActions, type GitHubActionExecutor } from "../src/github-mesh-apply";
import { evaluateMergeGate, type MergeGateInput } from "../src/github-merge-gate";
import issuesOpened from "./fixtures/github/issues-opened.json";
import issuesLabeled from "./fixtures/github/issues-labeled.json";
import prOpened from "./fixtures/github/pr-opened.json";
import prSync from "./fixtures/github/pr-synchronize.json";
import prMerged from "./fixtures/github/pr-merged.json";
import checkFailed from "./fixtures/github/check-run-failed.json";

const ON = { KUMIRO_V14_GITHUB_APP: "1" };
const bindings = [{ room: "room-a", repo: "octo/repo" }];

function harness() {
  const log: string[] = [];
  const exec: GitHubActionExecutor = {
    createTask: (a) => void log.push(`task:${a.externalRef}`),
    linkArtifact: (a) => void log.push(`art:${a.externalRef}:${a.merged}`),
    wakeRoom: (a) =>
      void log.push(
        `wake:${a.reason === "check_completed" ? a.conclusion : a.reason === "review_submitted" ? a.state : a.reason}`,
      ),
  };
  const set = new Set<string>();
  const seen = { has: (k: string) => set.has(k), add: (k: string) => void set.add(k) };
  const deliver = async (env: object, event: string, payload: unknown) => {
    const ev = parseGitHubEvent(event, payload);
    return applyGitHubActions(env, ev ? planGitHubActions(ev, bindings) : [], exec, seen);
  };
  return { log, deliver };
}

const gateBase: MergeGateInput = {
  draft: false,
  headSha: "abc",
  mergeableState: "clean",
  protectedBranch: true,
  requiredChecks: ["check", "v8-evidence"],
  checks: { check: "success", "v8-evidence": "success" },
  requiredApprovals: 0,
  approvals: 0,
  changesRequested: false,
};

describe("V14 C13 G4 GitHub App e2e from recorded webhook fixtures", () => {
  it("flag off applies nothing", async () => {
    const h = harness();
    const r = await h.deliver({}, "issues", issuesOpened);
    expect(r).toEqual({ applied: 0, skipped: 0, failed: 0 });
    expect(h.log).toEqual([]);
  });

  it("issue -> task once, PR -> artifact, redelivery deduped, CI failure wakes room", async () => {
    const h = harness();
    await h.deliver(ON, "issues", issuesOpened);
    const again = await h.deliver(ON, "issues", issuesLabeled);
    expect(again.skipped).toBe(1);
    await h.deliver(ON, "pull_request", prOpened);
    const dup = await h.deliver(ON, "pull_request", prOpened);
    expect(dup.skipped).toBe(1);
    await h.deliver(ON, "pull_request", prSync);
    await h.deliver(ON, "pull_request", prMerged);
    await h.deliver(ON, "check_run", checkFailed);
    expect(h.log.filter((l) => l.startsWith("task:"))).toEqual(["task:octo/repo#7"]);
    expect(h.log).toContain("art:octo/repo#8:false");
    expect(h.log).toContain("art:octo/repo#8:true");
    expect(h.log).toContain("wake:failure");
  });

  it("merge gate honors required checks and protection after the lifecycle", () => {
    expect(evaluateMergeGate(ON, gateBase)).toEqual({ allow: true });
    expect(evaluateMergeGate(ON, { ...gateBase, checks: { check: "failure" } })).toEqual({
      allow: false,
      reason: "check_failed:check",
    });
    expect(evaluateMergeGate(ON, { ...gateBase, checks: { check: "success" } })).toEqual({
      allow: false,
      reason: "check_pending:v8-evidence",
    });
    expect(evaluateMergeGate(ON, { ...gateBase, mergeableState: "behind" })).toEqual({
      allow: false,
      reason: "behind_base",
    });
    expect(evaluateMergeGate({}, gateBase)).toEqual({ allow: false, reason: "flag_off" });
  });
});
