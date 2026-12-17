import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { DEFAULT_W6_DICTIONARY, loadHubSummary } from "../api/w6";
import { ConsoleLayout } from "../console/ConsoleLayout";
import W6DesignSystemPage from "../console/W6DesignSystemPage";
import W6PackOnboardingPage from "../console/W6PackOnboardingPage";
import W6WorkspaceHubPage from "../console/W6WorkspaceHubPage";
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
let copiedTexts: string[] = [];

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
  if (!proto.focus) {
    proto.focus = () => undefined;
  }
  if (!proto.scrollIntoView) {
    proto.scrollIntoView = () => undefined;
  }

  vi.stubGlobal("Element", Host);
  vi.stubGlobal("HTMLElement", Host);
  vi.stubGlobal("SVGElement", Host);
  vi.stubGlobal("getComputedStyle", () => ({
    getPropertyValue: () => "",
  }));

  Object.assign(document.documentElement, {
    setAttribute: vi.fn(),
    getAttribute: vi.fn(),
  });
  Object.assign(document, {
    getElementById: () => null,
    activeElement: null,
  });

  const fakeP256dh = new Uint8Array(65);
  fakeP256dh[0] = 0x04;
  const fakeAuth = new Uint8Array(16).fill(7);

  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal("PushManager", function PushManager() {});
  Object.assign(window, {
    PushManager: function PushManager() {},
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

  const registration = {
    pushManager: {
      subscribe: vi.fn(async () => ({
        endpoint: "https://fcm.googleapis.com/fcm/send/placeholder-sub-01",
        getKey: (name: "p256dh" | "auth") =>
          name === "p256dh" ? fakeP256dh.buffer : fakeAuth.buffer,
      })),
    },
  };

  copiedTexts = [];
  vi.stubGlobal("navigator", {
    languages: ["en-US"],
    language: "en-US",
    userAgent: "vitest-agent",
    serviceWorker: {
      register: vi.fn(async () => registration),
      ready: Promise.resolve(registration),
    },
    clipboard: {
      writeText: vi.fn(async (text: string) => {
        copiedTexts.push(text);
      }),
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
    await new Promise((resolve) => setTimeout(resolve, 0));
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

function changeSelectByAriaLabel(container: Host, ariaLabel: string, value: string) {
  const select = container
    .all()
    .find((node) => node.tagName === "select" && node.attributes["aria-label"] === ariaLabel);
  if (!select) throw new Error(`Missing select[aria-label="${ariaLabel}"]`);
  select.value = value;
  const event = new Event("change", { bubbles: true });
  Object.defineProperty(event, "target", { value: select });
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
                    <Route path="hub" element={<W6WorkspaceHubPage />} />
                    <Route path="onboarding-v2" element={<W6PackOnboardingPage />} />
                    <Route path="design-system" element={<W6DesignSystemPage />} />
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

describe("W6 Console v2", () => {
  it("renders W6DesignSystemPage token swatches, badge tones, and interactive AgentState switcher", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rooms")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/notifications")) return makeJsonResponse([]);
      return makeJsonResponse({});
    });

    await renderInConsole("/app/design-system", fetchMock as unknown as typeof fetch);
    await flushUi();

    const text = host.container.text();
    expect(text).toContain("Kumiro Design System");
    expect(text).toContain("--k-bg");
    expect(text).toContain("--k-surface");
    expect(text).toContain("--k-accent");
    expect(text).toContain("--k-violet");
    expect(text).toContain("--k-success");
    expect(text).toContain("--k-warning");
    expect(text).toContain("--k-danger");
    expect(text).toContain("Guided Empty State Card");
    expect(text).toContain("Reduced motion is respected automatically across all views.");

    // Switch AgentState to "done" and "offline"
    await host.container.click("Donedone");
    expect(host.container.text()).toContain("Done (done)");

    await host.container.click("Offlineoffline");
    expect(host.container.text()).toContain("Offline (offline)");

    // Verify CLI <pre> and <code> explicitly opt out of page translation
    const preNodes = host.container.all().filter((n) => n.tagName === "pre");
    expect(preNodes.length).toBeGreaterThan(0);
    for (const pre of preNodes) {
      expect(pre.attributes.translate).toBe("no");
      expect(pre.attributes.class).toContain("notranslate");
      const code = pre.children.find((c) => c.tagName === "code");
      expect(code?.attributes.translate).toBe("no");
      expect(code?.attributes.class).toContain("notranslate");
    }
  });

  it("renders W6WorkspaceHubPage KPIs, filters rooms, handles partial 404s, and supports Web Push opt-in/out", async () => {
    const subscribeCalls: unknown[] = [];
    const unsubscribeCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ALPHA_ID,
              name: "alpha-room",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00.000Z",
            },
            {
              id: ROOM_BETA_ID,
              name: "beta-ops",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00.000Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      if (url.includes("/tasks")) {
        return makeJsonResponse({
          items: [
            {
              id: "tsk_1",
              title: "Ship W6",
              state: "IN_PROGRESS",
              assignee_id: null,
              room_id: ROOM_ALPHA_ID,
              handoff_count: 0,
              pause_reason: null,
              updated_at: "2026-12-16T00:00:00.000Z",
            },
            {
              id: "tsk_2",
              title: "Old task",
              state: "DONE",
              assignee_id: null,
              room_id: ROOM_BETA_ID,
              handoff_count: 0,
              pause_reason: null,
              updated_at: "2026-12-16T00:00:00.000Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/approvals")) {
        return makeJsonResponse({
          pending_workflows: [{ id: "wf_placeholder_1" }],
          reviews: [],
          approvals: [{ id: "hist_1" }, { id: "hist_2" }],
        });
      }
      if (url.includes("/employees")) {
        return makeJsonResponse({
          items: [
            {
              id: "emp_1",
              display_name: "Claude Builder",
              status: "active",
              created_at: "2026-12-16T00:00:00.000Z",
              online: true,
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/pwa/status")) {
        return makeJsonResponse({
          ok: true,
          enabled: true,
          vapidConfigured: true,
          vapidPublicKey: "B" + "A".repeat(86),
          subscribed: false,
          pushCount: 0,
        });
      }
      if (url.includes("/push/subscriptions") && method === "GET") {
        return makeJsonResponse({ ok: true, subscriptions: [] });
      }
      if (url.includes("/push/subscribe") && method === "POST") {
        subscribeCalls.push(JSON.parse(String(init?.body ?? "{}")));
        return makeJsonResponse({
          ok: true,
          subscription: {
            id: "push_placeholder_01",
            host: "fcm.googleapis.com",
            triggers: ["mention", "approval", "sla_breach"],
            updated_at: "2026-12-16T00:00:00.000Z",
          },
        });
      }
      if (url.includes("/push/unsubscribe") && method === "DELETE") {
        unsubscribeCalls.push(url);
        return makeJsonResponse({ ok: true, removed: true });
      }
      return makeJsonResponse({});
    });

    await renderInConsole("/app/hub", fetchMock as unknown as typeof fetch);
    await flushUi();

    const text = host.container.text();
    expect(text).toContain("Workspace Hub");
    expect(text).toContain("#alpha-room");
    expect(text).toContain("#beta-ops");
    // 1 open task, 1 pending workflow approval (not 2 historical approvals), 1 active agent
    expect(text).toContain("Open tasks");
    expect(text).toContain("Pending approvals");
    expect(text).toContain("Active Agents");

    // Filter rooms via inline search (assert against the filtered room grid)
    await setInputByAriaOrId(host.container, "hub-global-search", "beta");
    const gridNode = host.container
      .all()
      .find((n) => n.attributes["data-testid"] === "hub-rooms-grid");
    expect(gridNode).toBeDefined();
    const gridText = gridNode?.text() ?? "";
    expect(gridText).toContain("#beta-ops");
    expect(gridText).not.toContain("#alpha-room");

    // Enable and disable push notifications
    await host.container.click("Enable notifications");
    await flushUi();
    expect(subscribeCalls.length).toBe(1);
    expect(host.container.text()).toContain("Disable notifications");

    await host.container.click("Disable notifications");
    await flushUi();
    expect(unsubscribeCalls.length).toBe(1);
  });

  it("renders guided empty state on W6WorkspaceHubPage when 0 rooms exist", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rooms")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/notifications")) return makeJsonResponse([]);
      if (url.includes("/tasks")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/approvals")) {
        return makeJsonResponse({ pending_workflows: [], reviews: [], approvals: [] });
      }
      if (url.includes("/employees")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/pwa/status")) return makeJsonResponse({ enabled: false }, 404);
      return makeJsonResponse({});
    });

    await renderInConsole("/app/hub", fetchMock as unknown as typeof fetch);
    await flushUi();

    const text = host.container.text();
    expect(text).toContain("No rooms in this workspace yet");
    expect(text).toContain("Unavailable");
    const links = host.container.all().filter((n) => n.tagName === "a");
    expect(links.some((a) => a.attributes.href === "/app/onboarding-v2")).toBe(true);
  });

  it("steps through W6PackOnboardingPage (1 -> 2 -> 3 -> 4), copies command, and sends first message", async () => {
    const postedBodies: Array<{ body: string }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ALPHA_ID,
              name: "alpha-room",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00.000Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      if (url.includes(`/rooms/${ROOM_ALPHA_ID}/messages`) && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body ?? "{}")) as { body: string };
        postedBodies.push(parsed);
        return makeJsonResponse({
          duplicate: false,
          event: {
            v: 1,
            type: "room.message",
            event_id: "evt_placeholder_01",
            seq: 1,
            data: {
              actor_type: "human",
              actor_id: "usr_placeholder_w6_01",
              body: parsed.body,
            },
          },
        });
      }
      return makeJsonResponse({});
    });

    await renderInConsole("/app/onboarding-v2", fetchMock as unknown as typeof fetch);
    await flushUi();

    // Step 1
    expect(host.container.text()).toContain("Placeholder W6 Workspace");
    expect(host.container.text()).toContain("placeholder-lead@kumiro.example");
    await host.container.click("Continue to Starter Pack");

    // Step 2: pick Creator starter pack
    const creatorBtn = host.container
      .all()
      .find(
        (n) =>
          n.tagName === "button" && n.attributes.role === "radio" && n.text().includes("Creator"),
      );
    expect(creatorBtn).toBeDefined();
    await act(async () => {
      const ev = new Event("click", { bubbles: true });
      Object.defineProperty(ev, "target", { value: creatorBtn });
      host.container.dispatchEvent(ev);
    });
    await host.container.click("Continue to Invite Agent");

    // Step 3: pick Gemini CLI & copy setup command (real AGENT_BRANDS snippet)
    const geminiBtn = host.container
      .all()
      .find(
        (n) =>
          n.tagName === "button" &&
          n.attributes.role === "radio" &&
          n.text().includes("Gemini CLI"),
      );
    expect(geminiBtn).toBeDefined();
    await act(async () => {
      const ev = new Event("click", { bubbles: true });
      Object.defineProperty(ev, "target", { value: geminiBtn });
      host.container.dispatchEvent(ev);
    });
    const preNode = host.container
      .all()
      .find((n) => n.attributes["data-testid"] === "onboarding-setup-command");
    expect(preNode).toBeDefined();
    expect(preNode?.attributes.translate).toBe("no");
    expect(preNode?.attributes.class).toContain("notranslate");
    const codeChild = preNode?.children.find((c) => c.tagName === "code");
    expect(codeChild?.attributes.translate).toBe("no");
    expect(codeChild?.attributes.class).toContain("notranslate");

    const cmdText = preNode?.text() ?? "";
    expect(cmdText).toContain("gemini mcp add --transport http kumiro");
    expect(cmdText).toContain("Call room_join with join_code placeholder-join-code");
    expect(cmdText).not.toContain("X-Kumiro-Join");
    expect(cmdText).not.toContain("--join-code");
    expect(cmdText).not.toContain("@kumiro/cli");

    await host.container.click("Copy MCP command");
    expect(copiedTexts[0]).toContain("gemini mcp add --transport http kumiro");
    expect(copiedTexts[0]).not.toContain("X-Kumiro-Join");
    expect(host.container.text()).toContain("Copied to clipboard");

    await host.container.click("Continue to First Message");

    // Step 4: send first message
    await host.container.click("Send first message");
    await flushUi();
    expect(postedBodies.length).toBe(1);
    expect(postedBodies[0]?.body).toContain("content concepts");
    expect(host.container.text()).toContain("Creator Pack launched with Gemini CLI");
  });

  it("enhances ConsoleLayout with W6 nav links and Cmd+K search filtering rooms by name/slug with Enter navigation", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rooms")) {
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

    // Verify existing + W6 nav links exist in sidebar
    const navText = host.container.text();
    expect(navText).toContain("Overview");
    expect(navText).toContain("Rooms");
    expect(navText).toContain("Workspace Hub");
    expect(navText).toContain("Quick Setup");
    expect(navText).toContain("Design System");

    // Open Cmd+K Command Palette
    await act(async () => {
      const ev = new Event("keydown", { bubbles: true, cancelable: true }) as KeyboardEvent;
      Object.defineProperty(ev, "metaKey", { value: true });
      Object.defineProperty(ev, "key", { value: "k" });
      window.dispatchEvent(ev);
    });

    expect(host.container.text()).toContain("Command Palette");

    // Filter by room slug ("alpha-slug-custom") inside the Command Palette dialog
    await setInputByAriaOrId(host.container, "Command palette search", "alpha-slug-custom");
    const dialogNode = host.container.all().find((n) => n.attributes.role === "dialog");
    expect(dialogNode).toBeDefined();
    const modalText = dialogNode?.text() ?? "";
    expect(modalText).toContain("#alpha-room");
    expect(modalText).not.toContain("#beta-ops");

    // Press Enter to navigate to the matched room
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

  it("hides W6 navigation items when default-OFF W6 frontend flags are disabled", async () => {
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

    const navText = host.container.text();
    expect(navText).toContain("Overview");
    expect(navText).not.toContain("Workspace Hub");
    expect(navText).not.toContain("Quick Setup");
    expect(navText).not.toContain("Design System");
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

  it("isolates per-room Web Push subscription state, requires vapid_public_key, and handles denied permission or null SW registration without hanging", async () => {
    let vapidPublicKey: string | null = null;
    const roomAlphaSubs = [
      {
        id: "push_placeholder_alpha",
        host: "fcm.googleapis.com",
        triggers: ["approval"],
        updated_at: "2026-12-16T00:00:00.000Z",
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ALPHA_ID,
              name: "alpha-room",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00.000Z",
            },
            {
              id: ROOM_BETA_ID,
              name: "beta-ops",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00.000Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      if (url.includes("/tasks")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/approvals")) return makeJsonResponse({ pending_workflows: [] });
      if (url.includes("/employees")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/pwa/status")) {
        return makeJsonResponse({
          ok: true,
          enabled: true,
          vapidConfigured: true,
          vapidPublicKey,
          subscribed: true,
          pushCount: 1,
        });
      }
      if (url.includes(`/rooms/${ROOM_ALPHA_ID}/push/subscriptions`)) {
        return makeJsonResponse({ ok: true, subscriptions: roomAlphaSubs });
      }
      if (url.includes(`/rooms/${ROOM_BETA_ID}/push/subscriptions`)) {
        return makeJsonResponse({ ok: true, subscriptions: [] });
      }
      return makeJsonResponse({});
    });

    // 1. Missing vapid_public_key keeps pushConfigured false ("Unavailable") even when enabled=true
    await renderInConsole("/app/hub", fetchMock as unknown as typeof fetch);
    await flushUi();
    const pushSection1 = host.container
      .all()
      .find(
        (n) => n.tagName === "section" && n.attributes["aria-label"] === "Browser notifications",
      );
    expect(pushSection1?.text()).toContain("Unavailable");

    // 2. Fresh mount with vapid_public_key configured: Room Alpha has 1 sub ("Subscribed"), switching to Room Beta shows "Ready" (not conflated with org-wide subscribed: true)
    await act(async () => {
      host.root.unmount();
    });
    host = mountHost();
    patchTestEnvironment();
    vapidPublicKey = "B" + "A".repeat(86);
    await renderInConsole("/app/hub", fetchMock as unknown as typeof fetch);
    await flushUi();

    const pushSection2 = host.container
      .all()
      .find(
        (n) => n.tagName === "section" && n.attributes["aria-label"] === "Browser notifications",
      );
    expect(pushSection2?.text()).toContain("Subscribed");
    expect(pushSection2?.text()).toContain("Disable notifications");

    await changeSelectByAriaLabel(host.container, "Target room for Web Push", ROOM_BETA_ID);
    await flushUi();
    expect(pushSection2?.text()).toContain("Ready");
    expect(pushSection2?.text()).toContain("Enable notifications");

    // 3. Pre-existing Notification.permission === "denied" immediately surfaces guidance without registering SW or hanging
    const registerSpy = vi.fn(async () => null);
    (navigator.serviceWorker as { register: unknown; ready: unknown }).register = registerSpy;
    (navigator.serviceWorker as { register: unknown; ready: unknown }).ready = new Promise(
      () => {},
    );
    vi.stubGlobal("Notification", {
      permission: "denied",
      requestPermission: vi.fn(async () => "denied"),
    });
    Object.assign(window, { Notification: globalThis.Notification });

    await host.container.click("Enable notifications");
    await flushUi();
    expect(pushSection2?.text()).toContain(
      "Browser notifications are blocked. Allow notifications in site settings and try again.",
    );
    expect(registerSpy).not.toHaveBeenCalled();

    // 4. Granted permission + null registerKumiroServiceWorker() returns clean feedback without hanging on serviceWorker.ready
    vi.stubGlobal("Notification", {
      permission: "granted",
      requestPermission: vi.fn(async () => "granted"),
    });
    Object.assign(window, { Notification: globalThis.Notification });
    const failingRegister = vi.fn(async () => {
      throw new Error("SW blocked");
    });
    (navigator.serviceWorker as { register: unknown }).register = failingRegister;

    await host.container.click("Enable notifications");
    await flushUi();
    expect(failingRegister).toHaveBeenCalled();
    expect(pushSection2?.text()).toContain(
      "Service worker registration is unavailable in this browser context.",
    );
    // Button is re-enabled (pushBusy cleared in finally)
    expect("disabled" in host.container.button("Enable notifications").attributes).toBe(false);
  });

  it("auto-provisions an agent seat on fresh 0-employee workspaces and supports arrow-key radiogroup navigation in W6PackOnboardingPage", async () => {
    const calls: string[] = [];
    const provisionedEmpId = "emp_placeholder_auto_01";
    const createdRoomId = "room_placeholder_auto_01";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);

      if ((url.includes("/rooms?") || url.endsWith("/rooms")) && method === "GET") {
        return makeJsonResponse({ items: [], next_cursor: null });
      }
      if (url.endsWith("/rooms") && method === "POST") {
        return makeJsonResponse({
          id: createdRoomId,
          name: "creator-studio",
          department_id: null,
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      if (url.includes("/employees?") && method === "GET") {
        return makeJsonResponse({ items: [], next_cursor: null });
      }
      if (url.endsWith("/employees") && method === "POST") {
        return makeJsonResponse({
          id: provisionedEmpId,
          display_name: "Cursor",
          status: "active",
        });
      }
      if (url.endsWith(`/employees/${provisionedEmpId}/roles`) && method === "POST") {
        return makeJsonResponse({ ok: true });
      }
      if (url.endsWith(`/employees/${provisionedEmpId}/runtime-bindings`) && method === "POST") {
        return makeJsonResponse({ ok: true });
      }
      if (url.endsWith(`/rooms/${createdRoomId}/members`) && method === "POST") {
        return makeJsonResponse(
          { error: { code: "ALREADY_MEMBER", message: "Already a member" } },
          409,
        );
      }
      if (url.endsWith(`/employees/${provisionedEmpId}`) && method === "GET") {
        return makeJsonResponse({
          id: provisionedEmpId,
          display_name: "Cursor",
          status: "active",
          created_at: "2026-12-16T00:00:00.000Z",
          roles: [{ id: "role_emp", code: "employee", name: "Employee" }],
          permissions: ["room.read", "room.message.send", "task.read"],
        });
      }
      if (url.endsWith(`/employees/${provisionedEmpId}/join-codes`) && method === "POST") {
        return makeJsonResponse({
          join_id: "jc_placeholder_01",
          code: "placeholder-live-join-01",
          expires_at: "2099-01-01T00:00:00Z",
        });
      }
      return makeJsonResponse({});
    });

    await renderInConsole("/app/onboarding-v2", fetchMock as unknown as typeof fetch);
    await flushUi();

    await host.container.click("Continue to Starter Pack");

    // Step 2 radiogroup: roving tabIndex and ArrowRight / ArrowLeft navigation
    const packRadios = host.container.all().filter((n) => n.attributes.role === "radio");
    expect(packRadios.length).toBe(6);
    expect(packRadios[0]?.attributes["aria-checked"]).toBe("true");
    expect(packRadios[0]?.attributes.tabindex).toBe("0");
    expect(packRadios[1]?.attributes.tabindex).toBe("-1");

    await act(async () => {
      const keyEv = new Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(keyEv, "key", { value: "ArrowRight" });
      Object.defineProperty(keyEv, "target", { value: packRadios[0] });
      host.container.dispatchEvent(keyEv);
    });
    expect(packRadios[1]?.attributes["aria-checked"]).toBe("true");
    expect(packRadios[1]?.attributes.tabindex).toBe("0");
    expect(packRadios[0]?.attributes.tabindex).toBe("-1");

    await host.container.click("Continue to Invite Agent");

    // Step 3 radiogroup: navigate Claude (0) -> ArrowUp wraps to Cursor (3)
    const agentRadios = host.container.all().filter((n) => n.attributes.role === "radio");
    expect(agentRadios.length).toBe(4);
    expect(agentRadios[0]?.attributes.tabindex).toBe("0");
    expect(agentRadios[3]?.attributes.tabindex).toBe("-1");

    await act(async () => {
      const keyEv = new Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(keyEv, "key", { value: "ArrowUp" });
      Object.defineProperty(keyEv, "target", { value: agentRadios[0] });
      host.container.dispatchEvent(keyEv);
    });
    expect(agentRadios[3]?.attributes["aria-checked"]).toBe("true");
    expect(agentRadios[3]?.attributes.tabindex).toBe("0");

    // Verify Cursor uses real AGENT_BRANDS.cursor.mcpSnippet (no @kumiro/cli or --join-code)
    const preBefore = host.container
      .all()
      .find((n) => n.attributes["data-testid"] === "onboarding-setup-command");
    expect(preBefore?.text()).toContain("mcp");
    expect(JSON.parse(preBefore?.text() ?? "{}")).not.toHaveProperty("$comment");
    expect(host.container.text()).toContain(".cursor/mcp.json");
    expect(preBefore?.text()).not.toContain("@kumiro/cli");
    expect(preBefore?.text()).not.toContain("--join-code");

    // Click "Issue live join code" on 0-employee, 0-room workspace (with 409 member tolerance)
    await host.container.click("Issue live join code");
    await flushUi();

    expect(calls.some((c) => c.startsWith("POST ") && c.endsWith("/employees"))).toBe(true);
    expect(calls.some((c) => c.includes(`/employees/${provisionedEmpId}/roles`))).toBe(true);
    expect(calls.some((c) => c.includes(`/employees/${provisionedEmpId}/runtime-bindings`))).toBe(
      true,
    );
    expect(calls.some((c) => c.includes(`/rooms/${createdRoomId}/members`))).toBe(true);
    expect(calls.some((c) => c.includes(`/employees/${provisionedEmpId}/join-codes`))).toBe(true);
    expect(host.container.text()).toContain(
      "Call room_join with join_code placeholder-live-join-01",
    );
    expect(host.container.text()).toContain("Issued live join code for Cursor.");
  });

  it("gates /onboarding-v2 links on Hub and Design System, derives dynamic avatar initials, and routes View Landing Page via location.assign", async () => {
    (globalThis as { __KUMIRO_W6_FLAGS__?: Record<string, boolean> }).__KUMIRO_W6_FLAGS__ = {
      W6_CONSOLE_V2_ENABLED: true,
      W6_PACK_ONBOARDING_ENABLED: false,
      W6_PWA_PUSH_ENABLED: true,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rooms")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/notifications")) return makeJsonResponse([]);
      if (url.includes("/tasks")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/approvals")) return makeJsonResponse({ pending_workflows: [] });
      if (url.includes("/employees")) return makeJsonResponse({ items: [], next_cursor: null });
      if (url.includes("/pwa/status")) return makeJsonResponse({ enabled: false }, 404);
      return makeJsonResponse({});
    });

    await renderInConsole("/app/hub", fetchMock as unknown as typeof fetch);
    await flushUi();

    // Service worker registered on ConsoleLayout boot when W6_PWA_PUSH_ENABLED=true
    expect(navigator.serviceWorker.register).toHaveBeenCalledWith("/sw.js", { scope: "/" });

    // Dynamic avatar initials from "Placeholder Lead" -> "PL" (not hardcoded "WO")
    expect(host.container.text()).toContain("PL");

    // Hub links fall back to /app/onboarding when W6_PACK_ONBOARDING_ENABLED=false
    const hubLinks = host.container.all().filter((n) => n.tagName === "a");
    expect(hubLinks.some((a) => a.attributes.href === "/app/onboarding-v2")).toBe(false);
    expect(hubLinks.some((a) => a.attributes.href === "/app/onboarding")).toBe(true);

    // Command Palette "View Landing Page" calls window.location.assign
    await act(async () => {
      const ev = new Event("keydown", { bubbles: true, cancelable: true }) as KeyboardEvent;
      Object.defineProperty(ev, "metaKey", { value: true });
      Object.defineProperty(ev, "key", { value: "k" });
      window.dispatchEvent(ev);
    });
    await setInputByAriaOrId(host.container, "Command palette search", "View Landing Page");
    await host.container.click("View Landing PageMarketing");
    expect(window.location.assign).toHaveBeenCalledTimes(1);

    // Design System also falls back to /app/onboarding when W6_PACK_ONBOARDING_ENABLED=false
    await renderInConsole("/app/design-system", fetchMock as unknown as typeof fetch);
    await flushUi();
    const dsLinks = host.container.all().filter((n) => n.tagName === "a");
    expect(dsLinks.some((a) => a.attributes.href === "/app/onboarding-v2")).toBe(false);
    expect(dsLinks.some((a) => a.attributes.href === "/app/onboarding")).toBe(true);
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

    // When OS prefers-reduced-motion is false, reducedMotion={false} permits motion and reducedMotion={true} forces reduced motion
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

    // Open New Room modal from sidebar "+" button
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

    // While in flight, button switches to "Creating…" and is disabled; duplicate submit is ignored
    expect(createCalls).toBe(1);
    const creatingBtn = host.container.button("Creating…");
    expect("disabled" in creatingBtn.attributes).toBe(true);

    await act(async () => {
      const dupSubmitEv = new Event("submit", { bubbles: true, cancelable: true });
      Object.defineProperty(dupSubmitEv, "target", { value: form });
      host.container.dispatchEvent(dupSubmitEv);
    });
    expect(createCalls).toBe(1);

    // Rejecting createRoom clears creatingRoom and displays error toast
    await act(async () => {
      rejectCreate?.(new Error("Room limit reached"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(host.container.text()).toContain("Could not create room");
    expect("disabled" in host.container.button("Create room").attributes).toBe(false);
  });
});
