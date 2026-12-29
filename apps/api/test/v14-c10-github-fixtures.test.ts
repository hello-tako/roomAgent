import { describe, expect, it } from "vitest";
import { parseGitHubEvent } from "../src/github-events";
import { planGitHubActions } from "../src/github-mesh-actions";
import { githubEventToWake } from "../src/github-wake";
import issuesOpened from "./fixtures/github/issues-opened.json";
import issuesLabeled from "./fixtures/github/issues-labeled.json";
import prOpened from "./fixtures/github/pr-opened.json";
import prSync from "./fixtures/github/pr-synchronize.json";
import prMerged from "./fixtures/github/pr-merged.json";
import checkFailed from "./fixtures/github/check-run-failed.json";

const bindings = [{ room: "room-a", repo: "octo/repo" }];
const plan = (event: string, payload: unknown) => {
  const ev = parseGitHubEvent(event, payload);
  return ev ? planGitHubActions(ev, bindings) : [];
};

describe("V14 C10 recorded webhook fixtures (pure, flag-free)", () => {
  it("G1 issue opened and labeled both plan one task with the same dedupe ref", () => {
    const a = plan("issues", issuesOpened);
    const b = plan("issues", issuesLabeled);
    expect(a).toEqual([
      { type: "create_task", room: "room-a", title: "Add dark mode", externalRef: "octo/repo#7" },
    ]);
    expect(b).toEqual(a);
  });
  it("G1 labeled without a label name is ignored", () => {
    expect(parseGitHubEvent("issues", { ...issuesLabeled, label: {} })).toBeNull();
  });
  it("G2 PR opened/synchronize link an artifact; merge marks merged", () => {
    const [o] = plan("pull_request", prOpened);
    const [s] = plan("pull_request", prSync);
    const [m] = plan("pull_request", prMerged);
    expect(o).toMatchObject({ type: "link_artifact", externalRef: "octo/repo#8", merged: false });
    expect(s).toEqual(o);
    expect(m).toMatchObject({ type: "link_artifact", merged: true });
  });
  it("check failure wakes the room and maps to ci_failed", () => {
    expect(plan("check_run", checkFailed)).toMatchObject([
      { type: "wake_room", reason: "check_completed", conclusion: "failure" },
    ]);
    const ev = parseGitHubEvent("check_run", checkFailed);
    expect(ev && githubEventToWake(ev)?.reason).toBe("ci_failed");
  });
  it("unbound repos plan nothing", () => {
    const ev = parseGitHubEvent("issues", { ...issuesOpened, repository: { full_name: "x/y" } });
    expect(ev && planGitHubActions(ev, bindings)).toEqual([]);
  });
});
