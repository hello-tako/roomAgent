import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, getRoom, listRoomEvents, normalizeRoomEvent, requestJson } from "../api/kumiro";
import { getStoredSession } from "../api/session";
import { useRoomSocket, type RoomSocketStatus } from "../console/useRoomSocket";
import { I18nProvider } from "../shared/i18n";
import Room from "../v7/Room";
import Studio from "../v7/Studio";

vi.mock(import("../api/kumiro"), async (original) => ({
  ...(await original()),
  getRoom: vi.fn(),
  listRoomEvents: vi.fn(),
  requestJson: vi.fn(),
}));
vi.mock(import("../api/session"), async (original) => ({
  ...(await original()),
  getStoredSession: vi.fn(),
}));
vi.mock(import("../console/useRoomSocket"), () => ({ useRoomSocket: vi.fn() }));

// Vitest runs in Node. Give React a minimal host tree so real effects, timers and
// updates run without a browser or a second renderer dependency.
class Host extends EventTarget {
  nodeType = 1;
  ownerDocument = document;
  attributes: Record<string, string> = {};
  style: Record<string, unknown> = {};
  children: Host[] = [];
  textContent = "";
  constructor(readonly tagName: string) {
    super();
  }
  setAttribute(key: string, value: string) {
    this.attributes[key] = String(value);
  }
  removeAttribute(key: string) {
    delete this.attributes[key];
  }
  appendChild(child: Host) {
    this.children.push(child);
  }
  removeChild(child: Host) {
    this.children.splice(this.children.indexOf(child), 1);
  }
  insertBefore(child: Host, next: Host) {
    this.children.splice(this.children.indexOf(next), 0, child);
  }
  all(): Host[] {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
}

const id = "placeholder-room";
const room = { id, name: id, department_id: null, status: "active", created_at: "" };
const detail = { room, head_seq: 0, members: [], presence: [], task_counts: [] };
const event = (seq: number, actor_type: string, body: string, type = "message.created") =>
  normalizeRoomEvent({ event_id: `placeholder-${seq}`, type, seq, data: { actor_type, body } }, id);
let container: Host;
let root: Root;
function render(status: RoomSocketStatus = "connecting") {
  vi.mocked(useRoomSocket).mockReturnValue({ status, reconnectNow: vi.fn() });
  return act(async () => {
    root.render(
      <MemoryRouter initialEntries={[`/app/rooms/${id}`]}>
        <I18nProvider>
          <Routes>
            <Route path="/app/rooms/:roomId" element={<Studio />} />
          </Routes>
        </I18nProvider>
      </MemoryRouter>,
    );
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { setTimeout, HTMLIFrameElement: class {} }),
  );
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      documentElement: {},
      createElement: (tag: string) => new Host(tag),
      createElementNS: (_ns: string, tag: string) => new Host(tag),
      createTextNode: (text: string) =>
        Object.assign(new Host("#text"), { nodeType: 3, textContent: text }),
    }),
  );
  container = new Host("DIV");
  root = createRoot(container as unknown as HTMLElement);
  vi.mocked(getStoredSession).mockReturnValue({
    user: {
      id: "placeholder-user",
      display_name: "An",
      provider: "github",
      email: "placeholder-email",
    },
    orgId: "placeholder-org",
    token: "placeholder-session",
    expiresAt: "",
    workspaces: [],
  });
  vi.mocked(getRoom).mockResolvedValue(detail);
  vi.mocked(listRoomEvents).mockResolvedValue({ events: [], head_seq: 0 });
  vi.mocked(requestJson).mockImplementation(async (path) =>
    path.endsWith("/board") ? { tasks: [] } : { artifacts: [] },
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("refreshes only the latest room on focus and removes the listener on unmount", async () => {
  vi.mocked(useRoomSocket).mockReturnValue({ status: "live", reconnectNow: vi.fn() });
  const show = (refresh: () => void) =>
    act(async () => {
      root.render(
        <MemoryRouter>
          <I18nProvider>
            <Room
              detail={detail}
              session={getStoredSession()!}
              refresh={refresh}
              onLiveChange={vi.fn()}
            />
          </I18nProvider>
        </MemoryRouter>,
      );
    });
  const previous = vi.fn();
  const latest = vi.fn();
  await show(previous);
  await show(latest);
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(previous).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledOnce();
  await act(async () => root.render(null));
  window.dispatchEvent(new Event("focus"));
  expect(latest).toHaveBeenCalledOnce();
});

it("names the chat log and composer independently of the placeholder", async () => {
  await render();
  expect(
    container.all().find((node) => node.tagName === "textarea")?.attributes["aria-label"],
  ).toBe("Message the room");
  expect(
    container.all().find((node) => node.attributes.role === "log")?.attributes["aria-label"],
  ).toBe("Chat");
});

it("announces a missing room, retaining retry and a link to the directory", async () => {
  vi.mocked(getRoom).mockRejectedValue(new ApiError(404, "NOT_FOUND", "Missing"));
  await render();
  const alert = container.all().find((node) => node.attributes.role === "alert");
  expect(
    alert?.all().some((node) => node.tagName === "button" && node.textContent.includes("Retry")),
  ).toBe(true);
  expect(
    container.all().find((node) => node.textContent === "Back to rooms")?.attributes.href,
  ).toBe("/app/rooms");
});

it("announces failed history, board and artifact reads", async () => {
  vi.mocked(listRoomEvents).mockRejectedValue(new Error());
  vi.mocked(requestJson).mockRejectedValue(new Error());
  await render();
  expect(container.all().filter((node) => node.attributes.role === "alert")).toHaveLength(3);
});

it("renders employee Markdown as elements and keeps HTML and human messages literal", async () => {
  const html = "<img src=x onerror=alert(1)>";
  vi.mocked(listRoomEvents).mockResolvedValue({
    head_seq: 2,
    events: [
      event(
        1,
        "employee",
        `**Report** [docs](https://placeholder-example.invalid) [bad](javascript:alert)\n${html}\n\n- item\n\n\`inline\``,
      ),
      event(2, "human", "**literal**"),
    ],
  });
  await render();
  const log = container
    .all()
    .find((node) => node.attributes.role === "log")!
    .all();
  expect(log.filter((node) => node.tagName === "strong").map((node) => node.textContent)).toEqual([
    "Report",
  ]);
  expect(log.some((node) => node.tagName === "code" && node.textContent === "inline")).toBe(true);
  expect(log.some((node) => node.tagName === "li")).toBe(true);
  expect(log.some((node) => node.textContent === "**literal**")).toBe(true);
  expect(log.some((node) => node.tagName === "img")).toBe(false);
  expect(log.some((node) => node.textContent.includes(html))).toBe(true);
  expect(log.filter((node) => node.tagName === "a").map((node) => node.attributes.href)).toEqual([
    "https://placeholder-example.invalid",
  ]);
});

const reads = () => [
  vi.mocked(getRoom).mock.calls.length,
  ...["/board", "/artifacts"].map(
    (suffix) => vi.mocked(requestJson).mock.calls.filter(([path]) => path.endsWith(suffix)).length,
  ),
];
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

it("stops all periodic reads live, catches up immediately on disconnect and polls until reconnected", async () => {
  await render();
  expect(reads()).toEqual([1, 1, 1]);
  await render("live");
  const live = reads();
  await advance(60000);
  expect(reads()).toEqual(live);
  await render("reconnecting");
  expect(reads()).toEqual(live.map((n) => n + 1));
  await render("fallback");
  await advance(15000);
  expect(reads()).toEqual(live.map((n) => n + 2));
  await render("live");
  const resumed = reads();
  await advance(60000);
  expect(reads()).toEqual(resumed);
});

it("ignores late board and artifact results from before a disconnect", async () => {
  const old: Array<() => void> = [];
  vi.mocked(requestJson).mockImplementation(
    () => new Promise((resolve) => old.push(() => resolve({ tasks: [], artifacts: [] }))),
  );
  await render("live");
  expect(old).toHaveLength(2);
  vi.mocked(requestJson).mockImplementation(async (path) => {
    if (path.endsWith("/board"))
      return {
        tasks: [
          {
            task_id: "placeholder-task",
            title: "Latest task",
            status: "COMPLETED",
            blocked_by: [],
          },
        ],
      };
    if (path.endsWith("/artifacts"))
      return {
        artifacts: [
          { id: "placeholder-draft", title: "Latest draft", seq: 1, canonical_version: 0 },
        ],
      };
    return { artifact: { regions: [], proposals: [], versions: [], canonical_version: 0 } };
  });
  await render("reconnecting");
  await act(async () => old.forEach((finish) => finish()));
  const text = container.all().map((node) => node.textContent);
  expect(text).toContain("Latest task");
  expect(text).toContain("Latest draft");
});

it("refreshes tasks and same-sequence open proposals on live updates and focus", async () => {
  const item = { id: "placeholder-artifact", seq: 1, canonical_version: 0, title: "Draft" };
  let changed = false;
  vi.mocked(requestJson).mockImplementation(async (path) => {
    if (path.endsWith("/board"))
      return {
        tasks: changed
          ? [
              {
                task_id: "placeholder-task",
                title: "New task",
                status: "COMPLETED",
                blocked_by: [],
              },
            ]
          : [],
      };
    if (path.endsWith("/artifacts")) return { artifacts: [{ ...item }] };
    return {
      artifact: {
        ...item,
        regions: [],
        versions: [],
        proposals: changed
          ? [
              {
                id: "placeholder-proposal",
                status: "pending",
                before: "Old",
                after: "New proposal",
              },
            ]
          : [],
      },
    };
  });
  await render("live");
  changed = true;
  const socket = vi.mocked(useRoomSocket).mock.calls.at(-1)![0];
  await act(async () => socket.onStateChangeHint?.("task.updated"));
  expect(container.all().some((node) => node.textContent === "New task")).toBe(true);
  changed = false;
  await act(async () => socket.onEvents([event(1, "employee", "", "artifact.updated")]));
  expect(container.all().some((node) => node.textContent === "New proposal")).toBe(false);
  changed = true;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(container.all().some((node) => node.textContent === "New proposal")).toBe(true);
});

it("renders turn_cap_reached banner in vi, en, and ja without mixed text, shows cooldown_until, and clears on human reply", async () => {
  const cases = [
    {
      locale: "vi",
      expected: "Các agent đã tạm dừng. Nhắn tin để tiếp tục.",
      resumesPrefix: "Tự mở lại lúc",
      forbidden: "Agents paused",
    },
    {
      locale: "en",
      expected: "Agents paused, reply to continue",
      resumesPrefix: "Resumes at",
      forbidden: "Các agent",
    },
    {
      locale: "ja",
      expected: "エージェントは一時停止中です。返信すると再開します。",
      resumesPrefix: "再開予定",
      forbidden: "Agents paused",
    },
  ] as const;

  const cooldownIso = "2026-12-15T14:30:00.000Z";
  for (const { locale, expected, resumesPrefix, forbidden } of cases) {
    Object.assign(window, {
      localStorage: {
        getItem: (key: string) => (key === "kumiro_locale" ? locale : null),
        setItem: vi.fn(),
      },
    });
    vi.mocked(listRoomEvents).mockResolvedValue({
      head_seq: 1,
      events: [
        normalizeRoomEvent(
          {
            event_id: "placeholder-cap",
            type: "turn_cap_reached",
            seq: 1,
            data: { actor_type: "system", cooldown_until: cooldownIso },
          },
          id,
        ),
      ],
    });
    await render("live");
    const banner = container.all().find((node) => node.attributes.class === "v8-turn-cap-banner");
    expect(banner, `banner should render for locale=${locale}`).toBeDefined();
    const bannerText = banner!
      .all()
      .map((node) => node.textContent)
      .join("");
    expect(bannerText).toContain(expected);
    expect(bannerText).toContain(resumesPrefix);
    expect(bannerText).not.toContain(forbidden);

    const socket = vi.mocked(useRoomSocket).mock.calls.at(-1)![0];
    await act(async () => socket.onEvents([event(2, "human", "Continue now")]));
    const afterReply = container
      .all()
      .find((node) => node.attributes.class === "v8-turn-cap-banner");
    expect(afterReply).toBeUndefined();

    await act(async () => root.render(null));
  }
});
