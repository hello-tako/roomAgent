import { act, type ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createByokAgent } from "../api/agents";
import { clearSession, saveSession } from "../api/session";
import { ALL_CATALOG_AGENTS, buildMethodPayload } from "../console/agents/agent-catalog";
import { AgentManagementDrawer } from "../console/agents/AgentManagementDrawer";
import { UniversalConnectAgentModal } from "../console/agents/UniversalConnectAgentModal";
import { AgentsPage, TasksPage } from "../console/TasksAndAgentsPages";
import { AgentLogo } from "../shared/agent-logos";
import { I18nProvider } from "../shared/i18n";
import { ToastProvider } from "../shared/ui";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const ORG = "org_m2_t027";
const ROOMS = [{ id: "room_1", name: "general" }];

vi.mock("../console/ConsoleLayout", () => ({
  useConsole: () => ({ orgId: ORG, rooms: ROOMS }),
}));

let host: ReturnType<typeof mountHost>;

const byId = (root: Host, id: string) => {
  const n = root.all().find((x) => x.attributes["data-testid"] === id);
  if (!n) throw new Error(`Missing data-testid="${id}"`);
  return n;
};
const hasId = (root: Host, id: string) =>
  root.all().some((x) => x.attributes["data-testid"] === id);

async function click(target: Host) {
  const ev = new Event("click", { bubbles: true });
  Object.defineProperty(ev, "target", { value: target });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
}

async function setVal(el: Host, val: string, kind: "input" | "change" = "input") {
  const tracked = el as Host & { _valueTracker?: { setValue: (v: string) => void } };
  const prev = el.attributes.value ?? "";
  el.setAttribute("value", val);
  tracked._valueTracker?.setValue(prev);
  const ev = new Event(kind, { bubbles: true });
  Object.defineProperty(ev, "target", { value: el });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
}

async function submitForm(form: Host) {
  const ev = new Event("submit", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: form });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

let renderKey = 0;

async function render(el: ReactElement, route = "/app/agents", lang?: "en" | "vi" | "ja") {
  renderKey += 1;
  (window.location as unknown as { search?: string }).search = lang ? `?lang=${lang}` : "";
  await act(async () => {
    host.root.render(
      <MemoryRouter key={renderKey} initialEntries={[route]}>
        <I18nProvider key={renderKey}>
          <ToastProvider>{el}</ToastProvider>
        </I18nProvider>
      </MemoryRouter>,
    );
  });
  await flush();
}

function assertNoForbiddenCopy(text: string) {
  expect(text).not.toMatch(
    /\broom_join\b|\broom_heartbeat\b|\bplaceholder-[a-z0-9_-]*|\bcoming soon\b|sắp ra mắt|\bJOIN-94\b/i,
  );
}

beforeEach(() => {
  host = mountHost();
  const proto = Host.prototype as unknown as { focus?: () => void };
  if (!proto.focus) proto.focus = () => undefined;
  if (!Object.getOwnPropertyDescriptor(Host.prototype, "nodeValue")) {
    Object.defineProperty(Host.prototype, "nodeValue", {
      configurable: true,
      get(this: Host) {
        return this.textContent;
      },
      set(this: Host, val: string) {
        this.textContent = String(val);
      },
    });
  }
  Object.assign(window, {
    clearTimeout,
    setInterval,
    clearInterval,
    location: { protocol: "https:", hostname: "console.kumiro.example", assign: vi.fn() },
    matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
  });
  vi.stubGlobal("navigator", {
    languages: ["en-US"],
    language: "en-US",
    clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
  saveSession({
    orgId: ORG,
    token: "tok_test_session",
    expiresAt: "2099-01-01T00:00:00Z",
    workspaces: [],
    user: {
      id: "usr_1",
      display_name: "Test User",
      email: "user@example.invalid",
      provider: "github",
    },
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    host.root.unmount();
  });
  clearSession();
  vi.unstubAllGlobals();
});

describe("M2-T027 UniversalConnectAgentModal & agent-logos", () => {
  it("opens on Personal Agents tab, renders featured 3, toggles Hark modes, and uses scrollable tablist", async () => {
    await render(<UniversalConnectAgentModal open orgId={ORG} rooms={ROOMS} onClose={vi.fn()} />);

    const tablist = byId(host.container, "connect-agent-tablist");
    expect(tablist.attributes.class).toContain("overflow-x-auto");
    expect(tablist.attributes.class).toContain("whitespace-nowrap");
    expect(tablist.attributes.class).toContain("shrink-0");
    expect(tablist.attributes.class).toContain("min-h-[44px]");
    expect(tablist.attributes.class).toContain("items-center");
    expect(tablist.attributes.class).not.toContain("grid-cols-3");
    const modal = byId(host.container, "connect-agent-modal");
    const modalBox = modal.children.find((n) => n.attributes.class?.includes("max-h-[90vh]"));
    expect(modalBox?.attributes.class).toContain("overflow-hidden");
    expect(modalBox?.attributes.class).not.toContain("overflow-y-auto");
    expect(byId(host.container, "connect-tab-personal").attributes["aria-selected"]).toBe("true");

    const featured = byId(host.container, "featured-personal-agents");
    expect(featured.text()).toContain("Meta Muse");
    expect(featured.text()).toContain("Manus Cue");
    expect(featured.text()).toContain("Hark");

    const harkCard = byId(host.container, "agent-card-hark");
    expect(harkCard.attributes.role).toBeUndefined();
    expect(harkCard.attributes.tabindex).toBeUndefined();
    const hasNestedButton = (node: Host, insideInteractive = false): boolean => {
      const isInteractive = node.tagName === "button" || node.attributes.role === "button";
      if (isInteractive && insideInteractive) return true;
      return node.children.some((c) => hasNestedButton(c, insideInteractive || isInteractive));
    };
    expect(hasNestedButton(harkCard)).toBe(false);
    expect(harkCard.text()).toContain("Email / Periodic");
    await click(byId(host.container, "hark-card-mode-custom"));
    expect(byId(host.container, "agent-card-hark").text()).toContain("Instant wake");
    expect(hasId(host.container, "connect-detail-hark")).toBe(false);

    await click(byId(host.container, "agent-card-hark"));
    const scopes = byId(host.container, "hark-custom-scopes").text();
    for (const s of ["room.read", "room.message.send", "task.read", "task.update"]) {
      expect(scopes).toContain(s);
    }
    await click(byId(host.container, "hark-detail-mode-pro"));
    expect(hasId(host.container, "hark-custom-scopes")).toBe(false);
    assertNoForbiddenCopy(host.container.text());
  });

  it("shows Telegram bot-to-bot warning, distinct VS Code SVG, FPT AI / Neo first in BYOK, and inline mode", async () => {
    await render(<UniversalConnectAgentModal open orgId={ORG} roomId="room_1" onClose={vi.fn()} />);

    await click(byId(host.container, "connect-tab-chat"));
    assertNoForbiddenCopy(host.container.text());
    await click(byId(host.container, "agent-card-telegram"));
    const warn = byId(host.container, "telegram-bot-warning");
    expect(warn.text()).toContain("Bot A");
    expect(warn.text()).toContain("Bot B");
    expect(warn.attributes.class).toContain("--k-warning-soft");
    expect(warn.attributes.class).toContain("--k-warning-border");
    expect(warn.attributes.class).toContain("--k-warning");

    await click(byId(host.container, "connect-tab-coding"));
    assertNoForbiddenCopy(host.container.text());
    const vscSvg = byId(host.container, "agent-card-vscode")
      .all()
      .find((n) => n.tagName === "svg");
    expect(vscSvg?.attributes["data-icon"]).toBe("vscode");
    expect(vscSvg?.attributes["aria-label"]).toBe("Visual Studio Code");

    await click(byId(host.container, "connect-tab-byok"));
    assertNoForbiddenCopy(host.container.text());
    const presets = host.container
      .all()
      .filter((n) => n.attributes["data-testid"]?.startsWith("byok-preset-"));
    expect(presets[0]?.attributes["data-testid"]).toBe("byok-preset-fpt-neo");
    const baseUrlInput = host.container.all().find((n) => n.attributes.id === "byok-base-url");
    expect(baseUrlInput?.attributes.value).toBe("https://token-api.fpt.ai/v1");

    await render(
      <>
        <AgentLogo id="vscode" />
        <AgentLogo id="copilot" />
      </>,
    );
    const paths = host.container
      .all()
      .filter((n) => n.tagName === "path")
      .map((n) => n.attributes.d);
    expect(paths[0]).not.toBe(paths[1]);

    await render(<UniversalConnectAgentModal mode="inline" orgId={ORG} rooms={ROOMS} />);
    expect(hasId(host.container, "connect-agent-inline")).toBe(true);
    expect(hasId(host.container, "connect-agent-backdrop")).toBe(false);
  });

  it("invalidates pending BYOK saves on preset change and modal close", async () => {
    let resolveEmployee!: (response: Response) => void;
    const onAgentConnected = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === `/orgs/${ORG}/employees` && init?.method === "POST") {
          return new Promise<Response>((resolve) => {
            resolveEmployee = resolve;
          });
        }
        return Response.json({ id: "emp_byok", display_name: "Neo", status: "active" });
      }),
    );

    await render(
      <UniversalConnectAgentModal
        open
        orgId={ORG}
        roomId="room_1"
        onClose={vi.fn()}
        onAgentConnected={onAgentConnected}
      />,
    );
    await click(byId(host.container, "connect-tab-byok"));
    const byokKey = () => host.container.all().find((n) => n.attributes.id === "byok-api-key")!;
    await setVal(byokKey(), "secret-one");
    await submitForm(host.container.all().find((n) => n.tagName === "form")!);
    await click(byId(host.container, "byok-preset-anthropic"));
    expect(byokKey().attributes.value).toBe("");
    await act(async () => {
      resolveEmployee(Response.json({ id: "emp_byok", display_name: "Neo", status: "active" }));
    });
    await flush();
    expect(host.container.text()).not.toContain("24/7 runner saved");
    expect(onAgentConnected).not.toHaveBeenCalled();

    await setVal(byokKey(), "secret-two");
    await submitForm(host.container.all().find((n) => n.tagName === "form")!);
    await click(byId(host.container, "connect-agent-backdrop"));
    await flush();
    expect(onAgentConnected).not.toHaveBeenCalled();
  });

  it("disables copy while issuing, flips copied only after resolve, handles reject, and preserves connected state", async () => {
    let resolveCode!: (r: Response) => void;
    let presenceState = "offline";
    let issuedCount = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === `/orgs/${ORG}/rooms/room_1/invites` && init?.method === "POST") {
          return Response.json(
            { error: { code: "FEATURE_DISABLED", message: "Disabled" } },
            { status: 404 },
          );
        }
        if (path === `/orgs/${ORG}/employees` && init?.method === "POST") {
          issuedCount += 1;
          return Response.json({
            id: `emp_${issuedCount}`,
            display_name: "Meta Muse",
            status: "active",
          });
        }
        if (path.endsWith("/roles") || path.endsWith("/runtime-bindings"))
          return Response.json({ ok: true });
        if (path.endsWith("/members"))
          return Response.json({ room_id: "room_1", employee_id: "emp_1", duplicate: false });
        if (path.startsWith(`/orgs/${ORG}/employees/emp_`) && init?.method === "PATCH") {
          return Response.json({ id: "emp_1", display_name: "Meta Muse", status: "active" });
        }
        if (path.endsWith("/join-codes")) {
          return new Promise<Response>((res) => {
            resolveCode = res;
          });
        }
        if (path === `/orgs/${ORG}/employees/emp_1`) {
          return Response.json({
            id: "emp_1",
            display_name: "Meta Muse",
            status: "active",
            roles: [],
            permissions: ["room.read"],
          });
        }
        if (path === `/orgs/${ORG}/rooms/room_1`) {
          return Response.json({
            room: ROOMS[0],
            members: [],
            task_counts: [],
            head_seq: 1,
            presence: presenceState === "online" ? [{ employee_id: "emp_1", state: "online" }] : [],
          });
        }
        return Response.json({});
      }),
    );

    const onAgentConnected = vi.fn();
    await render(
      <UniversalConnectAgentModal
        open
        orgId={ORG}
        roomId="room_1"
        onClose={vi.fn()}
        onAgentConnected={onAgentConnected}
      />,
    );
    await click(byId(host.container, "agent-card-muse"));
    // Never auto-issues on card click
    expect(issuedCount).toBe(0);
    expect(byId(host.container, "copy-primary-payload").attributes).toHaveProperty("disabled");

    await click(byId(host.container, "issue-invite-btn"));
    await flush();
    expect(byId(host.container, "copy-primary-payload").attributes).toHaveProperty("disabled");
    expect(hasId(host.container, "primary-payload-pre")).toBe(false);
    expect(onAgentConnected).not.toHaveBeenCalled();

    presenceState = "online";
    await act(async () => {
      resolveCode(
        Response.json({ join_id: "j_1", code: "CODE-LIVE-42", expires_at: "2099-01-01T00:00:00Z" }),
      );
    });
    await flush();

    const pre = byId(host.container, "primary-payload-pre").text();
    expect(pre).toContain("CODE-LIVE-42");
    expect(pre).not.toContain("Issuing...");
    expect(pre).not.toContain("room_join");

    // Clipboard resolve vs reject
    let resolveClip!: () => void;
    const writeText = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((r) => {
            resolveClip = r;
          }),
      )
      .mockRejectedValueOnce(new Error("denied"));
    vi.stubGlobal("navigator", {
      languages: ["en-US"],
      language: "en-US",
      clipboard: { writeText },
    });

    const copyBtn = byId(host.container, "copy-primary-payload");
    await click(copyBtn);
    expect(byId(host.container, "copy-primary-payload").text()).toContain("Copy");
    expect(byId(host.container, "copy-primary-payload").text()).not.toContain("Copied");
    await act(async () => {
      resolveClip();
    });
    await flush();
    expect(byId(host.container, "copy-primary-payload").text()).toContain("Copied");

    // Switch away to Cue and back to Muse -> connected state must persist & onAgentConnected fires once
    expect(byId(host.container, "connect-status-radar").text()).toContain("Connected!");
    expect(onAgentConnected).toHaveBeenCalledTimes(1);
    expect(onAgentConnected).toHaveBeenCalledWith({ id: "emp_1", display_name: "Meta Muse" });
    await click(host.container.button("All agents"));
    await click(byId(host.container, "agent-card-cue"));
    await click(host.container.button("All agents"));
    await click(byId(host.container, "agent-card-muse"));
    expect(byId(host.container, "connect-status-radar").text()).toContain("Connected!");
    expect(onAgentConnected).toHaveBeenCalledTimes(1);

    // Second copy rejects -> stays "Copy" (not "Copied")
    await click(byId(host.container, "copy-primary-payload"));
    await flush();
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(byId(host.container, "copy-primary-payload").text()).not.toContain("Copied");
  });

  it("AgentManagementDrawer patches employee metadata and gates Suspend/Delete behind ConfirmDialog", async () => {
    const patches: unknown[] = [];
    let suspends = 0;
    let deletes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === `/orgs/${ORG}/employees/emp_9` && (!init?.method || init.method === "GET")) {
          return Response.json({
            id: "emp_9",
            display_name: "Muse Helper",
            status: "active",
            created_at: "2026-12-17T00:00:00Z",
            roles: [],
            permissions: ["room.read"],
            agent_kind: "personal",
            moderation_mode: "auto",
            description: "",
            system_prompt: "",
          });
        }
        if (path === `/orgs/${ORG}/employees/emp_9` && init?.method === "PATCH") {
          const body = JSON.parse(String(init.body));
          patches.push(body);
          return Response.json({
            id: "emp_9",
            status: "active",
            roles: [],
            permissions: [],
            ...body,
          });
        }
        if (path === `/orgs/${ORG}/employees/emp_9/suspension` && init?.method === "POST") {
          suspends += 1;
          return Response.json({ ok: true });
        }
        if (path === `/orgs/${ORG}/employees/emp_9` && init?.method === "DELETE") {
          deletes += 1;
          return Response.json({ ok: true });
        }
        return Response.json({});
      }),
    );

    await render(
      <AgentManagementDrawer open orgId={ORG} employeeId="emp_9" rooms={ROOMS} onClose={vi.fn()} />,
    );
    const modSel = host.container.all().find((n) => n.attributes.id === "dr-moderation")!;
    await setVal(modSel, "approve_before_post", "change");
    const form = host.container.all().find((n) => n.tagName === "form")!;
    await submitForm(form);
    await flush();
    expect(patches).toHaveLength(1);
    expect((patches[0] as { moderation_mode: string }).moderation_mode).toBe("approve_before_post");

    await click(byId(host.container, "drawer-tab-email"));
    assertNoForbiddenCopy(host.container.text());

    await click(byId(host.container, "drawer-tab-danger"));
    const suspendBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("Suspend agent"))!;
    await click(suspendBtn);
    expect(suspends).toBe(0);
    await click(byId(host.container, "confirm-dialog-confirm"));
    await flush();
    expect(suspends).toBe(1);

    const delBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("Delete agent"))!;
    await click(delBtn);
    expect(deletes).toBe(0);
    expect(byId(host.container, "confirm-dialog-confirm").attributes).toHaveProperty("disabled");
    await setVal(byId(host.container, "confirm-dialog-input"), "Muse Helper", "input");
    await click(byId(host.container, "confirm-dialog-confirm"));
    await flush();
    expect(deletes).toBe(1);
  });

  it("AgentsPage auto-opens modal on ?connect=1 and TasksPage preserves rank/due_at and gates PR tab on GitHub", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const path = new URL(input).pathname;
        if (path === `/orgs/${ORG}/employees`)
          return Response.json({ items: [], next_cursor: null });
        if (path === `/orgs/${ORG}/tasks`) {
          return Response.json({
            items: [
              {
                id: "tsk_b",
                title: "Second by rank",
                state: "QUEUED",
                assignee_id: null,
                room_id: "room_1",
                handoff_count: 0,
                pause_reason: null,
                updated_at: "2026-12-17T00:00:00Z",
              },
              {
                id: "tsk_a",
                title: "First by rank",
                state: "QUEUED",
                assignee_id: null,
                room_id: "room_1",
                handoff_count: 0,
                pause_reason: null,
                updated_at: "2026-12-17T00:00:00Z",
              },
            ],
            next_cursor: null,
          });
        }
        if (path === `/orgs/${ORG}/rooms/room_1/ops/board`) {
          return Response.json({
            tasks: [
              { task_id: "tsk_b", rank: 5, due_at: null, blocked_by: [] },
              { task_id: "tsk_a", rank: 1, due_at: "2026-12-25T12:00:00Z", blocked_by: [] },
            ],
            next_offset: null,
          });
        }
        if (path === `/orgs/${ORG}/github/repos`) return Response.json({ repositories: [] });
        return Response.json({});
      }),
    );

    await render(<AgentsPage />, "/app/agents?connect=1");
    expect(hasId(host.container, "connect-agent-modal")).toBe(true);
    expect(hasId(host.container, "agents-tab-directory")).toBe(true);
    expect(hasId(host.container, "agents-tab-runtime")).toBe(true);

    await render(<TasksPage />, "/app/tasks?tab=list");
    expect(hasId(host.container, "tasks-tab-prs")).toBe(false);
    expect(hasId(host.container, "tasks-tab-approvals")).toBe(true);
    const txt = host.container.text();
    expect(txt.indexOf("First by rank")).toBeLessThan(txt.indexOf("Second by rank"));
    expect(txt).toContain("2026-12-25");

    // When a GitHub repo is linked, Pull requests tab is shown
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const path = new URL(input).pathname;
        if (path === `/orgs/${ORG}/employees`)
          return Response.json({ items: [], next_cursor: null });
        if (path === `/orgs/${ORG}/tasks`) return Response.json({ items: [], next_cursor: null });
        if (path === `/orgs/${ORG}/rooms/room_1/ops/board`)
          return Response.json({ tasks: [], next_offset: null });
        if (path === `/orgs/${ORG}/github/repos`) {
          return Response.json({
            repositories: [
              {
                repo_full_name: "acme/app",
                installation_id: "1",
                default_branch: "main",
                installation_revoked: 0,
              },
            ],
          });
        }
        return Response.json({});
      }),
    );
    await render(<TasksPage />, "/app/tasks");
    expect(hasId(host.container, "tasks-tab-prs")).toBe(true);
  });

  it("confirms operator compensation review and hides normal commands once pending", async () => {
    let reviewPending = false;
    const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      const method = init?.method ?? "GET";
      if (path === `/orgs/${ORG}/employees`) return Response.json({ items: [], next_cursor: null });
      if (path === `/orgs/${ORG}/tasks` && method === "GET") {
        return Response.json({
          items: [
            {
              id: "tsk_review_candidate",
              title: "Review candidate",
              state: reviewPending ? "PAUSED" : "CREATED",
              assignee_id: null,
              room_id: "room_1",
              handoff_count: 0,
              human_review_required: reviewPending ? 1 : 0,
              pause_reason: reviewPending ? "COMPENSATION_PENDING" : null,
              updated_at: "2026-12-24T00:00:00Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (path === `/orgs/${ORG}/tasks/tsk_review_candidate` && method === "GET") {
        return Response.json({
          task: {
            id: "tsk_review_candidate",
            title: "Review candidate",
            objective: "Hold for an operator to review.",
            state: reviewPending ? "PAUSED" : "CREATED",
            creator_type: "human",
            creator_id: "usr_1",
            assignee_id: null,
            room_id: "room_1",
            completion_policy: "ARTIFACT_APPROVED",
            handoff_count: 0,
            human_review_required: reviewPending ? 1 : 0,
            pause_reason: reviewPending ? "COMPENSATION_PENDING" : null,
            created_at: "2026-12-24T00:00:00Z",
            updated_at: "2026-12-24T00:00:00Z",
          },
          dependencies: [],
          artifacts: [],
          reviews: [],
          approvals: [],
        });
      }
      if (
        path === `/orgs/${ORG}/tasks/tsk_review_candidate/compensation-review` &&
        method === "POST"
      ) {
        reviewPending = true;
        return Response.json({
          task_id: "tsk_review_candidate",
          state: "PAUSED",
          duplicate: false,
          human_review_required: 1,
          pause_reason: "COMPENSATION_PENDING",
        });
      }
      if (path === `/orgs/${ORG}/rooms/room_1/ops/board`) {
        return Response.json({ tasks: [], next_offset: null });
      }
      if (path === `/orgs/${ORG}/github/repos`) return Response.json({ repositories: [] });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    await render(<TasksPage />, "/app/tasks?tab=list");
    const row = host.container
      .all()
      .find((node) => node.tagName === "tr" && node.text().includes("Review candidate"));
    if (!row) throw new Error("Missing review candidate task row");
    await click(row);
    expect(hasId(host.container, "compensation-review-start")).toBe(true);
    expect(hasId(host.container, "compensation-review-pending")).toBe(false);

    await click(byId(host.container, "compensation-review-start"));
    const confirm = host.container
      .all()
      .find((node) => node.tagName === "button" && node.text().includes("Mark for review"));
    if (!confirm) throw new Error("Missing operator review confirmation button");
    await click(confirm);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/orgs/${ORG}/tasks/tsk_review_candidate/compensation-review`),
      expect.objectContaining({ method: "POST" }),
    );
    expect(hasId(host.container, "compensation-review-pending")).toBe(true);
    expect(hasId(host.container, "compensation-review-start")).toBe(false);
    expect(host.container.text()).toContain("Manual compensation review pending");
    expect(host.container.text()).not.toContain("Start / resume");
  });

  it("renders friendly unavailable banner on 404 FEATURE_DISABLED without role-permission blame", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: { code: "FEATURE_DISABLED", message: "Disabled" } },
          { status: 404 },
        ),
      ),
    );
    await render(<UniversalConnectAgentModal open orgId={ORG} roomId="room_1" onClose={vi.fn()} />);
    await click(byId(host.container, "agent-card-muse"));
    await click(byId(host.container, "issue-invite-btn"));
    await flush();
    const banner = byId(host.container, "connect-unavailable-banner").text();
    expect(banner).toContain("not enabled yet");
    expect(banner).not.toContain("Verify your role permissions");
    expect(banner).not.toContain("FEATURE_DISABLED");
  });

  it("gates removeRoom and deletePush behind ConfirmDialog in AgentManagementDrawer", async () => {
    let roomRemoved = false;
    let pushDeleted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        const method = init?.method ?? "GET";
        if (path === `/orgs/${ORG}/employees/emp_9` && method === "GET") {
          return Response.json({
            id: "emp_9",
            display_name: "Muse Helper",
            status: "active",
            created_at: "2026-12-17T00:00:00Z",
            roles: [],
            permissions: [],
            agent_kind: "personal",
          });
        }
        if (path === `/orgs/${ORG}/rooms/room_1` && method === "GET") {
          return Response.json({
            room: ROOMS[0],
            members: roomRemoved ? [] : [{ employee_id: "emp_9", display_name: "Muse Helper" }],
            task_counts: [],
            head_seq: 1,
            presence: [],
          });
        }
        if (path === `/orgs/${ORG}/rooms/room_1/controls` && method === "POST") {
          roomRemoved = true;
          return Response.json({ ok: true });
        }
        if (path === `/orgs/${ORG}/agents/emp_9/push-targets` && method === "GET") {
          return Response.json({
            targets: pushDeleted
              ? []
              : [
                  {
                    id: "pt_1",
                    kind: "webhook",
                    url: "https://agent.example/hook",
                    status: "active",
                  },
                ],
          });
        }
        if (path === `/orgs/${ORG}/agents/emp_9/push-targets/pt_1` && method === "DELETE") {
          pushDeleted = true;
          return Response.json({ ok: true, id: "pt_1" });
        }
        return Response.json({});
      }),
    );

    await render(
      <AgentManagementDrawer open orgId={ORG} employeeId="emp_9" rooms={ROOMS} onClose={vi.fn()} />,
    );
    await click(byId(host.container, "drawer-tab-rooms"));
    await flush();
    await click(byId(host.container, "drawer-remove-room-room_1"));
    expect(hasId(host.container, "confirm-dialog")).toBe(true);
    expect(roomRemoved).toBe(false);
    await click(byId(host.container, "confirm-dialog-confirm"));
    await flush();
    expect(roomRemoved).toBe(true);

    await click(byId(host.container, "drawer-tab-push"));
    await flush();
    await click(byId(host.container, "drawer-delete-push-pt_1"));
    expect(hasId(host.container, "confirm-dialog")).toBe(true);
    expect(pushDeleted).toBe(false);
    await click(byId(host.container, "confirm-dialog-confirm"));
    await flush();
    expect(pushDeleted).toBe(true);
  });

  it("localizes AgentManagementDrawer in VI and JA and resets confirm/prof on employee switch without spamming rooms", async () => {
    let roomFetches = 0;
    let resolveRoom1!: (r: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const path = new URL(input).pathname;
        if (path === `/orgs/${ORG}/employees/emp_1`) {
          return Response.json({
            id: "emp_1",
            display_name: "Alpha",
            status: "active",
            created_at: "2026-12-17T00:00:00Z",
            roles: [],
            permissions: [],
            agent_kind: "personal",
            description: "Old desc",
          });
        }
        if (path === `/orgs/${ORG}/employees/emp_2`) {
          return Response.json({
            id: "emp_2",
            display_name: "Beta",
            status: "suspended",
            created_at: "2026-12-17T00:00:00Z",
            roles: [],
            permissions: [],
            agent_kind: "coding",
            description: "New desc",
          });
        }
        if (path === `/orgs/${ORG}/rooms/room_1`) {
          roomFetches += 1;
          if (roomFetches === 1) {
            return new Promise<Response>((res) => {
              resolveRoom1 = res;
            });
          }
          return Response.json({
            room: ROOMS[0],
            members: [],
            task_counts: [],
            head_seq: 1,
            presence: [],
          });
        }
        if (path.endsWith("/runner")) return Response.json({ runner: null });
        return Response.json({});
      }),
    );

    await render(
      <AgentManagementDrawer
        open
        orgId={ORG}
        employeeId="emp_1"
        rooms={[{ id: "room_1", name: "general" }]}
        onClose={vi.fn()}
      />,
      "/app/agents",
      "vi",
    );
    expect(byId(host.container, "drawer-tab-profile").text()).toBe("Hồ sơ");
    expect(byId(host.container, "drawer-tab-danger").text()).toBe("Vùng nguy hiểm");
    expect(host.container.text()).toContain("Đang hoạt động");

    await render(
      <AgentManagementDrawer
        open
        orgId={ORG}
        employeeId="emp_2"
        rooms={[{ id: "room_1", name: "general" }]}
        onClose={vi.fn()}
      />,
      "/app/agents",
      "ja",
    );
    expect(byId(host.container, "drawer-tab-profile").text()).toBe("プロフィール");
    expect(byId(host.container, "drawer-tab-danger").text()).toBe("危険ゾーン");
    expect(host.container.text()).toContain("一時停止中");

    // Re-rendering with fresh rooms array of same IDs does not spam loadSec("rooms")
    const onClose = vi.fn();
    await act(async () => {
      host.root.render(
        <MemoryRouter key={99} initialEntries={["/app/agents"]}>
          <I18nProvider key={99}>
            <ToastProvider>
              <AgentManagementDrawer
                open
                orgId={ORG}
                employeeId="emp_1"
                rooms={[{ id: "room_1", name: "general" }]}
                onClose={onClose}
              />
            </ToastProvider>
          </I18nProvider>
        </MemoryRouter>,
      );
    });
    await flush();
    await click(byId(host.container, "drawer-tab-rooms"));
    await flush();
    expect(roomFetches).toBe(1);
    await act(async () => {
      host.root.render(
        <MemoryRouter key={99} initialEntries={["/app/agents"]}>
          <I18nProvider key={99}>
            <ToastProvider>
              <AgentManagementDrawer
                open
                orgId={ORG}
                employeeId="emp_1"
                rooms={[{ id: "room_1", name: "general" }]}
                onClose={onClose}
              />
            </ToastProvider>
          </I18nProvider>
        </MemoryRouter>,
      );
    });
    await flush();
    expect(roomFetches).toBe(1);

    // Switch employee mid-fetch: open confirm dialog & edit profile, then verify both reset and stale emp_1 room response is ignored
    await click(byId(host.container, "drawer-tab-profile"));
    const nameInput = host.container.all().find((n) => n.attributes.id === "dr-name")!;
    await setVal(nameInput, "Dirty Name", "input");
    await click(byId(host.container, "drawer-tab-danger"));
    const suspBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("一時停止"))!;
    await click(suspBtn);
    expect(hasId(host.container, "confirm-dialog")).toBe(true);
    await act(async () => {
      host.root.render(
        <MemoryRouter key={99} initialEntries={["/app/agents"]}>
          <I18nProvider key={99}>
            <ToastProvider>
              <AgentManagementDrawer
                open
                orgId={ORG}
                employeeId="emp_2"
                rooms={[{ id: "room_1", name: "general" }]}
                onClose={onClose}
              />
            </ToastProvider>
          </I18nProvider>
        </MemoryRouter>,
      );
    });
    await flush();
    expect(hasId(host.container, "confirm-dialog")).toBe(false);
    await click(byId(host.container, "drawer-tab-profile"));
    expect(host.container.all().find((n) => n.attributes.id === "dr-name")?.attributes.value).toBe(
      "Beta",
    );
    await click(byId(host.container, "drawer-tab-rooms"));
    await flush();
    await act(async () => {
      resolveRoom1(
        Response.json({
          room: ROOMS[0],
          members: [{ employee_id: "emp_1", display_name: "Alpha" }],
          task_counts: [],
          head_seq: 1,
          presence: [],
        }),
      );
    });
    await flush();
    expect(hasId(host.container, "drawer-remove-room-room_1")).toBe(false);

    // pickPreset replaces model on default/provider change, preserves custom model on same provider
    await click(byId(host.container, "drawer-tab-runner"));
    await flush();
    const presetSel = host.container.all().find((n) => n.attributes.id === "dr-preset")!;
    const modelInput = () => host.container.all().find((n) => n.attributes.id === "dr-model")!;
    await setVal(presetSel, "xai-grok", "change");
    expect(modelInput().attributes.value).toBe("grok-3");
    await setVal(presetSel, "deepseek", "change");
    expect(modelInput().attributes.value).toBe("deepseek-chat");
    await setVal(modelInput(), "my-custom-model", "input");
    expect(modelInput().attributes.value).toBe("my-custom-model");
    await setVal(presetSel, "groq", "change");
    expect(modelInput().attributes.value).toBe("my-custom-model");
    await setVal(presetSel, "anthropic", "change");
    expect(modelInput().attributes.value).toBe("claude-sonnet-4-5");
  });

  it("createByokAgent rolls back employee on upsertAgentRunner failure and bridge payload points to Integrations", async () => {
    const deleted: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        const method = init?.method ?? "GET";
        if (path === `/orgs/${ORG}/employees` && method === "POST") {
          return Response.json({ id: "emp_orphan", display_name: "Neo", status: "active" });
        }
        if (path.endsWith("/roles") || path.endsWith("/runtime-bindings"))
          return Response.json({ ok: true });
        if (path === `/orgs/${ORG}/employees/emp_orphan` && method === "PATCH")
          return Response.json({ id: "emp_orphan", display_name: "Neo", status: "active" });
        if (path === `/orgs/${ORG}/agents/emp_orphan/runner` && method === "PUT")
          return Response.json({ error: { message: "bad key" } }, { status: 400 });
        if (path === `/orgs/${ORG}/employees/emp_orphan` && method === "DELETE") {
          deleted.push(path);
          return Response.json({ ok: true });
        }
        return Response.json({});
      }),
    );

    await expect(
      createByokAgent(ORG, {
        displayName: "Neo",
        presetId: "fpt-neo",
        provider: "openai_compatible",
        iconId: "fpt-neo",
        roleId: "writing",
        baseUrl: "https://token-api.fpt.ai/v1",
        model: "DeepSeek-R1",
        apiKey: "bad",
        budgetUsd: "10",
      }),
    ).rejects.toThrow();
    expect(deleted).toEqual([`/orgs/${ORG}/employees/emp_orphan`]);

    const slack = ALL_CATALOG_AGENTS.find((a) => a.id === "slack")!;
    const en = buildMethodPayload(slack, slack.primaryMethod, {
      joinCode: "CODE-1",
      locale: "en",
    })!;
    const viText = buildMethodPayload(slack, slack.primaryMethod, {
      joinCode: "CODE-1",
      locale: "vi",
    })!;
    const jaText = buildMethodPayload(slack, slack.primaryMethod, {
      joinCode: "CODE-1",
      locale: "ja",
    })!;
    expect(en).toContain("/app/integrations");
    expect(en).not.toContain("Settings -> Connectors");
    expect(viText).toContain("Tích hợp");
    expect(jaText).toContain("連携");

    const muse = ALL_CATALOG_AGENTS.find((a) => a.id === "muse")!;
    const legacyPairing = buildMethodPayload(muse, muse.primaryMethod, {
      joinCode: "CODE-NR",
      locale: "en",
    })!;
    expect(legacyPairing).toContain("?mode=join_code");
    expect(legacyPairing).not.toContain("skill.md");

    const cue = ALL_CATALOG_AGENTS.find((a) => a.id === "cue")!;
    const legacyRemote = buildMethodPayload(cue, cue.primaryMethod, {
      joinCode: "CODE-NR",
      locale: "en",
    })!;
    expect(legacyRemote).toContain("https://api.kumiro.dev/mcp?mode=join_code");
    expect(legacyRemote).not.toContain("https://api.kumiro.dev/mcp" + "\n");

    const cursor = ALL_CATALOG_AGENTS.find((a) => a.id === "cursor")!;
    const legacyJson = buildMethodPayload(cursor, cursor.primaryMethod, {
      joinCode: "CODE-NR",
      locale: "en",
    })!;
    expect(legacyJson).toContain("https://api.kumiro.dev/mcp?mode=join_code");
  });

  it("requires a room for pairing invites, calls onProvisioned on close, and guards AgentsPage/TasksPage LOWs", async () => {
    let online = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        const method = init?.method ?? "GET";
        if (path === `/orgs/${ORG}/employees` && method === "POST") {
          return Response.json({ id: "emp_noroom", display_name: "Meta Muse", status: "active" });
        }
        if (path.endsWith("/roles") || path.endsWith("/runtime-bindings"))
          return Response.json({ ok: true });
        if (path === `/orgs/${ORG}/employees/emp_noroom` && method === "PATCH")
          return Response.json({ id: "emp_noroom", display_name: "Meta Muse", status: "active" });
        if (path.endsWith("/join-codes"))
          return Response.json({
            join_id: "j_1",
            code: "CODE-NR",
            expires_at: "2099-01-01T00:00:00Z",
          });
        if (path === `/orgs/${ORG}/employees` && method === "GET") {
          return Response.json({
            items: [
              {
                id: "emp_noroom",
                display_name: "Meta Muse",
                status: "active",
                created_at: "2026-12-17T00:00:00Z",
                online,
              },
              {
                id: "emp_susp",
                display_name: "Suspended Bot",
                status: "suspended",
                created_at: "2026-12-17T00:00:00Z",
                online: false,
              },
            ],
            next_cursor: null,
          });
        }
        if (path.endsWith("/sessions")) return Response.json({ sessions: [] });
        if (path === `/orgs/${ORG}/tasks` && method === "GET") {
          return Response.json({
            items: [
              {
                id: "tsk_1",
                title: "Demo",
                state: "QUEUED",
                assignee_id: null,
                room_id: "room_1",
                handoff_count: 0,
                pause_reason: null,
                updated_at: "2026-12-17T00:00:00Z",
              },
            ],
            next_cursor: null,
          });
        }
        if (path === `/orgs/${ORG}/tasks/tsk_1`)
          return Response.json({ error: { message: "boom" } }, { status: 500 });
        if (path.endsWith("/ops/board")) return Response.json({ tasks: [], next_offset: null });
        if (path.endsWith("/github/repos")) return Response.json({ repositories: [] });
        return Response.json({});
      }),
    );

    const onClose = vi.fn();
    const onProvisioned = vi.fn();
    online = true;
    await render(
      <UniversalConnectAgentModal
        open
        orgId={ORG}
        rooms={[]}
        onClose={onClose}
        onProvisioned={onProvisioned}
      />,
    );
    await click(byId(host.container, "connect-agent-backdrop"));
    expect(onProvisioned).not.toHaveBeenCalled();

    await click(byId(host.container, "agent-card-muse"));
    await click(byId(host.container, "issue-invite-btn"));
    await flush();
    expect(byId(host.container, "connect-unavailable-banner").text()).toContain("target room");
    expect(hasId(host.container, "connect-status-radar")).toBe(false);
    await click(byId(host.container, "connect-agent-backdrop"));
    expect(onProvisioned).not.toHaveBeenCalled();

    // Suspended agent hides Suspend button
    await render(<AgentsPage />, "/app/agents");
    const suspendBtns = host.container
      .all()
      .filter((n) => n.tagName === "button" && n.text() === "Suspend");
    expect(suspendBtns).toHaveLength(1);

    // TasksPage getTask failure surfaces error toast instead of rejecting
    await render(<TasksPage />, "/app/tasks?tab=list");
    const row = host.container.all().find((n) => n.tagName === "tr" && n.text().includes("Demo"))!;
    await click(row);
    await flush();
    expect(host.container.text()).toContain("boom");
  });
});
