import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { escapeTomlString, RoomPage } from "../console/RoomPage";
import { LeaseCountdown } from "../console/room/LeaseCountdown";
import { RoomHeader, type RoomConnectionStatus } from "../console/room/RoomHeader";
import { I18nProvider } from "../shared/i18n";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";
import { mountHost, type Host } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const ORG_ID = "org_m2_room_ux";
const ROOM_ID = "room_m2_room_ux";

let consoleRooms: Array<{
  id: string;
  name: string;
  department_id: string | null;
  status: string;
  created_at: string;
}> = [];
const openNewRoomModal = vi.fn();
const refreshRooms = vi.fn(async () => {});

vi.mock("../console/ConsoleLayout", () => ({
  useConsole: () => ({
    orgId: ORG_ID,
    user: {
      id: "usr_owner_1",
      display_name: "Casey Lin",
      email: "casey@kumiro.example",
      provider: "github",
    },
    activeWorkspace: {
      id: ORG_ID,
      name: "Kumiro Studio",
      slug: "kumiro-studio",
      status: "active",
      role: "owner",
    },
    workspaces: [],
    rooms: consoleRooms,
    refreshRooms,
    switchWorkspace: () => {},
    openNewRoomModal,
  }),
}));

const sendTypingMock = vi.fn();
let socketStatus: "connecting" | "live" | "reconnecting" | "fallback" = "live";
vi.mock("../console/useRoomSocket", () => ({
  useRoomSocket: () => ({
    status: socketStatus,
    reconnectNow: () => {},
    sendTyping: sendTypingMock,
  }),
}));

let host: ReturnType<typeof mountHost>;

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flush(ticks = 12) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function byTestId(root: Host, id: string): Host {
  const node = root.all().find((n) => n.attributes["data-testid"] === id);
  if (!node) throw new Error(`Missing data-testid="${id}" in:\n${root.text()}`);
  return node;
}

function maybeTestId(root: Host, id: string): Host | undefined {
  return root.all().find((n) => n.attributes["data-testid"] === id);
}

async function click(root: Host, node: Host) {
  const ev = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    root.dispatchEvent(ev);
  });
}

async function setInput(root: Host, node: Host, value: string) {
  node.setAttribute("value", value);
  const ev = new Event("input", { bubbles: true });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    root.dispatchEvent(ev);
  });
}

async function keyDown(
  root: Host,
  node: Host,
  opts: { key: string; shiftKey?: boolean; isComposing?: boolean },
) {
  const ev = new Event("keydown", { bubbles: true, cancelable: true });
  Object.assign(ev, {
    key: opts.key,
    shiftKey: Boolean(opts.shiftKey),
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: Boolean(opts.isComposing),
  });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    root.dispatchEvent(ev);
  });
}

function setupGlobals(width: number) {
  const store = new Map<string, string>();
  Object.assign(window, {
    innerWidth: width,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
    },
    matchMedia: (q: string) =>
      Object.assign(new EventTarget(), {
        matches: q.includes("1440") ? width >= 1440 : width >= 1024,
      }),
    location: { search: "", href: "https://console.kumiro.example/app/rooms", assign: vi.fn() },
  });
  const origText = document.createTextNode.bind(document);
  Object.assign(document, {
    cookie: "",
    createTextNode: (text: string) => {
      const node = origText(text);
      Object.defineProperty(node, "nodeValue", {
        configurable: true,
        get: () => node.textContent,
        set: (v: unknown) => {
          node.textContent = v == null ? "" : String(v);
        },
      });
      return node;
    },
  });
  saveSession({
    orgId: ORG_ID,
    token: "tok_test_session",
    expiresAt: "2099-01-01T00:00:00Z",
    workspaces: [
      { id: ORG_ID, name: "Kumiro Studio", slug: "kumiro-studio", status: "active", role: "owner" },
    ],
    user: {
      id: "usr_owner_1",
      display_name: "Casey Lin",
      email: "casey@kumiro.example",
      provider: "github",
    },
  });
}

interface MockOpts {
  memberCount?: number;
  hasMore?: boolean;
  linkedRepos?: unknown[];
  packs?: Array<{ pack_id: string }>;
  leases?: Array<Record<string, unknown>>;
  tasks?: Array<Record<string, unknown>>;
  events?: Array<Record<string, unknown>>;
}

function createFetchMock(opts: MockOpts = {}) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const count = opts.memberCount ?? 2;
  const members = Array.from({ length: count }, (_, i) => ({
    employee_id: `emp_${i + 1}`,
    display_name: i === 0 ? "Claude Lead" : i === 1 ? "Gemini Reviewer" : `Agent ${i + 1}`,
    status: "active",
    joined_at: "2026-12-17T00:00:00Z",
  }));
  const presence = members.map((m, i) => ({
    employee_id: m.employee_id,
    state: i === 0 ? "online" : "offline",
    active_work_count: 0,
  }));
  const initialEvents = opts.events ?? [
    {
      event_id: "evt_10",
      seq: 10,
      type: "room.message",
      data: {
        actor_type: "agent",
        actor_id: "emp_1",
        actor_name: "Claude Lead",
        body: "Hello **world**",
        created_at: "2026-12-17T10:00:00Z",
      },
    },
  ];
  const comments: Array<Record<string, unknown>> = [
    {
      id: "tcmt_1",
      org_id: ORG_ID,
      room_id: ROOM_ID,
      task_id: "task_1",
      actor_type: "human",
      actor_id: "usr_owner_1",
      actor_name: "Casey Lin",
      body: "Initial review note",
      created_at: "2026-12-17T10:05:00Z",
    },
  ];

  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const parsedBody =
      typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, url, body: parsedBody });

    if (url.endsWith(`/rooms/${ROOM_ID}`) && method === "GET") {
      return jsonRes({
        room: {
          id: ROOM_ID,
          name: "general",
          department_id: null,
          status: "active",
          created_at: "2026-12-17T00:00:00Z",
        },
        head_seq: 10,
        members,
        presence,
        task_counts: [],
      });
    }
    if (url.includes("/messages/search")) {
      return jsonRes({
        items: [{ seq: 10, body: "Hello **world**", snippet: "Hello **world**" }],
        query: "Hello",
      });
    }
    if (url.includes(`/rooms/${ROOM_ID}/messages`) && method === "GET") {
      if (url.includes("before=10")) {
        return jsonRes({
          room_id: ROOM_ID,
          head_seq: 10,
          has_more: false,
          events: [
            {
              event_id: "evt_5",
              seq: 5,
              type: "room.message",
              data: {
                actor_type: "human",
                actor_id: "usr_owner_1",
                actor_name: "Casey Lin",
                body: "Earlier msg",
                created_at: "2026-12-17T09:00:00Z",
              },
            },
          ],
        });
      }
      return jsonRes({
        room_id: ROOM_ID,
        head_seq: 10,
        has_more: Boolean(opts.hasMore),
        events: initialEvents,
      });
    }
    if (
      url.includes(`/rooms/${ROOM_ID}/messages`) &&
      method === "POST" &&
      !url.includes("/reactions")
    ) {
      const b = (parsedBody as { body?: string })?.body ?? "";
      return jsonRes({
        duplicate: false,
        event: {
          event_id: `evt_${Date.now()}`,
          seq: 11,
          type: "room.message",
          data: {
            actor_type: "human",
            actor_id: "usr_owner_1",
            actor_name: "Casey Lin",
            body: b,
            created_at: "2026-12-17T10:10:00Z",
          },
        },
      });
    }
    if (url.includes("/reactions") && method === "GET") return jsonRes({ items: [] });
    if (url.includes("/reactions") && (method === "POST" || method === "DELETE")) {
      return jsonRes({ ok: true, seq: 10, emoji: "👍" });
    }
    if (url.includes("/read-receipts")) return jsonRes({ items: [] });
    if (url.includes("/read-receipt") && method === "PUT") {
      return jsonRes({ ok: true, room_id: ROOM_ID, user_id: "usr_owner_1", last_read_seq: 10 });
    }
    if (url.includes("/threads")) return jsonRes({ items: [] });
    if (url.includes("/ops/board")) return jsonRes({ tasks: [] });
    if (url.includes("/tasks/task_1/comments") && method === "GET") {
      return jsonRes({ items: comments, next_cursor: null });
    }
    if (url.includes("/tasks/task_1/comments") && method === "POST") {
      const b = (parsedBody as { body?: string })?.body ?? "";
      const created = {
        id: "tcmt_2",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        task_id: "task_1",
        actor_type: "human",
        actor_id: "usr_owner_1",
        actor_name: "Casey Lin",
        body: b,
        created_at: "2026-12-17T10:06:00Z",
      };
      comments.push(created);
      return jsonRes({ comment: created }, 201);
    }
    if (url.endsWith("/tasks/task_1") && method === "GET") {
      return jsonRes({
        task: {
          id: "task_1",
          title: "Ship release",
          objective: "Verify checks",
          state: "QUEUED",
          creator_type: "human",
          creator_id: "usr_owner_1",
          assignee_id: null,
          room_id: ROOM_ID,
          completion_policy: "ARTIFACT_APPROVED",
          handoff_count: 0,
          human_review_required: 0,
          pause_reason: null,
          created_at: "2026-12-17T00:00:00Z",
          updated_at: "2026-12-17T00:00:00Z",
        },
        dependencies: [],
        artifacts: [],
        reviews: [],
        approvals: [],
      });
    }
    if (url.includes("/tasks") && method === "GET")
      return jsonRes({ items: opts.tasks ?? [], next_cursor: null });
    if (url.includes("/leases")) return jsonRes({ leases: opts.leases ?? [] });
    if (url.includes("/memory")) return jsonRes({ notes: [] });
    if (url.includes("/employees")) return jsonRes({ items: [], next_cursor: null });
    if (url.includes("/github/repos")) return jsonRes({ repos: opts.linkedRepos ?? [] });
    if (url.includes("/packs")) return jsonRes({ installations: opts.packs ?? [] });
    if (url.includes("/elicitations")) return jsonRes({ elicitations: [] });
    if (url.includes("/collab/artifacts")) return jsonRes({ items: [] });
    if (url.includes("/controls") && method === "POST") {
      return jsonRes({
        ok: true,
        action: "pause",
        room_state: "paused",
        seq: 12,
        event_id: "evt_12",
      });
    }
    return jsonRes({});
  });
  return { fn, calls };
}

async function renderRoom(initialPath = `/app/rooms/${ROOM_ID}`) {
  await act(async () => {
    host.root.render(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={[initialPath]}>
              <Routes>
                <Route path="/app/rooms" element={<RoomPage />} />
                <Route path="/app/rooms/:roomId" element={<RoomPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
  });
  await flush();
}

beforeEach(() => {
  host = mountHost();
  socketStatus = "live";
  consoleRooms = [
    {
      id: ROOM_ID,
      name: "general",
      department_id: null,
      status: "active",
      created_at: "2026-12-17T00:00:00Z",
    },
  ];
  openNewRoomModal.mockReset();
  refreshRooms.mockReset();
  sendTypingMock.mockReset();
});

afterEach(async () => {
  await act(async () => host.root.unmount());
  clearSession();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("M2 Room UX: layout, tabs, timer, header, composer, chat & governance", () => {
  it("defaults stageOpen false at 1280px and true at 1440px, and opens Members bottom sheet on tablet +{N} click", async () => {
    setupGlobals(1280);
    vi.stubGlobal("fetch", createFetchMock({ memberCount: 6 }).fn);
    await renderRoom();
    expect(maybeTestId(host.container, "room-right-stage")).toBeUndefined();

    await act(async () => host.root.unmount());
    host = mountHost();
    setupGlobals(1440);
    vi.stubGlobal("fetch", createFetchMock({ memberCount: 6 }).fn);
    await renderRoom();
    expect(byTestId(host.container, "room-right-stage").attributes["data-stage-mode"]).toBe("wide");

    await act(async () => host.root.unmount());
    host = mountHost();
    setupGlobals(768);
    vi.stubGlobal("fetch", createFetchMock({ memberCount: 6 }).fn);
    await renderRoom();
    expect(maybeTestId(host.container, "room-right-stage")).toBeUndefined();
    const overflow = byTestId(host.container, "header-members-overflow");
    expect(overflow.text()).toBe("+2");
    await click(host.container, overflow);
    await flush();
    const stage = byTestId(host.container, "room-right-stage");
    expect(stage.attributes["data-stage-mode"]).toBe("compact");
    expect(byTestId(host.container, "stage-tab-members").attributes["aria-selected"]).toBe("true");
  });

  it("renders at most 4 stage tabs and never mixes Code & Leases with Script & Media", async () => {
    setupGlobals(1440);
    vi.stubGlobal("fetch", createFetchMock().fn);
    await renderRoom();
    const tabsBase = byTestId(host.container, "room-stage-tablist")
      .all()
      .filter((n) => n.attributes.role === "tab");
    expect(tabsBase.length).toBe(3);

    await act(async () => host.root.unmount());
    host = mountHost();
    setupGlobals(1440);
    vi.stubGlobal("fetch", createFetchMock({ linkedRepos: [{ full_name: "acme/app" }] }).fn);
    await renderRoom();
    const tabsDev = byTestId(host.container, "room-stage-tablist")
      .all()
      .filter((n) => n.attributes.role === "tab");
    expect(tabsDev.length).toBe(4);
    expect(maybeTestId(host.container, "stage-tab-code")).toBeDefined();
    expect(maybeTestId(host.container, "stage-tab-media")).toBeUndefined();

    await act(async () => host.root.unmount());
    host = mountHost();
    setupGlobals(1440);
    vi.stubGlobal("fetch", createFetchMock({ packs: [{ pack_id: "creator-studio" }] }).fn);
    await renderRoom();
    const tabsCreator = byTestId(host.container, "room-stage-tablist")
      .all()
      .filter((n) => n.attributes.role === "tab");
    expect(tabsCreator.length).toBe(4);
    expect(maybeTestId(host.container, "stage-tab-media")).toBeDefined();
    expect(maybeTestId(host.container, "stage-tab-code")).toBeUndefined();
    const tabText = byTestId(host.container, "room-stage-tablist").text();
    expect(tabText).not.toContain("Swarm");
    expect(tabText).not.toContain("Live Doc");
  });

  it("ticks LeaseCountdown independently and keeps RoomPage.tsx free of 1s setInterval and <= 600 LOC/file", async () => {
    const roomPageSrc = readFileSync(resolve(__dirname, "../console/RoomPage.tsx"), "utf8");
    expect(roomPageSrc).not.toMatch(/setInterval\s*\(/);
    expect(roomPageSrc).toContain("@ai-company/ui/ConfirmDialog");
    expect(roomPageSrc).toContain("isFeatureDisabledError");
    expect(roomPageSrc.split(/\r?\n/).length).toBeLessThanOrEqual(600);

    const roomDir = resolve(__dirname, "../console/room");
    for (const file of readdirSync(roomDir)) {
      const lines = readFileSync(resolve(roomDir, file), "utf8").split(/\r?\n/).length;
      expect(lines, `room/${file} exceeds 600 LOC`).toBeLessThanOrEqual(600);
    }

    vi.useFakeTimers();
    const base = Date.parse("2026-12-17T12:00:00Z");
    vi.setSystemTime(base);
    setupGlobals(1280);
    await act(async () => {
      host.root.render(<LeaseCountdown expiresAt="2026-12-17T12:01:05Z" />);
    });
    expect(byTestId(host.container, "lease-countdown").text()).toBe("01:05");
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(byTestId(host.container, "lease-countdown").text()).toBe("01:02");
  });

  it("renders honest Online / Reconnecting… / Offline connection badge", async () => {
    setupGlobals(1280);
    const cases: Array<[RoomConnectionStatus, string]> = [
      ["live", "Online"],
      ["reconnecting", "Reconnecting…"],
      ["fallback", "Reconnecting…"],
      ["offline", "Offline"],
    ];
    for (const [status, expected] of cases) {
      await act(async () => {
        host.root.render(
          <I18nProvider>
            <RoomHeader
              roomName="general"
              isPaused={false}
              pauseBusy={false}
              exportBusy={false}
              connectionStatus={status}
              members={[]}
              presenceMap={new Map()}
              stageOpen={false}
              onReconnect={() => {}}
              onSelectAgent={() => {}}
              onOpenMembers={() => {}}
              onAddAgent={() => {}}
              onToggleDetails={() => {}}
              onExport={() => {}}
              onRequestArchive={() => {}}
              onRequestEmergencyStop={() => {}}
              onResumeRoom={() => {}}
            />
          </I18nProvider>,
        );
      });
      const badge = byTestId(host.container, "room-connection-badge").text();
      expect(badge).toBe(expected);
      expect(badge).not.toContain("LIVE WS");
      expect(badge).not.toContain("FALLBACK POLL");
    }
  });

  it("enforces composer text-[16px], no Zero-Trust link, Enter sends, Shift+Enter keeps draft, rejects >10 MB files, and exposes only /task & /note", async () => {
    setupGlobals(1280);
    const mock = createFetchMock({ memberCount: 3 });
    vi.stubGlobal("fetch", mock.fn);
    await renderRoom();

    const textarea = host.container.all().find((n) => n.tagName === "textarea")!;
    expect(textarea.attributes.class).toContain("text-[16px]");
    expect(host.container.text()).not.toContain("Zero-Trust");

    await setInput(host.container, textarea, "/");
    await flush(3);
    const slashText = byTestId(host.container, "slash-command-popover").text();
    expect(slashText).toContain("/task");
    expect(slashText).toContain("/note");
    expect(slashText).not.toContain("/assign");
    expect(slashText).not.toContain("/handoff");

    await setInput(host.container, textarea, "@all check this");
    await flush(3);
    expect(byTestId(host.container, "composer-broadcast-hint").text()).toContain("3");

    await keyDown(host.container, textarea, { key: "Enter", shiftKey: true });
    await flush(3);
    expect(
      mock.calls.filter((c) => c.method === "POST" && c.url.endsWith("/messages")).length,
    ).toBe(0);

    await setInput(host.container, textarea, "Ship it now");
    await keyDown(host.container, textarea, { key: "Enter" });
    await flush();
    expect(
      mock.calls.filter((c) => c.method === "POST" && c.url.endsWith("/messages")).length,
    ).toBe(1);

    const fileInput = byTestId(host.container, "composer-file-input");
    const bigFile = new File(["x"], "huge.png", { type: "image/png" });
    Object.defineProperty(bigFile, "size", { value: 11 * 1024 * 1024 });
    Object.defineProperty(fileInput, "files", { value: [bigFile], configurable: true });
    const changeEv = new Event("change", { bubbles: true });
    Object.defineProperty(changeEv, "target", { value: fileInput });
    await act(async () => {
      host.container.dispatchEvent(changeEv);
    });
    await flush(3);
    expect(byTestId(host.container, "composer-file-error").text()).toContain("10 MB");
  });

  it("toggles reactions, searches messages, paginates backward with before=, and loads/posts task_comments", async () => {
    setupGlobals(1440);
    const mock = createFetchMock({
      hasMore: true,
      tasks: [
        {
          id: "task_1",
          title: "Ship release",
          state: "QUEUED",
          assignee_id: null,
          room_id: ROOM_ID,
          handoff_count: 0,
          pause_reason: null,
          updated_at: "2026-12-17T00:00:00Z",
        },
      ],
    });
    vi.stubGlobal("fetch", mock.fn);
    await renderRoom();

    // Reaction add then remove
    await click(host.container, byTestId(host.container, "emoji-picker-trigger-10"));
    await click(host.container, byTestId(host.container, "react-option-10-👍"));
    await flush();
    expect(
      mock.calls.some((c) => c.method === "POST" && c.url.includes("/messages/10/reactions")),
    ).toBe(true);
    await click(host.container, byTestId(host.container, "reaction-pill-10-👍"));
    await flush();
    expect(
      mock.calls.some((c) => c.method === "DELETE" && c.url.includes("/messages/10/reactions/")),
    ).toBe(true);

    // Search
    await click(host.container, byTestId(host.container, "room-search-toggle"));
    await setInput(host.container, byTestId(host.container, "room-search-input"), "Hello");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    await flush();
    expect(
      mock.calls.some((c) => c.url.includes("/messages/search") && c.url.includes("q=Hello")),
    ).toBe(true);

    // Backward pagination
    await click(host.container, byTestId(host.container, "load-earlier-btn"));
    await flush();
    expect(
      mock.calls.some((c) => c.url.includes("/messages?") && c.url.includes("before=10")),
    ).toBe(true);
    expect(host.container.text()).toContain("Earlier msg");

    // Task detail modal & comments
    await click(host.container, byTestId(host.container, "stage-task-task_1"));
    await flush();
    expect(host.container.text()).toContain("Initial review note");
    await setInput(host.container, byTestId(host.container, "task-comment-input"), "Looks good");
    const commentForm = byTestId(host.container, "task-detail-modal")
      .all()
      .find((n) => n.tagName === "form")!;
    const submitEv = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(submitEv, "target", { value: commentForm });
    await act(async () => {
      host.container.dispatchEvent(submitEv);
    });
    await flush();
    expect(
      mock.calls.some((c) => c.method === "POST" && c.url.includes("/tasks/task_1/comments")),
    ).toBe(true);
    expect(host.container.text()).toContain("Looks good");
  });

  it("gates Emergency Stop behind ConfirmDialog and renders zero forbidden jargon", async () => {
    setupGlobals(1440);
    const mock = createFetchMock();
    vi.stubGlobal("fetch", mock.fn);
    await renderRoom();

    await click(host.container, byTestId(host.container, "header-overflow-btn"));
    await click(host.container, byTestId(host.container, "menu-emergency-stop"));
    await flush();
    expect(mock.calls.some((c) => c.url.includes("/controls"))).toBe(false);
    expect(byTestId(host.container, "confirm-dialog").attributes.role).toBe("alertdialog");

    await click(host.container, byTestId(host.container, "confirm-dialog-confirm"));
    await flush();
    const ctrl = mock.calls.find((c) => c.url.includes("/controls"));
    expect(ctrl).toBeDefined();
    expect((ctrl?.body as { action?: string })?.action).toBe("pause");

    const rendered = host.container.text();
    for (const forbidden of ["room_join", "room_heartbeat", "Hyperion", "placeholder-"]) {
      expect(rendered).not.toContain(forbidden);
    }
    expect(rendered).not.toMatch(/\b(V7|V10)\b/);
    expect(escapeTomlString('a"b')).toBe('a\\"b');
  });

  it("shows empty state with create button when workspace has zero rooms", async () => {
    consoleRooms = [];
    setupGlobals(1280);
    vi.stubGlobal("fetch", createFetchMock().fn);
    await renderRoom("/app/rooms");
    expect(host.container.text()).toContain("No rooms yet");
    await host.container.click("Create room");
    expect(openNewRoomModal).toHaveBeenCalledTimes(1);
  });
});
