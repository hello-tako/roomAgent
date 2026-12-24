import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { RoomMarkdown } from "../console/RoomMarkdown";
import { escapeTomlString, RoomPage } from "../console/RoomPage";
import { LeaseCountdown } from "../console/room/LeaseCountdown";
import { PendingApprovalCard } from "../console/room/PendingApprovalCard";
import { RoomHeader, type RoomConnectionStatus } from "../console/room/RoomHeader";
import { RoomMessageList } from "../console/room/RoomMessageList";
import { RoomRightStage } from "../console/room/RoomRightStage";
import { RoomTaskDetailModal, taskStateTone } from "../console/room/RoomTaskDetailModal";
import { RoomThreadPanel } from "../console/room/RoomThreadPanel";
import { StageDocsTab } from "../console/room/StageDocsTab";
import { uploadInlineAttachment } from "../console/room/room-api";
import { pickRoom } from "../console/room/room-i18n";
import { validateAttachmentFile } from "../console/room/room-utils";
import type { RoomEphemeralEvent, RoomSocketStatus } from "../console/useRoomSocket";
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
let socketStatus: RoomSocketStatus = "live";
let lastSocketOpts: {
  orgId: string;
  roomId: string;
  enabled: boolean;
  onSyncPending?: () => Promise<void>;
  onEphemeralEvent?: (ev: RoomEphemeralEvent) => void;
} | null = null;
const socketEnabledHistory: Array<{ roomId: string; enabled: boolean }> = [];
vi.mock("../console/useRoomSocket", () => ({
  useRoomSocket: (opts: {
    orgId: string;
    roomId: string;
    enabled: boolean;
    onSyncPending?: () => Promise<void>;
    onEphemeralEvent?: (ev: RoomEphemeralEvent) => void;
  }) => {
    lastSocketOpts = opts;
    socketEnabledHistory.push({ roomId: opts.roomId, enabled: opts.enabled });
    return {
      status: socketStatus,
      reconnectNow: () => {},
      sendTyping: sendTypingMock,
    };
  },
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
    if (url.includes("/github/repos")) return jsonRes({ repositories: opts.linkedRepos ?? [] });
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
  lastSocketOpts = null;
  socketEnabledHistory.length = 0;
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

  it("shows Autonomy and never mixes Code & Leases with Script & Media", async () => {
    setupGlobals(1440);
    vi.stubGlobal("fetch", createFetchMock().fn);
    await renderRoom();
    const tabsBase = byTestId(host.container, "room-stage-tablist")
      .all()
      .filter((n) => n.attributes.role === "tab");
    expect(tabsBase.length).toBe(4);
    expect(maybeTestId(host.container, "stage-tab-autonomy")).toBeDefined();

    await act(async () => host.root.unmount());
    host = mountHost();
    setupGlobals(1440);
    vi.stubGlobal(
      "fetch",
      createFetchMock({
        linkedRepos: [
          {
            repo_full_name: "acme/app",
            installation_id: "inst_1",
            default_branch: "main",
            installation_revoked: 0,
          },
        ],
      }).fn,
    );
    await renderRoom();
    const tabsDev = byTestId(host.container, "room-stage-tablist")
      .all()
      .filter((n) => n.attributes.role === "tab");
    expect(tabsDev.length).toBe(5);
    expect(maybeTestId(host.container, "stage-tab-autonomy")).toBeDefined();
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
    expect(tabsCreator.length).toBe(5);
    expect(maybeTestId(host.container, "stage-tab-autonomy")).toBeDefined();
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

  it("H1/L9/L10: matches message.created in Messages filter, hides pending count for non-moderators, and dismisses emoji picker on Escape", async () => {
    setupGlobals(1280);
    const events = [
      {
        id: "e1",
        room_id: ROOM_ID,
        seq: 1,
        type: "message.created",
        actor_type: "agent" as const,
        actor_id: "emp_1",
        actor_name: "Muse",
        body: "From RoomDO",
        created_at: "2026-12-17T10:00:00Z",
        payload: {},
      },
      {
        id: "e2",
        room_id: ROOM_ID,
        seq: 2,
        type: "task.created",
        actor_type: "system" as const,
        actor_id: "sys",
        actor_name: "System",
        body: "Task noise",
        created_at: "2026-12-17T10:01:00Z",
        payload: { title: "Noise" },
      },
    ];
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <RoomMessageList
            orgId={ORG_ID}
            roomId={ROOM_ID}
            events={events}
            liveActivities={[]}
            pendingApprovals={[
              {
                id: "p1",
                seq: 3,
                actor_id: "emp_1",
                actor_name: "Muse",
                body: "Draft",
                created_at: "2026-12-17T10:02:00Z",
              },
            ]}
            canModerate={false}
            currentUserId="usr_1"
            memberNames={new Map()}
            operatorMode={true}
            onToggleRoomMode={() => {}}
            hasMore={false}
            loadingMore={false}
            onLoadMore={async () => {}}
            reactionsBySeq={new Map()}
            onToggleReaction={() => {}}
            threadCountBySeq={new Map()}
            onOpenThread={() => {}}
            readReceipts={[]}
            onReadToBottom={() => {}}
            typingActors={[]}
            elicitationAnswers={{}}
            onRespondElicitation={async () => {}}
            onDecidePending={async () => true}
            onInspectTasks={() => {}}
            onInspectCode={() => {}}
            onClearActivities={() => {}}
            searchOpen={false}
            onSearchOpenChange={() => {}}
            searchFocusNonce={0}
          />
        </I18nProvider>,
      );
    });
    expect(byTestId(host.container, "filter-approvals").text()).toBe("Needs approval");
    expect(host.container.text()).not.toContain("message.created");
    await click(host.container, byTestId(host.container, "filter-messages"));
    expect(host.container.text()).toContain("From RoomDO");
    expect(host.container.text()).not.toContain("Noise");

    await click(host.container, byTestId(host.container, "emoji-picker-trigger-1"));
    expect(maybeTestId(host.container, "emoji-picker-1")).toBeDefined();
    await act(async () => {
      const esc = new Event("keydown");
      Object.assign(esc, { key: "Escape" });
      window.dispatchEvent?.(esc);
    });
    expect(maybeTestId(host.container, "emoji-picker-1")).toBeUndefined();
  });

  it("H2: ignores revoked linked repositories when unlocking Code & Leases tab", async () => {
    setupGlobals(1440);
    vi.stubGlobal(
      "fetch",
      createFetchMock({
        linkedRepos: [
          {
            repo_full_name: "acme/revoked",
            installation_id: "inst_1",
            default_branch: "main",
            installation_revoked: 1,
          },
        ],
      }).fn,
    );
    await renderRoom();
    expect(maybeTestId(host.container, "stage-tab-code")).toBeUndefined();
  });

  it("H3/M6/M3/M4: resets composer & blocks stale room responses on switch, retries artifacts after transient error, and clears ?stage= on close", async () => {
    setupGlobals(1440);
    let resolveRoomA!: (r: Response) => void;
    const roomAPromise = new Promise<Response>((r) => {
      resolveRoomA = r;
    });
    consoleRooms = [
      {
        id: "room_a",
        name: "alpha",
        department_id: null,
        status: "active",
        created_at: "2026-12-17T00:00:00Z",
      },
      {
        id: "room_b",
        name: "beta",
        department_id: null,
        status: "active",
        created_at: "2026-12-17T00:00:00Z",
      },
    ];
    let navTo: ((path: string) => void) | null = null;
    function NavCapture() {
      const nav = useNavigate();
      navTo = (p) => void nav(p);
      return null;
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/rooms/room_a")) return roomAPromise;
        if (url.endsWith("/rooms/room_b")) {
          return jsonRes({
            room: consoleRooms[1],
            head_seq: 1,
            members: [],
            presence: [],
            task_counts: [],
          });
        }
        if (url.includes("/messages")) {
          return jsonRes({ room_id: "room_b", head_seq: 0, has_more: false, events: [] });
        }
        if (url.includes("/github/repos")) return jsonRes({ repositories: [] });
        if (url.includes("/tasks") && !url.includes("/ops/board")) {
          return jsonRes({ items: [], next_cursor: null });
        }
        if (url.includes("/ops/board")) return jsonRes({ tasks: [] });
        if (url.includes("/leases")) return jsonRes({ leases: [] });
        if (url.includes("/memory")) return jsonRes({ notes: [] });
        if (url.includes("/employees")) return jsonRes({ items: [], next_cursor: null });
        if (url.includes("/packs")) return jsonRes({ installations: [] });
        if (url.includes("/elicitations")) return jsonRes({ elicitations: [] });
        if (url.includes("/read-receipts")) return jsonRes({ items: [] });
        if (url.includes("/threads")) return jsonRes({ items: [] });
        return jsonRes({});
      }),
    );

    await act(async () => {
      host.root.render(
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <MemoryRouter initialEntries={["/app/rooms/room_a"]}>
                <NavCapture />
                <Routes>
                  <Route path="/app/rooms/:roomId" element={<RoomPage />} />
                </Routes>
              </MemoryRouter>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>,
      );
    });
    await flush(3);
    await act(async () => {
      navTo?.("/app/rooms/room_b");
    });
    await flush();
    expect(document.title).toBe("#beta / Kumiro");

    await act(async () => {
      resolveRoomA(
        jsonRes({
          room: consoleRooms[0],
          head_seq: 5,
          members: [],
          presence: [],
          task_counts: [],
        }),
      );
    });
    await flush();
    expect(document.title).toBe("#beta / Kumiro");
    expect(lastSocketOpts?.roomId).toBe("room_b");
    expect(lastSocketOpts?.enabled).toBe(true);
    expect(
      socketEnabledHistory.some((entry) => entry.roomId === "room_a" && entry.enabled === true),
    ).toBe(false);

    // RoomRightStage transient error retry + z-[60]
    await act(async () => host.root.unmount());
    host = mountHost();
    setupGlobals(768);
    let artCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        artCalls += 1;
        if (artCalls === 1) return jsonRes({ error: { code: "UPSTREAM", message: "boom" } }, 502);
        return jsonRes({
          items: [
            {
              id: "art_1",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              kind: "doc",
              title: "Spec.md",
              review_status: "draft",
              created_at: "2026-12-17T00:00:00Z",
              updated_at: "2026-12-17T00:00:00Z",
              content: {},
              content_json: "{}",
            },
          ],
        });
      }),
    );
    const stageProps = {
      orgId: ORG_ID,
      roomId: ROOM_ID,
      open: true,
      tier: "compact" as const,
      width: 400,
      activeTab: "docs" as const,
      fourthTab: null,
      tasks: [],
      leases: [],
      events: [],
      memoryNotes: [],
      memoryDisabled: false,
      detail: {
        room: consoleRooms[0]!,
        members: [],
        presence: [],
        task_counts: [],
        head_seq: 0,
      },
      orgEmployees: [],
      presenceMap: new Map(),
      memberNames: new Map(),
      currentUser: { id: "u1", displayName: "Casey" },
      canManageAgentProfiles: true,
      canManageRoomConfig: true,
      artifactsVersion: 0,
      onSelectTab: () => {},
      onClose: () => {},
      onStartResize: () => {},
      onResizeKeyDown: () => {},
      onSelectTask: () => {},
      onNewTask: () => {},
      onAddNote: () => {},
      onSelectAgent: () => {},
      onAddAgent: () => {},
      onRefreshMembers: () => {},
    };
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <RoomRightStage {...stageProps} />
        </I18nProvider>,
      );
    });
    await flush();
    expect(byTestId(host.container, "room-right-stage").attributes.class).toContain("z-[60]");
    expect(artCalls).toBe(1);
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <RoomRightStage {...stageProps} open={false} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <RoomRightStage {...stageProps} open={true} />
        </I18nProvider>,
      );
    });
    await flush();
    expect(artCalls).toBe(2);
    expect(host.container.text()).toContain("Spec.md");
  });

  it("syncs pending messages on reconnect and ignores refreshes older than moderator decisions", async () => {
    setupGlobals(1280);
    const mock = createFetchMock();
    const item = {
      id: "pa_1",
      body: "Review reply",
      thread_id: "thr_1",
      employee_id: "emp_1",
      created_at: "2026-12-17T00:00:00Z",
    };
    let response: Promise<Response> = Promise.resolve(jsonRes({ items: [] }));
    vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) =>
      String(url).endsWith("/pending-messages") ? response : mock.fn(url, init),
    );
    await renderRoom();
    response = Promise.resolve(jsonRes({ items: [item] }));
    await act(async () => {
      await lastSocketOpts?.onSyncPending?.();
    });
    expect(byTestId(host.container, "pending-approval-pa_1").text()).toContain("Thread");
    let finish!: (res: Response) => void;
    response = new Promise((resolve) => {
      finish = resolve;
    });
    const inFlight = lastSocketOpts?.onSyncPending?.();
    await act(async () => {
      lastSocketOpts?.onEphemeralEvent?.({
        type: "message.pending_approval.resolved",
        room_id: ROOM_ID,
        id: item.id,
      });
      finish(jsonRes({ items: [item] }));
      await inFlight;
    });
    expect(maybeTestId(host.container, "pending-approval-pa_1")).toBeUndefined();
  });

  it("H6: upserts unseen thread.reply.created and replies into existing thread instead of forking createThread", async () => {
    setupGlobals(1280);
    const mock = createFetchMock();
    vi.stubGlobal("fetch", mock.fn);
    await renderRoom();
    expect(maybeTestId(host.container, "thread-count-10")).toBeUndefined();
    await act(async () => {
      lastSocketOpts?.onEphemeralEvent?.({
        type: "thread.reply.created",
        room_id: ROOM_ID,
        thread_id: "thr_live_1",
        parent_seq: 10,
        root_event_seq: 10,
        message_count: 1,
        message: {
          id: "tm_1",
          author_type: "employee",
          author_id: "emp_1",
          body: "First reply",
          created_at: "2026-12-17T10:15:00Z",
        },
      });
    });
    await flush();
    expect(byTestId(host.container, "thread-count-10").text()).toContain("1 reply");

    // RoomThreadPanel receiving incomingReply while existingThread is null
    await act(async () => host.root.unmount());
    host = mountHost();
    setupGlobals(1280);
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        urls.push(`${(init?.method ?? "GET").toUpperCase()} ${u}`);
        if (u.includes("/threads/thr_new/replies") && init?.method === "POST") {
          return jsonRes({
            message: {
              id: "tm_2",
              thread_id: "thr_new",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              author_type: "human",
              author_id: "u1",
              body: "Follow up",
              linked_task_id: null,
              created_at: "2026-12-17T10:16:00Z",
            },
          });
        }
        return jsonRes({});
      }),
    );
    const onUpdated = vi.fn();
    const rootEvent = {
      id: "e10",
      room_id: ROOM_ID,
      seq: 10,
      type: "message.created",
      actor_type: "agent" as const,
      actor_id: "emp_1",
      actor_name: "Claude",
      body: "Root",
      created_at: "2026-12-17T10:00:00Z",
      payload: {},
    };
    const renderPanel = (incoming: Parameters<typeof RoomThreadPanel>[0]["incomingReply"]) =>
      act(async () => {
        host.root.render(
          <I18nProvider>
            <ToastProvider>
              <RoomThreadPanel
                orgId={ORG_ID}
                roomId={ROOM_ID}
                rootEvent={rootEvent}
                existingThread={null}
                compact={false}
                isPaused={false}
                memberNames={new Map()}
                incomingReply={incoming}
                onClose={() => {}}
                onThreadUpdated={onUpdated}
              />
            </ToastProvider>
          </I18nProvider>,
        );
      });
    await renderPanel(null);
    await renderPanel({
      threadId: "thr_new",
      rootSeq: 10,
      message: {
        id: "tm_1",
        author_type: "employee",
        author_id: "emp_1",
        body: "Peer started thread",
        created_at: "2026-12-17T10:15:00Z",
      },
    });
    expect(onUpdated).toHaveBeenCalledTimes(1);
    const ta = host.container.all().find((n) => n.tagName === "textarea")!;
    await setInput(host.container, ta, "Follow up");
    const form = host.container.all().find((n) => n.tagName === "form")!;
    const submitEv = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(submitEv, "target", { value: form });
    await act(async () => host.container.dispatchEvent(submitEv));
    await flush();
    expect(urls.some((u) => u.startsWith("POST ") && u.endsWith("/threads"))).toBe(false);
    expect(urls.some((u) => u.startsWith("POST ") && u.includes("/threads/thr_new/replies"))).toBe(
      true,
    );
  });

  it("M13: blocks unsafe javascript: share_path and encodes share_token", async () => {
    setupGlobals(1280);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.includes("/art_xss/shares")) {
          return jsonRes({
            items: [{ id: "s1", revoked_at: null, share_path: "javascript:alert(1)" }],
          });
        }
        if (u.includes("/art_tok/shares")) {
          return jsonRes({
            items: [{ id: "s2", revoked_at: null, share_token: ["a/b", "c=1"].join("?") }],
          });
        }
        return jsonRes({ items: [] });
      }),
    );
    const baseArt = {
      org_id: ORG_ID,
      room_id: ROOM_ID,
      kind: "doc" as const,
      doc_id: null,
      content_json: "{}",
      content: {},
      linked_pr_url: null,
      mime_type: null,
      byte_size: null,
      r2_key: null,
      sha256: null,
      current_version: 1,
      version: 1,
      review_status: "draft" as const,
      created_by_type: "human" as const,
      created_by_id: "u1",
      created_at: "2026-12-17T00:00:00Z",
      updated_at: "2026-12-17T00:00:00Z",
    };
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <StageDocsTab
            orgId={ORG_ID}
            roomId={ROOM_ID}
            artifacts={[
              { ...baseArt, id: "art_xss", title: "Evil" },
              { ...baseArt, id: "art_tok", title: "Good" },
            ]}
            artifactsDisabled={false}
            memoryNotes={[]}
            memoryDisabled={false}
            onAddNote={() => {}}
          />
        </I18nProvider>,
      );
    });
    const buttons = host.container
      .all()
      .filter((n) => n.tagName === "button" && n.text() === "Share link");
    await click(host.container, buttons[0]!);
    await click(host.container, buttons[1]!);
    await flush();
    const links = host.container.all().filter((n) => n.tagName === "a");
    expect(links.some((a) => String(a.attributes.href).includes("javascript:"))).toBe(false);
    expect(links.some((a) => a.attributes.href === "/s/a%2Fb%3Fc%3D1")).toBe(true);
  });

  it("M14: rejects 0-byte files, escapes markdown filenames, emits inline image syntax, and renders only safe image URLs", async () => {
    setupGlobals(1280);
    const empty = new File([], "empty.png", { type: "image/png" });
    expect(validateAttachmentFile(empty)).toBe("empty");

    const signals: Array<AbortSignal | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        const u = String(input);
        if (u.endsWith("/artifacts")) return jsonRes({ artifact: { id: "art_img" } }, 201);
        if (u.endsWith("/artifacts/art_img/media")) {
          return jsonRes({ artifact: { id: "art_img" } }, 200);
        }
        return jsonRes({});
      }),
    );
    const ac = new AbortController();
    const imgFile = new File(["abc"], "shot[1](a)\\b.png", { type: "image/png" });
    const uploadedImg = await uploadInlineAttachment(ORG_ID, ROOM_ID, imgFile, ac.signal);
    expect(signals.every((s) => s === ac.signal)).toBe(true);
    expect(uploadedImg.referenceText).toMatch(/^!\[shot\\\[1\\\]\\\(a\\\)\\\\b\.png\]\(/);

    const pdfFile = new File(["%PDF"], "doc[2].pdf", { type: "application/pdf" });
    const uploadedPdf = await uploadInlineAttachment(ORG_ID, ROOM_ID, pdfFile);
    expect(uploadedPdf.referenceText).toMatch(/^\[📎 doc\\\[2\\\]\.pdf\]\(/);

    await act(async () => {
      host.root.render(
        <RoomMarkdown
          text={[
            uploadedImg.referenceText,
            "![local](/api/orgs/o/rooms/r/artifacts/a/media)",
            "![bad1](javascript:alert(1))",
            "![bad2](data:text/html,<script>1</script>)",
            "![bad3](//evil.example/x.png)",
          ].join("\n")}
        />,
      );
    });
    const imgs = host.container.all().filter((n) => n.tagName === "img");
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.attributes.alt).toBe("shot[1](a)\\b.png");
    expect(imgs[0]?.attributes.loading).toBe("lazy");
    expect(imgs[1]?.attributes.src).toBe("/api/orgs/o/rooms/r/artifacts/a/media");
  });

  it("M14 retry: reuses already-uploaded attachment URL when a later attachment fails", async () => {
    setupGlobals(1280);
    const base = createFetchMock();
    let uploadCount = 0;
    let failSecond = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        const m = (init?.method ?? "GET").toUpperCase();
        if (u.endsWith("/artifacts") && m === "POST") {
          uploadCount += 1;
          return jsonRes({ artifact: { id: `art_${uploadCount}` } }, 201);
        }
        if (u.includes("/artifacts/") && u.endsWith("/media") && m === "POST") {
          if (u.includes("art_2") && failSecond) {
            return jsonRes({ error: { code: "FAIL", message: "disk full" } }, 500);
          }
          const id = u.split("/artifacts/")[1]?.split("/")[0] ?? "art_1";
          return jsonRes({ artifact: { id } }, 200);
        }
        return base.fn(input, init);
      }),
    );
    await renderRoom();
    const fileInput = byTestId(host.container, "composer-file-input");
    const f1 = new File(["one"], "first.txt", { type: "text/plain" });
    const f2 = new File(["two"], "second.txt", { type: "text/plain" });
    Object.defineProperty(fileInput, "files", { value: [f1, f2], configurable: true });
    const ch = new Event("change", { bubbles: true });
    Object.defineProperty(ch, "target", { value: fileInput });
    await act(async () => host.container.dispatchEvent(ch));
    await flush(3);

    const form = host.container.all().find((n) => n.tagName === "form")!;
    const submit1 = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(submit1, "target", { value: form });
    await act(async () => host.container.dispatchEvent(submit1));
    await flush();
    expect(uploadCount).toBe(2);
    expect(byTestId(host.container, "composer-file-error").text()).toContain("second.txt");

    failSecond = false;
    const submit2 = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(submit2, "target", { value: form });
    await act(async () => host.container.dispatchEvent(submit2));
    await flush();
    expect(uploadCount).toBe(3); // first.txt reused, only second.txt retried
  });

  it("H4/L13/L16/L17: localizes task status actions, shows catalog icon for Muse, maps AWAITING_APPROVAL, guards comment delete by actor_type, and preserves approval edits on error", async () => {
    expect(pickRoom("ja", "taskActionStart")).toBe("開始");
    expect(pickRoom("vi", "taskActionComplete")).toBe("Hoàn thành");
    expect(taskStateTone("AWAITING_APPROVAL")).toBe("warning");

    setupGlobals(1280);
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <RoomHeader
            roomName="studio"
            isPaused={false}
            pauseBusy={false}
            exportBusy={false}
            connectionStatus="live"
            members={[
              {
                employee_id: "emp_muse",
                display_name: "Muse",
                status: "active",
                joined_at: "2026-12-17T00:00:00Z",
              },
            ]}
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
    expect(host.container.all().some((n) => n.attributes["data-icon"] === "muse")).toBe(true);

    // L16: PendingApprovalCard stays in edit mode when onDecide returns false or throws
    await act(async () => host.root.unmount());
    host = mountHost();
    setupGlobals(1280);
    const decidePending = vi.fn(async () => false);
    const renderPending = (body: string) =>
      act(async () => {
        host.root.render(
          <I18nProvider>
            <PendingApprovalCard
              item={{
                id: "pa_1",
                seq: 1,
                actor_id: "emp_1",
                actor_name: "Muse",
                body,
                created_at: "2026-12-17T00:00:00Z",
              }}
              canModerate={true}
              onDecide={decidePending}
            />
          </I18nProvider>,
        );
      });
    await renderPending("Original");
    await host.container.click("Edit");
    await host.container.click("Save & publish");
    await flush();
    expect(host.container.all().some((n) => n.tagName === "textarea")).toBe(true);
    await host.container.click("Cancel");
    await renderPending("Changed");
    await host.container.click("Edit");
    await host.container.click("Save & publish");
    expect(decidePending).toHaveBeenLastCalledWith("pa_1", "approve", "Changed");

    // L17: actor_type check on comment delete
    await act(async () => host.root.unmount());
    host = mountHost();
    setupGlobals(1280);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.endsWith("/tasks/t1")) {
          return jsonRes({
            task: {
              id: "t1",
              title: "Check",
              objective: "",
              state: "AWAITING_APPROVAL",
              assignee_id: null,
              room_id: ROOM_ID,
            },
            dependencies: [],
            artifacts: [],
            reviews: [],
            approvals: [],
          });
        }
        if (u.includes("/comments")) {
          return jsonRes({
            items: [
              {
                id: "c_agent",
                org_id: ORG_ID,
                room_id: ROOM_ID,
                task_id: "t1",
                actor_type: "agent",
                actor_id: "same_id",
                actor_name: "Bot",
                body: "Agent note",
                created_at: "2026-12-17T00:00:00Z",
              },
            ],
            next_cursor: null,
          });
        }
        return jsonRes({});
      }),
    );
    await act(async () => {
      host.root.render(
        <I18nProvider>
          <ToastProvider>
            <RoomTaskDetailModal
              orgId={ORG_ID}
              task={{
                id: "t1",
                title: "Check",
                state: "AWAITING_APPROVAL",
                assignee_id: null,
                room_id: ROOM_ID,
                handoff_count: 0,
                pause_reason: null,
                updated_at: "2026-12-17T00:00:00Z",
              }}
              currentUserId="same_id"
              memberNames={new Map()}
              incomingComment={null}
              onClose={() => {}}
              onTaskUpdated={() => {}}
            />
          </ToastProvider>
        </I18nProvider>,
      );
    });
    await flush();
    expect(host.container.text()).toContain("Agent note");
    expect(host.container.all().some((n) => n.attributes["aria-label"] === "Delete comment")).toBe(
      false,
    );
  });
});
