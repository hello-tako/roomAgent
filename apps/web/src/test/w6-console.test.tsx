import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { DEFAULT_W6_DICTIONARY, loadHubSummary } from "../api/w6";
import { ConsoleLayout } from "../console/ConsoleLayout";
import { I18nProvider } from "../shared/i18n";
import { MotionProvider } from "../shared/motion";
import { AgentState } from "../shared/motion/AgentState";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const document = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});

const ORG_ID = "org_placeholder_w6_01";
const ROOM_ALPHA_ID = "room_placeholder_w6_alpha";
const ROOM_BETA_ID = "room_placeholder_w6_beta";

let host: ReturnType<typeof mountHost>;

function patchTestEnvironment() {
  const proto = Host.prototype as unknown as {
    querySelector?: (sel: string) => Host | null;
    querySelectorAll?: (sel: string) => Host[];
    focus?: () => void;
    scrollIntoView?: () => void;
  };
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
  if (!proto.focus) proto.focus = () => undefined;
  if (!proto.scrollIntoView) proto.scrollIntoView = () => undefined;

  vi.stubGlobal("Element", Host);
  vi.stubGlobal("HTMLElement", Host);
  vi.stubGlobal("SVGElement", Host);
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));

  Object.assign(document.documentElement, {
    setAttribute: vi.fn(),
    getAttribute: vi.fn(),
  });
  Object.assign(document, {
    getElementById: () => null,
    activeElement: null,
  });

  const media = Object.assign(new EventTarget(), { matches: true });
  Object.assign(window, {
    location: {
      protocol: "https:",
      hostname: "console.kumiro.example",
      assign: vi.fn(),
    },
    matchMedia: () => media,
    clearTimeout,
    localStorage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    sessionStorage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
  });

  vi.stubGlobal("navigator", {
    languages: ["en-US"],
    language: "en-US",
    userAgent: "vitest-agent",
    serviceWorker: {
      register: vi.fn(async () => ({})),
      ready: Promise.resolve({}),
    },
  });
}

function makeJsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(data),
    json: async () => data,
  } as unknown as Response;
}

function seedSession() {
  saveSession({
    orgId: ORG_ID,
    token: "placeholder-session-token",
    expiresAt: "2099-01-01T00:00:00Z",
    user: {
      id: "usr_placeholder_w6_01",
      display_name: "Placeholder Lead",
      email: "placeholder-lead@kumiro.example",
      provider: "github",
    },
    workspaces: [
      {
        id: ORG_ID,
        name: "Placeholder W6 Workspace",
        slug: "placeholder-w6-workspace",
        status: "active",
        role: "owner",
      },
    ],
  });
}

async function flushUi() {
  await act(async () => {
    await new Promise((resolveFn) => setTimeout(resolveFn, 0));
  });
}

function setInputByAriaOrId(container: Host, key: string, value: string) {
  const input = container
    .all()
    .find(
      (node) =>
        (node.tagName === "input" || node.tagName === "textarea") &&
        (node.attributes.id === key || node.attributes["aria-label"] === key),
    );
  if (!input) throw new Error(`Missing input ${key}`);
  input.setAttribute("value", value);
  const event = new Event("input", { bubbles: true });
  Object.defineProperty(event, "target", { value: input });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location-probe">{loc.pathname}</div>;
}

function renderInConsole(initialPath: string, fetchImpl: typeof fetch) {
  vi.stubGlobal("fetch", fetchImpl);
  return act(async () => {
    host.root.render(
      <MotionProvider>
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <MemoryRouter initialEntries={[initialPath]}>
                <Routes>
                  <Route path="/app/*" element={<ConsoleLayout />}>
                    <Route path="rooms/:roomId" element={<LocationProbe />} />
                    <Route path="*" element={<LocationProbe />} />
                  </Route>
                </Routes>
              </MemoryRouter>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </MotionProvider>,
    );
  });
}

beforeEach(() => {
  (globalThis as { __KUMIRO_W6_FLAGS__?: Record<string, boolean> }).__KUMIRO_W6_FLAGS__ = {
    W6_CONSOLE_V2_ENABLED: true,
    W6_PACK_ONBOARDING_ENABLED: true,
    W6_PWA_PUSH_ENABLED: true,
  };
  host = mountHost();
  patchTestEnvironment();
  seedSession();
});

afterEach(async () => {
  delete (globalThis as { __KUMIRO_W6_FLAGS__?: Record<string, boolean> }).__KUMIRO_W6_FLAGS__;
  clearSession();
  await act(async () => {
    host.root.unmount();
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Console shell & retained W6 utilities", () => {
  it("removes retired standalone W6 page modules", () => {
    for (const file of [
      "../console/W6DesignSystemPage.tsx",
      "../console/W6PackOnboardingPage.tsx",
      "../console/W6WorkspaceHubPage.tsx",
    ]) {
      expect(existsSync(resolve(__dirname, file)), file).toBe(false);
    }
  });

  it("keeps sidebar strictly to the 7 core items and filters Cmd+K rooms by slug with Enter navigation", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ALPHA_ID,
              name: "alpha-room",
              slug: "alpha-slug-custom",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00.000Z",
            },
            {
              id: ROOM_BETA_ID,
              name: "beta-ops",
              slug: "beta-ops-slug",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00.000Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      return makeJsonResponse({});
    });

    await renderInConsole("/app/overview-probe", fetchMock as unknown as typeof fetch);
    await flushUi();

    const navText = host.container.text();
    expect(navText).toContain("Overview");
    expect(navText).toContain("Rooms");
    expect(navText).toContain("Agents");
    expect(navText).toContain("Tasks");
    expect(navText).toContain("Integrations");
    expect(navText).toContain("Billing");
    expect(navText).toContain("Settings");
    expect(navText).not.toContain("Workspace Hub");
    expect(navText).not.toContain("Quick Setup");
    expect(navText).not.toContain("Design System");

    await act(async () => {
      const ev = new Event("keydown", { bubbles: true, cancelable: true }) as KeyboardEvent;
      Object.defineProperty(ev, "metaKey", { value: true });
      Object.defineProperty(ev, "key", { value: "k" });
      window.dispatchEvent(ev);
    });

    expect(host.container.text()).toContain("Command Palette");

    await setInputByAriaOrId(host.container, "Command palette search", "alpha-slug-custom");
    const dialogNode = host.container.all().find((n) => n.attributes.role === "dialog");
    expect(dialogNode).toBeDefined();
    const modalText = dialogNode?.text() ?? "";
    expect(modalText).toContain("#alpha-room");
    expect(modalText).not.toContain("#beta-ops");

    const paletteInput = host.container
      .all()
      .find(
        (n) => n.tagName === "input" && n.attributes["aria-label"] === "Command palette search",
      );
    expect(paletteInput).toBeDefined();
    await act(async () => {
      const enterEv = new Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(enterEv, "key", { value: "Enter" });
      Object.defineProperty(enterEv, "target", { value: paletteInput });
      host.container.dispatchEvent(enterEv);
    });
    await flushUi();

    expect(host.container.text()).toContain(`/app/rooms/${ROOM_ALPHA_ID}`);
  });

  it("skips service worker registration when W6_PWA_PUSH_ENABLED is disabled", async () => {
    (globalThis as { __KUMIRO_W6_FLAGS__?: Record<string, boolean> }).__KUMIRO_W6_FLAGS__ = {
      W6_CONSOLE_V2_ENABLED: false,
      W6_PACK_ONBOARDING_ENABLED: false,
      W6_PWA_PUSH_ENABLED: false,
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rooms")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/notifications")) return makeJsonResponse([]);
      return makeJsonResponse({});
    });

    await renderInConsole("/app/overview-probe", fetchMock as unknown as typeof fetch);
    await flushUi();

    expect(host.container.text()).toContain("Overview");
    expect(navigator.serviceWorker.register).not.toHaveBeenCalled();
  });

  it("excludes COMPLETED, APPROVED, FAILED, CANCELLED, and EXPIRED tasks from loadHubSummary.openTaskCount", async () => {
    expect(DEFAULT_W6_DICTIONARY.onboarding.step1Title).toBe("1. Workspace identity");
    expect(DEFAULT_W6_DICTIONARY.onboarding.step2Title).toBe("2. Choose starter pack");
    expect(DEFAULT_W6_DICTIONARY.onboarding.step3Title).toBe("3. Invite MCP agent");
    expect(DEFAULT_W6_DICTIONARY.onboarding.step4Title).toBe("4. Launch checklist");

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rooms")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/tasks")) {
        const makeTask = (id: string, state: string) => ({
          id,
          title: `Task ${id}`,
          state,
          assignee_id: null,
          room_id: ROOM_ALPHA_ID,
          handoff_count: 0,
          pause_reason: null,
          updated_at: "2026-12-16T00:00:00.000Z",
        });
        return makeJsonResponse({
          items: [
            makeTask("t_open", "OPEN"),
            makeTask("t_in_prog", "IN_PROGRESS"),
            makeTask("t_completed", "COMPLETED"),
            makeTask("t_approved", "APPROVED"),
            makeTask("t_failed", "FAILED"),
            makeTask("t_cancelled", "CANCELLED"),
            makeTask("t_expired", "EXPIRED"),
            makeTask("t_done", "done"),
            makeTask("t_closed", "closed"),
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/approvals")) return makeJsonResponse({ pending_workflows: [] });
      if (url.includes("/employees")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/pwa/status")) return makeJsonResponse({ enabled: false }, 404);
      return makeJsonResponse({});
    });

    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);
    const summary = await loadHubSummary(ORG_ID);
    expect(summary.tasks.length).toBe(9);
    expect(summary.openTaskCount).toBe(2);
  });

  it("registers service worker when enabled, derives dynamic avatar initials, omits /onboarding-v2 links, and routes View Landing Page via location.assign", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rooms")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/notifications")) return makeJsonResponse([]);
      return makeJsonResponse({});
    });

    await renderInConsole("/app/overview-probe", fetchMock as unknown as typeof fetch);
    await flushUi();

    expect(navigator.serviceWorker.register).toHaveBeenCalledWith("/sw.js", { scope: "/" });
    expect(host.container.text()).toContain("PL");

    const links = host.container.all().filter((n) => n.tagName === "a");
    expect(links.some((a) => a.attributes.href === "/app/onboarding-v2")).toBe(false);
    expect(links.some((a) => a.attributes.href === "/app/design-system")).toBe(false);
    expect(links.some((a) => a.attributes.href === "/app/hub")).toBe(false);

    await act(async () => {
      const ev = new Event("keydown", { bubbles: true, cancelable: true }) as KeyboardEvent;
      Object.defineProperty(ev, "metaKey", { value: true });
      Object.defineProperty(ev, "key", { value: "k" });
      window.dispatchEvent(ev);
    });
    await setInputByAriaOrId(host.container, "Command palette search", "View Landing Page");
    await host.container.click("View Landing PageMarketing");
    expect(window.location.assign).toHaveBeenCalledTimes(1);
  });

  it("honors OS prefers-reduced-motion: reduce in AgentState even when reducedMotion={false} is passed", async () => {
    const media = Object.assign(new EventTarget(), { matches: true });
    Object.assign(window, { matchMedia: () => media });

    await act(async () => {
      host.root.render(
        <MotionProvider>
          <AgentState state="working" label="Working" reducedMotion={false} />
        </MotionProvider>,
      );
    });

    const stateSpan = host.container.all().find((n) => n.attributes.class === "v8-state");
    const artSpan = host.container.all().find((n) => n.attributes.class === "v8-state-art");
    expect(stateSpan?.attributes["data-reduced-motion"]).toBe("true");
    expect(artSpan?.attributes["data-reduced-motion"]).toBe("true");

    await act(async () => {
      media.matches = false;
      media.dispatchEvent(new Event("change"));
    });
    expect(stateSpan?.attributes["data-reduced-motion"]).toBe("false");
    expect(artSpan?.attributes["data-reduced-motion"]).toBe("false");

    await act(async () => {
      host.root.render(
        <MotionProvider>
          <AgentState state="offline" label="Offline" reducedMotion={true} />
        </MotionProvider>,
      );
    });
    const offlineState = host.container.all().find((n) => n.attributes.class === "v8-state");
    expect(offlineState?.attributes["data-reduced-motion"]).toBe("true");
    const staticBox = host.container.all().find((n) => n.attributes.class === "v8-static-state");
    expect(staticBox).toBeDefined();
    const offlineSvg = staticBox?.all().find((n) => n.tagName === "svg");
    expect(offlineSvg?.attributes.width).toBe("20");
    expect(offlineSvg?.attributes.height).toBe("20");
  });

  it("guards ConsoleLayout room creation against double submits and surfaces an error toast on failure", async () => {
    let rejectCreate: ((reason?: unknown) => void) | null = null;
    let createCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if ((url.includes("/rooms?") || url.endsWith("/rooms")) && method === "GET") {
        return makeJsonResponse({ items: [], next_cursor: null });
      }
      if (url.endsWith("/rooms") && method === "POST") {
        createCalls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          rejectCreate = reject;
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      return makeJsonResponse({});
    });

    await renderInConsole("/app/overview-probe", fetchMock as unknown as typeof fetch);
    await flushUi();

    const addRoomBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.attributes["aria-label"] === "Create room");
    expect(addRoomBtn).toBeDefined();
    await act(async () => {
      const ev = new Event("click", { bubbles: true });
      Object.defineProperty(ev, "target", { value: addRoomBtn });
      host.container.dispatchEvent(ev);
    });

    const nameInput = host.container
      .all()
      .find((n) => n.tagName === "input" && n.attributes.placeholder === "e.g. payments-worker");
    expect(nameInput).toBeDefined();
    nameInput!.setAttribute("value", "ops-room");
    await act(async () => {
      const inputEv = new Event("input", { bubbles: true });
      Object.defineProperty(inputEv, "target", { value: nameInput });
      host.container.dispatchEvent(inputEv);
    });

    const form = host.container.all().find((n) => n.tagName === "form");
    expect(form).toBeDefined();
    await act(async () => {
      const submitEv = new Event("submit", { bubbles: true, cancelable: true });
      Object.defineProperty(submitEv, "target", { value: form });
      host.container.dispatchEvent(submitEv);
    });
    await flushUi();

    expect(createCalls).toBe(1);
    const creatingBtn = host.container.button("Creating…");
    expect("disabled" in creatingBtn.attributes).toBe(true);

    await act(async () => {
      const dupSubmitEv = new Event("submit", { bubbles: true, cancelable: true });
      Object.defineProperty(dupSubmitEv, "target", { value: form });
      host.container.dispatchEvent(dupSubmitEv);
    });
    expect(createCalls).toBe(1);

    await act(async () => {
      rejectCreate?.(new Error("Room limit reached"));
      await new Promise((resolveFn) => setTimeout(resolveFn, 0));
    });
    expect(host.container.text()).toContain("Could not create room");
    expect("disabled" in host.container.button("Create room").attributes).toBe(false);
  });
});
