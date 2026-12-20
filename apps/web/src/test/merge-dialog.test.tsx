import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { PullRequestsPage } from "../console/PullRequestsAndGovernancePages";
import { I18nProvider } from "../shared/i18n";
import { ToastProvider } from "../shared/ui";
import { mountHost } from "./react-host";

// React DOM checks for input event support once, before mountHost installs the test DOM.
vi.hoisted(() => {
  const document = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});
vi.mock("../console/ConsoleLayout", () => ({ useConsole: () => ({ orgId: "placeholder-org" }) }));

const task = { id: "placeholder-task", title: "Placeholder change", state: "REVIEW" };
const artifact = {
  id: "placeholder-artifact",
  canonical_version: 1,
  github_pr_number: 1,
  github_repo_full_name: "placeholder/placeholder",
  github_head_sha: "abc1234".padEnd(40, "0"),
};
const guidance =
  "Assign another active human member the room approver role, then ask them to approve this merge.";
const merge = vi.fn<(init: RequestInit) => Response>();
let host: ReturnType<typeof mountHost>;

beforeEach(async () => {
  host = mountHost();
  saveSession({
    orgId: "placeholder-org",
    token: "placeholder-session",
    expiresAt: "2099-01-01",
    workspaces: [],
    user: {
      id: "placeholder-user",
      display_name: "placeholder-name",
      email: "placeholder-user@example.invalid",
      provider: "github",
    },
  });
  merge.mockReset();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/orgs/placeholder-org", "");
    if (path === "/tasks") return Response.json({ items: [task] });
    if (path === `/tasks/${task.id}`) return Response.json({ task, artifacts: [artifact] });
    if (path === `/artifacts/${artifact.id}`) return new Response("+placeholder");
    if (path === `/artifacts/${artifact.id}/approve-merge`) return merge(init);
    throw new Error(`Unexpected request ${path}`);
  });
  await act(async () => {
    host.root.render(
      <I18nProvider>
        <ToastProvider>
          <PullRequestsPage />
        </ToastProvider>
      </I18nProvider>,
    );
  });
});

afterEach(async () => {
  await act(() => host.root.unmount());
  clearSession();
  vi.unstubAllGlobals();
});

it.each([guidance, undefined])(
  "renders the independent approver 409 inside the merge dialog (message: %s)",
  async (message) => {
    merge.mockReturnValueOnce(
      Response.json(
        {
          error: {
            code: "MERGE_BLOCKED",
            reasons: ["APPROVAL_REQUIRED", "NO_INDEPENDENT_APPROVER"],
            message,
          },
        },
        { status: 409 },
      ),
    );
    const view = host.container;
    await view.click("Approve & Merge");
    const dialog = view.all().find((node) => node.attributes.role === "dialog")!;
    const input = dialog.all().find((node) => node.tagName === "input")!;
    const confirm = "Approve & Merge (squash)";
    expect(view.button(confirm).attributes).toHaveProperty("disabled");
    input.setAttribute("value", artifact.github_head_sha.slice(0, 7));
    const event = new Event("input", { bubbles: true });
    Object.defineProperty(event, "target", { value: input });
    await act(async () => {
      view.dispatchEvent(event);
    });
    await view.click(confirm);
    expect(merge).toHaveBeenCalledOnce();
    expect(JSON.parse(String(merge.mock.calls[0]?.[0].body))).toEqual({
      head_sha: artifact.github_head_sha,
    });
    const alert = () =>
      dialog
        .all()
        .find((node) => node.attributes.role === "alert")
        ?.text();
    expect(alert()).toContain(guidance);
    expect(alert()).toContain("NO_INDEPENDENT_APPROVER");
    expect(view.text()).not.toContain("Merged PR");
    expect(view.text()).not.toContain("Zero self-approval (human approver gate)");

    merge.mockReturnValueOnce(
      Response.json({ error: { code: "MERGE_BLOCKED", reasons: ["CI_FAILED"] } }, { status: 409 }),
    );
    await view.click(confirm);
    expect(alert()).toContain("CI_FAILED");
    expect(alert()).not.toContain(guidance);
    await view.click("Cancel");
    await view.click("Approve & Merge");
    expect(view.text()).not.toContain("CI_FAILED");
  },
);
