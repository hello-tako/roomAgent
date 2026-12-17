import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import type { UltraUiFlagKey } from "../shared/constants";
import { I18nProvider, useI18n, type Locale } from "../shared/i18n";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

vi.mock("../console/TasksAndAgentsPages", () => ({
  TasksPage: () => <LocationMarker label="Tasks Page" />,
  AgentsPage: () => <LocationMarker label="Agents Page" />,
}));
vi.mock("../console/BillingAndSettingsPages", () => ({
  BillingPage: () => <LocationMarker label="Billing Page" />,
  SettingsPage: () => <LocationMarker label="Settings Page" />,
}));
vi.mock("../console/OnboardingPage", () => ({
  OnboardingPage: () => <LocationMarker label="Onboarding Page" />,
}));

import { ConsoleLayout } from "../console/ConsoleLayout";
import ConsoleRoutes from "../console/ConsoleRoutes";
import { OverviewPage } from "../console/OverviewPage";

const ROOT_DIR = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const ORG_ID = "org_v12_m2_shell";
const ROOM_1 = {
  id: "room_m2_older",
  name: "core-api",
  department_id: null,
  status: "active",
  created_at: "2026-12-10T00:00:00.000Z",
};
const ROOM_2 = {
  id: "room_m2_newer",
  name: "release-room",
  department_id: null,
  status: "paused",
  created_at: "2026-12-15T00:00:00.000Z",
};

let host: ReturnType<typeof mountHost>;
let latestSetLocale: ((next: Locale) => void) | null = null;
let latestLocation = "";
let focusedNode: Host | null = null;

function LocationMarker({ label }: { label: string }) {
  const loc = useLocation();
  latestLocation = `${loc.pathname}${loc.search}`;
  return (
    <div data-testid="route-marker">
      {label} ({latestLocation})
    </div>
  );
}

function LocaleBridge() {
  latestSetLocale = useI18n().setLocale;
  const loc = useLocation();
  latestLocation = `${loc.pathname}${loc.search}`;
  return null;
}

function setUltraFlags(flags?: Partial<Record<UltraUiFlagKey, boolean>>) {
  const target = globalThis as {
    __KUMIRO_ULTRA_FLAGS__?: Partial<Record<UltraUiFlagKey, boolean>>;
  };
  if (flags) target.__KUMIRO_ULTRA_FLAGS__ = flags;
  else delete target.__KUMIRO_ULTRA_FLAGS__;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flushUi(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function byTestId(id: string): Host {
  const found = host.container.all().find((n) => n.attributes["data-testid"] === id);
  if (!found) throw new Error(`Missing data-testid="${id}"`);
  return found;
}

function maybeTestId(id: string): Host | undefined {
  return host.container.all().find((n) => n.attributes["data-testid"] === id);
}

async function clickNode(node: Host) {
  const ev = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
}

async function dispatchWindowKey(init: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  target?: unknown;
}) {
  const ev = new Event("keydown", { bubbles: true, cancelable: true });
  Object.assign(ev, {
    key: init.key,
    metaKey: Boolean(init.metaKey),
    ctrlKey: Boolean(init.ctrlKey),
    altKey: Boolean(init.altKey),
    shiftKey: Boolean(init.shiftKey),
  });
  if (init.target !== undefined) {
    Object.defineProperty(ev, "target", { value: init.target });
  }
  await act(async () => {
    window.dispatchEvent(ev);
  });
}

function patchEnv() {
  const storage = new Map<string, string>();
  const proto = Host.prototype as unknown as {
    querySelector?: (sel: string) => Host | null;
    querySelectorAll?: (sel: string) => Host[];
    focus?: () => void;
    scrollIntoView?: () => void;
    getAttribute?: (name: string) => string | null;
  };
  const recordFocus = (node: Host) => {
    focusedNode = node;
  };
  proto.focus = function (this: Host) {
    recordFocus(this);
  };
  if (!proto.getAttribute) {
    proto.getAttribute = function (this: Host, name: string) {
      return name in this.attributes ? this.attributes[name]! : null;
    };
  }
  if (!proto.querySelector) {
    proto.querySelector = function (this: Host, selector: string) {
      const tag = selector.toLowerCase();
      return this.all().find((node) => node.tagName.toLowerCase() === tag) ?? null;
    };
  }
  if (!proto.querySelectorAll) {
    proto.querySelectorAll = function (this: Host, selector: string) {
      const parts = selector
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      return this.all().filter((node) => parts.some((p) => node.tagName.toLowerCase() === p));
    };
  }
  if (!proto.scrollIntoView) proto.scrollIntoView = () => undefined;

  vi.stubGlobal("Element", Host);
  vi.stubGlobal("HTMLElement", Host);
  vi.stubGlobal("SVGElement", Host);
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));

  const attrs = new Map<string, string>([["data-theme", "light"]]);
  Object.assign(document.documentElement, {
    setAttribute: vi.fn((k: string, v: string) => attrs.set(k, v)),
    getAttribute: vi.fn((k: string) => attrs.get(k) ?? null),
    classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() },
  });
  Object.assign(document, {
    title: "",
    getElementById: () => null,
    activeElement: null,
    querySelector: () => null,
    head: { appendChild: vi.fn() },
  });

  const media = Object.assign(new EventTarget(), {
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const localStorageMock = {
    getItem: vi.fn((key: string) => storage.get(key) ?? null),
    setItem: vi.fn((key: string, val: string) => storage.set(key, String(val))),
    removeItem: vi.fn((key: string) => storage.delete(key)),
  };
  vi.stubGlobal("localStorage", localStorageMock);
  Object.assign(window, {
    innerWidth: 1280,
    location: {
      protocol: "https:",
      hostname: "console.kumiro.example",
      origin: "https://console.kumiro.example",
      pathname: "/app/overview",
      search: "",
      hash: "",
      href: "https://console.kumiro.example/app/overview",
      assign: vi.fn(),
      replace: vi.fn(),
    },
    matchMedia: vi.fn(() => media),
    localStorage: localStorageMock,
    scrollTo: vi.fn(),
    clearTimeout,
    setTimeout,
  });
}

function stubDefaultFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const pathname = new URL(typeof input === "string" ? input : input.toString()).pathname;
      if (pathname.endsWith("/rooms"))
        return jsonRes({ items: [ROOM_1, ROOM_2], next_cursor: null });
      if (pathname.endsWith("/employees")) {
        return jsonRes({
          items: [
            {
              id: "emp_1",
              display_name: "Claude Code",
              status: "active",
              created_at: "2026-12-01T00:00:00.000Z",
              online: true,
            },
            {
              id: "emp_2",
              display_name: "Cursor",
              status: "active",
              created_at: "2026-12-02T00:00:00.000Z",
              online: false,
            },
          ],
          next_cursor: null,
        });
      }
      if (pathname.endsWith("/tasks")) {
        return jsonRes({
          items: [
            {
              id: "task_1",
              title: "Review billing webhook",
              state: "AWAITING_APPROVAL",
              assignee_id: "emp_1",
              room_id: ROOM_2.id,
              handoff_count: 0,
              pause_reason: null,
              updated_at: "2026-12-16T01:00:00.000Z",
            },
            {
              id: "task_2",
              title: "Draft onboarding copy",
              state: "IN_PROGRESS",
              assignee_id: "emp_1",
              room_id: ROOM_1.id,
              handoff_count: 0,
              pause_reason: null,
              updated_at: "2026-12-16T02:00:00.000Z",
            },
            {
              id: "task_done",
              title: "Shipped task",
              state: "COMPLETED",
              assignee_id: "emp_2",
              room_id: ROOM_1.id,
              handoff_count: 0,
              pause_reason: null,
              updated_at: "2026-12-15T00:00:00.000Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (pathname.endsWith("/approvals")) {
        return jsonRes({ pending_workflows: [{ id: "wf_1" }] });
      }
      if (pathname.endsWith("/notifications")) return jsonRes([]);
      return jsonRes({ items: [] });
    }),
  );
}

async function renderLayout(initialPath = "/app/overview") {
  await act(async () => {
    host.root.render(
      <MemoryRouter initialEntries={[initialPath]}>
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <LocaleBridge />
              <Routes>
                <Route path="/app/*" element={<ConsoleLayout />}>
                  <Route path="overview" element={<OverviewPage />} />
                  <Route path="rooms" element={<LocationMarker label="Rooms" />} />
                  <Route path="rooms/:roomId" element={<LocationMarker label="Room" />} />
                  <Route path="agents" element={<LocationMarker label="Agents" />} />
                  <Route path="tasks" element={<LocationMarker label="Tasks" />} />
                  <Route path="integrations" element={<LocationMarker label="Integrations" />} />
                  <Route path="billing" element={<LocationMarker label="Billing" />} />
                  <Route path="settings" element={<LocationMarker label="Settings" />} />
                  <Route path="*" element={<LocationMarker label="Other" />} />
                </Route>
              </Routes>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
  });
  await flushUi(10);
}

describe("V12 M2 T026 single shell, 7-item IA, popovers, shortcuts, and merged Overview", () => {
  beforeEach(() => {
    latestSetLocale = null;
    latestLocation = "";
    focusedNode = null;
    setUltraFlags({
      W4_PACKS_ENGINE_ENABLED: true,
      W4_GALLERY_ENABLED: true,
      W5_INTEGRATIONS_ENABLED: true,
      W5_MARKETPLACE_ENABLED: true,
      W6_CONSOLE_V2_ENABLED: true,
      W6_PACK_ONBOARDING_ENABLED: true,
      W7_BILLING_V2_ENABLED: true,
    });
    host = mountHost();
    patchEnv();
    stubDefaultFetch();
    saveSession({
      orgId: ORG_ID,
      token: "tok_placeholder_m2_shell",
      expiresAt: "2027-01-01T00:00:00Z",
      user: {
        id: "usr_m2_01",
        display_name: "Linh Nguyen",
        email: "linh@kumiro.example",
        provider: "github",
      },
      workspaces: [
        { id: ORG_ID, name: "Kumiro Core", slug: "kumiro-core", status: "active", role: "owner" },
        {
          id: "org_m2_02",
          name: "Studio Labs",
          slug: "studio-labs",
          status: "active",
          role: "admin",
        },
      ],
    });
  });

  afterEach(async () => {
    setUltraFlags(undefined);
    clearSession();
    await act(async () => {
      host.root.unmount();
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders exactly 7 core sidebar nav items across primary and workspace groups with expandable rooms", async () => {
    await renderLayout("/app/overview");

    const primaryNav = host.container
      .all()
      .find((n) => n.tagName === "nav" && n.attributes["aria-label"] === "Primary navigation");
    expect(primaryNav).toBeDefined();

    const coreLinks = primaryNav!
      .all()
      .filter((n) => n.tagName === "a" && n.attributes["data-nav-item"] === "core")
      .map((a) => ({ href: a.attributes.href, label: a.text() }));

    expect(coreLinks).toEqual([
      { href: "/app/overview", label: "Overview" },
      { href: "/app/rooms", label: "Rooms" },
      { href: "/app/agents", label: "Agents" },
      { href: "/app/tasks", label: "Tasks" },
      { href: "/app/integrations", label: "Integrations" },
      { href: "/app/billing", label: "Billing" },
      { href: "/app/settings", label: "Settings" },
    ]);

    const navText = primaryNav!.text();
    for (const hidden of [
      "Hub",
      "Design System",
      "V9 Control",
      "Zero-Trust",
      "Packs",
      "Marketplace",
      "Collab",
      "Pull requests",
      "Approvals",
      "Audit",
      "Runtime",
      "Directory",
      "Onboarding",
      "Commercial",
      "Quick Setup",
    ]) {
      expect(navText).not.toContain(hidden);
    }

    // Rooms tree shows sorted rooms (#release-room first) and toggles on click.
    const roomLinks = byTestId("sidebar-rooms-list")
      .all()
      .filter((n) => n.attributes["data-testid"] === "sidebar-room-link")
      .map((n) => ({ href: n.attributes.href, label: n.text() }));
    expect(roomLinks).toEqual([
      { href: `/app/rooms/${ROOM_2.id}`, label: "#release-room" },
      { href: `/app/rooms/${ROOM_1.id}`, label: "#core-api" },
    ]);

    const toggleRoomsBtn = primaryNav!
      .all()
      .find((n) => n.tagName === "button" && n.attributes["aria-label"] === "Toggle rooms list");
    expect(toggleRoomsBtn).toBeDefined();
    await clickNode(toggleRoomsBtn!);
    expect(maybeTestId("sidebar-rooms-list")).toBeUndefined();
    expect(primaryNav!.all().filter((n) => n.tagName === "a")).toHaveLength(7);

    // VI and JA sidebar labels match spec.
    await act(async () => latestSetLocale!("vi"));
    await flushUi(4);
    expect(
      host.container
        .all()
        .filter((n) => n.attributes["data-nav-item"] === "core")
        .map((n) => n.text()),
    ).toEqual([
      "Tổng quan",
      "Phòng",
      "Agents",
      "Công việc",
      "Tích hợp",
      "Gói & Thanh toán",
      "Cài đặt",
    ]);

    await act(async () => latestSetLocale!("ja"));
    await flushUi(4);
    expect(
      host.container
        .all()
        .filter((n) => n.attributes["data-nav-item"] === "core")
        .map((n) => n.text()),
    ).toEqual(["概要", "ルーム", "エージェント", "タスク", "連携", "プランと請求", "設定"]);
  });

  it("renders exactly 5 mobile bottom bar tabs with tab 5 pointing to /app/settings and localized labels", async () => {
    await renderLayout("/app/rooms/room_m2_newer");

    const title = byTestId("mobile-topbar-title");
    expect(title.text()).toBe("#release-room");
    expect(title.attributes.class).toContain("min-w-[140px]");
    expect(title.attributes.class).toContain("flex-1");
    expect(title.attributes.class).toContain("truncate");

    const readTabs = () =>
      byTestId("mobile-bottom-nav")
        .all()
        .filter((n) => n.tagName === "a")
        .map((a) => ({ href: a.attributes.href, label: a.text() }));

    expect(byTestId("mobile-bottom-nav").attributes.class).toContain(
      "pb-[env(safe-area-inset-bottom)]",
    );

    expect(readTabs()).toEqual([
      { href: "/app/overview", label: "Overview" },
      { href: "/app/rooms", label: "Rooms" },
      { href: "/app/agents", label: "Agents" },
      { href: "/app/tasks", label: "Tasks" },
      { href: "/app/settings", label: "Settings" },
    ]);

    await act(async () => latestSetLocale!("vi"));
    await flushUi(4);
    expect(readTabs()).toEqual([
      { href: "/app/overview", label: "Tổng quan" },
      { href: "/app/rooms", label: "Phòng" },
      { href: "/app/agents", label: "Agents" },
      { href: "/app/tasks", label: "Việc" },
      { href: "/app/settings", label: "Cài đặt" },
    ]);

    await act(async () => latestSetLocale!("ja"));
    await flushUi(4);
    expect(readTabs()).toEqual([
      { href: "/app/overview", label: "概要" },
      { href: "/app/rooms", label: "ルーム" },
      { href: "/app/agents", label: "エージェント" },
      { href: "/app/tasks", label: "タスク" },
      { href: "/app/settings", label: "設定" },
    ]);
  });

  it("mounts only one ThemeToggle at a time, moves it to the mobile drawer when open, and keeps popovers mutually exclusive with Escape/outside dismiss", async () => {
    await renderLayout("/app/overview");

    const countThemeToggles = () =>
      host.container.all().filter((n) => n.attributes["data-testid"] === "theme-toggle").length;

    expect(countThemeToggles()).toBe(1);

    const wsTrigger = byTestId("workspace-switcher-trigger");
    const notifTrigger = byTestId("notifications-trigger");
    const userTrigger = byTestId("user-menu-trigger");

    // Open wsMenu -> only wsMenu open.
    await clickNode(wsTrigger);
    expect(maybeTestId("workspace-switcher-menu")).toBeDefined();
    expect(maybeTestId("user-menu-popover")).toBeUndefined();
    expect(maybeTestId("notifications-popover")).toBeUndefined();

    // Open userMenu -> wsMenu closes automatically; userMenu has no duplicate ThemeToggle.
    await clickNode(userTrigger);
    expect(maybeTestId("workspace-switcher-menu")).toBeUndefined();
    const userPopover = byTestId("user-menu-popover");
    expect(userPopover.attributes.role).toBe("group");
    expect(countThemeToggles()).toBe(1);
    const userMenuText = userPopover.text();
    expect(userMenuText).toContain("Profile");
    expect(userMenuText).toContain("2FA");
    expect(userMenuText).toContain("Language");
    expect(userMenuText).toContain("Shortcuts");
    expect(userMenuText).toContain("Sign out");

    // Escape closes userMenu and restores focus to trigger.
    await dispatchWindowKey({ key: "Escape" });
    expect(maybeTestId("user-menu-popover")).toBeUndefined();
    expect(focusedNode).toBe(userTrigger);

    // Open notif popover -> clicking outside closes it.
    await clickNode(notifTrigger);
    expect(maybeTestId("notifications-popover")).toBeDefined();
    const outside = new Host("div");
    const pd = new Event("pointerdown", { bubbles: true });
    Object.defineProperty(pd, "target", { value: outside });
    await act(async () => {
      document.dispatchEvent(pd);
    });
    expect(maybeTestId("notifications-popover")).toBeUndefined();

    // Opening mobile drawer moves the single ThemeToggle into the drawer.
    const menuBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.attributes["aria-label"] === "Open menu");
    expect(menuBtn).toBeDefined();
    await clickNode(menuBtn!);
    expect(countThemeToggles()).toBe(1);
    expect(
      host.container
        .all()
        .find((n) => n.tagName === "select" && n.attributes["aria-label"] === "Switch workspace"),
    ).toBeDefined();
  });

  it("opens shortcuts modal with ? (ignoring editable targets), closes on Esc, lists only 4 real shortcuts, and cleans Cmd+K", async () => {
    await renderLayout("/app/overview");

    // Pressing ? inside editable targets is ignored.
    await dispatchWindowKey({ key: "?", target: new Host("input") });
    expect(maybeTestId("shortcuts-list")).toBeUndefined();
    const editableDiv = new Host("div");
    editableDiv.setAttribute("contenteditable", "true");
    await dispatchWindowKey({ key: "?", target: editableDiv });
    expect(maybeTestId("shortcuts-list")).toBeUndefined();

    // Pressing ? opens modal with only the 4 real global shortcuts.
    await dispatchWindowKey({ key: "?", target: new Host("div") });
    const rows = byTestId("shortcuts-list")
      .all()
      .filter((n) => n.attributes["data-testid"] === "shortcut-row");
    expect(rows).toHaveLength(4);
    const shortcutKeys = rows.map((r) =>
      r
        .all()
        .find((n) => n.tagName === "kbd")
        ?.text(),
    );
    expect(shortcutKeys).toEqual(["⌘K / Ctrl+K", "Alt+Shift+T", "?", "Esc"]);

    await dispatchWindowKey({ key: "Escape" });
    expect(maybeTestId("shortcuts-list")).toBeUndefined();

    // Cmd/Ctrl+K opens clean command palette without fake shortcut badges or wave labels.
    await dispatchWindowKey({ key: "k", ctrlKey: true });
    const dialog = host.container.all().find((n) => n.attributes.role === "dialog");
    expect(dialog).toBeDefined();
    const dialogText = dialog!.text();
    expect(dialogText).toContain("Command Palette");
    expect(dialogText).toContain("Add agent");
    for (const stale of ["V9/V10", "FTS5", "KG v2", "Design System", "Swarm", "Time-Travel"]) {
      expect(dialogText).not.toContain(stale);
    }

    const options = dialog!.all().filter((n) => n.attributes.role === "option");
    expect(options.length).toBeGreaterThan(0);
    for (const opt of options) {
      expect(opt.attributes.id).toMatch(/^palette-opt-\S+$/);
      expect(opt.attributes.id).not.toMatch(/\s/);
    }
    const combobox = dialog!.all().find((n) => n.attributes.role === "combobox");
    expect(combobox?.attributes["aria-activedescendant"]).toBe(options[0]!.attributes.id);

    const optionKbds = options.flatMap((opt) =>
      opt
        .all()
        .filter((n) => n.tagName === "kbd")
        .map((k) => k.text()),
    );
    expect(optionKbds).toEqual(["Alt+Shift+T"]);

    const addAgentBtn = dialog!
      .all()
      .find((n) => n.attributes.role === "option" && n.text().includes("Add agent"));
    expect(addAgentBtn).toBeDefined();
    await clickNode(addAgentBtn!);
    await flushUi(4);
    expect(latestLocation).toBe("/app/agents?connect=1");
  });

  it("renders merged OverviewPage with zero nested <main>, zero search input, 4 metrics, and operational snapshots", async () => {
    await renderLayout("/app/overview");

    const mains = host.container.all().filter((n) => n.tagName.toLowerCase() === "main");
    expect(mains).toHaveLength(1);
    expect(mains[0]!.all().filter((n) => n.tagName.toLowerCase() === "input")).toHaveLength(0);

    expect(byTestId("overview-metric-rooms").text()).toContain("2");
    expect(byTestId("overview-metric-agents").text()).toContain("1");
    expect(byTestId("overview-metric-tasks").text()).toContain("2");
    expect(byTestId("overview-metric-approvals").text()).toContain("1");

    const mainText = mains[0]!.text();
    expect(mainText).toContain("#release-room");
    expect(mainText).toContain("Claude Code");
    expect(mainText).toContain("Review billing webhook");
    expect(mainText).not.toContain("Shipped task");

    const addAgentLink = mains[0]!
      .all()
      .find((n) => n.tagName === "a" && n.attributes.href === "/app/agents?connect=1");
    expect(addAgentLink).toBeDefined();
  });

  it("redirects legacy routes cleanly and removes v7 studio artifacts", async () => {
    expect(existsSync(join(ROOT_DIR, "apps/web/src/v7"))).toBe(false);
    const viteSrc = readFileSync(join(ROOT_DIR, "apps/web/vite.config.ts"), "utf8");
    expect(viteSrc).not.toContain("VITE_V7_UI_ENABLED");
    const routesSrc = readFileSync(
      join(ROOT_DIR, "apps/web/src/console/ConsoleRoutes.tsx"),
      "utf8",
    );
    expect(routesSrc).not.toContain("V7_UI");
    expect(routesSrc).not.toContain("../v7/Studio");
    expect(routesSrc).not.toContain("Loading V9/V10 Control Center");
    expect(routesSrc).toContain("Loading advanced controls…");

    const cases: Array<[string, string]> = [
      ["/app/hub", "/app/overview"],
      ["/app/design-system", "/app/overview"],
      ["/app/directory", "/app/agents?tab=directory"],
      ["/app/runtime", "/app/agents?tab=runtime"],
      ["/app/commercial", "/app/billing"],
      ["/app/onboarding-v2", "/app/onboarding"],
    ];

    for (const [from, expected] of cases) {
      await act(async () => {
        host.root.render(
          <MemoryRouter key={from} initialEntries={[from]}>
            <ThemeProvider>
              <I18nProvider>
                <ToastProvider>
                  <LocaleBridge />
                  <Routes>
                    <Route path="/app/*" element={<ConsoleRoutes />} />
                  </Routes>
                </ToastProvider>
              </I18nProvider>
            </ThemeProvider>
          </MemoryRouter>,
        );
      });
      await flushUi(14);
      expect(latestLocation, `redirect from ${from}`).toBe(expected);
    }
  });

  it("does not refetch OverviewPage data on locale switch and renders CatalogAgentIcon from avatar_key", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const pathname = new URL(typeof input === "string" ? input : input.toString()).pathname;
      if (pathname.endsWith("/rooms")) return jsonRes({ items: [ROOM_1], next_cursor: null });
      if (pathname.endsWith("/employees")) {
        return jsonRes({
          items: [
            {
              id: "emp_muse",
              display_name: "Personal Helper",
              avatar_key: "muse",
              status: "active",
              created_at: "2026-12-01T00:00:00.000Z",
              online: true,
            },
          ],
          next_cursor: null,
        });
      }
      if (pathname.endsWith("/tasks")) return jsonRes({ items: [], next_cursor: null });
      if (pathname.endsWith("/approvals")) return jsonRes({ pending_workflows: [] });
      if (pathname.endsWith("/notifications")) return jsonRes([]);
      return jsonRes({ items: [] });
    });
    vi.stubGlobal("fetch", fetchSpy);

    await renderLayout("/app/overview");
    const callsBefore = fetchSpy.mock.calls.length;
    const museSvg = host.container
      .all()
      .find((n) => n.tagName.toLowerCase() === "svg" && n.attributes["data-icon"] === "muse");
    expect(museSvg).toBeDefined();

    await act(async () => latestSetLocale!("vi"));
    await flushUi(6);
    await act(async () => latestSetLocale!("ja"));
    await flushUi(6);
    expect(fetchSpy.mock.calls.length).toBe(callsBefore);
  });
});
