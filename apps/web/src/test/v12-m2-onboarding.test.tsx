import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, cookie: "", hidden: false, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const envState = vi.hoisted(() => ({
  signupEnabled: true,
  githubInstallUrl: "",
}));

vi.mock(import("../shared/constants"), async (original) => {
  const mod = await original();
  return {
    ...mod,
    isSignupEnabled: () => envState.signupEnabled,
    get GITHUB_APP_INSTALL_URL() {
      return envState.githubInstallUrl;
    },
  };
});

import {
  clearAuthHandoff,
  clearSession,
  getStoredSession,
  readReferralCode,
  rememberOAuthProvider,
  saveAuthHandoff,
  saveSession,
} from "../api/session";
import { OnboardingPage } from "../console/OnboardingPage";
import { I18nProvider, useI18n, type Locale } from "../shared/i18n";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";

const ROOT_DIR = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const ORG_ID = "org_m2_onb_01";
const PROGRESS_KEY = "kumiro.onboarding.v1";

let host: ReturnType<typeof mountHost>;
let sessionMap: Map<string, string>;
let latestPath = "";
let setLocaleRef: ((next: Locale) => void) | null = null;
let renderSeq = 0;

function makeStorage(map: Map<string, string>): Storage {
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  };
}

function Bridge() {
  const loc = useLocation();
  latestPath = `${loc.pathname}${loc.search}`;
  setLocaleRef = useI18n().setLocale;
  return null;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function flush(ticks = 10) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function renderOnboarding(initialUrl = "/app/onboarding") {
  renderSeq += 1;
  await act(async () => {
    host.root.render(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter key={renderSeq} initialEntries={[initialUrl]}>
              <Bridge />
              <Routes>
                <Route path="/app/onboarding" element={<OnboardingPage />} />
                <Route path="/app/signup" element={<div data-testid="page-signup">Signup</div>} />
                <Route path="/app/login" element={<div data-testid="page-login">Login</div>} />
                <Route path="/app/checkout" element={<div data-testid="page-checkout">Pay</div>} />
                <Route path="/app/overview" element={<div data-testid="page-overview">Home</div>} />
                <Route path="/app/rooms/:id" element={<div data-testid="page-room">Room</div>} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
  });
  await flush(12);
}

const find = (pred: (n: Host) => boolean) => host.container.all().find(pred);
const byId = (id: string) => find((n) => n.attributes.id === id);
const byTestId = (id: string) => find((n) => n.attributes["data-testid"] === id);

async function click(target: Host | undefined) {
  if (!target) throw new Error("Missing click target");
  const ev = new Event("click", { bubbles: true });
  Object.defineProperty(ev, "target", { value: target });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
  await flush(12);
}

async function setInput(target: Host | undefined, value: string) {
  if (!target) throw new Error("Missing input target");
  const tracked = target as Host & { _valueTracker?: { setValue: (v: string) => void } };
  const prev = target.attributes.value ?? "";
  target.setAttribute("value", value);
  tracked._valueTracker?.setValue(prev);
  const ev = new Event("input", { bubbles: true });
  Object.defineProperty(ev, "target", { value: target });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
  await flush(4);
}

async function toggleCheckbox(target: Host | undefined, checked: boolean) {
  if (!target) throw new Error("Missing checkbox target");
  const tracked = target as Host & {
    checked: boolean;
    _valueTracker?: { setValue: (v: string) => void };
  };
  tracked.checked = checked;
  tracked._valueTracker?.setValue(String(!checked));
  const ev = new Event("click", { bubbles: true });
  Object.defineProperty(ev, "target", { value: target });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
  await flush(6);
}

async function keyDown(target: Host | undefined, key: string) {
  if (!target) throw new Error("Missing keydown target");
  const ev = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key });
  Object.defineProperty(ev, "target", { value: target });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
  await flush(4);
}

async function submitForm(target: Host | undefined) {
  if (!target) throw new Error("Missing form target");
  const ev = new Event("submit", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: target });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
  await flush(18);
}

async function switchLocale(loc: Locale) {
  await act(async () => {
    setLocaleRef?.(loc);
  });
  await flush(10);
}

function assertNoJargon(text: string) {
  expect(text).not.toMatch(
    /\b(W[1-8]|V[7-9]|V10|V11|Hyperion|room_join|room_heartbeat|JOIN-94|FEATURE_DISABLED|disabled_off)\b|\bplaceholder-[a-z0-9_-]*|\bcoming soon\b|sắp ra mắt|\bVITE_[A-Z0-9_]+|\bENABLE_[A-Z0-9_]+/i,
  );
}

function seedSession(name = "Acme Studio") {
  saveSession({
    orgId: ORG_ID,
    token: "",
    expiresAt: "2099-01-01T00:00:00Z",
    totpRequired: false,
    user: { id: "usr_1", email: "owner@kumiro.example", display_name: "Owner", provider: "google" },
    workspaces: [{ id: ORG_ID, name, slug: "acme-studio", status: "active", role: "owner" }],
  });
}

function setupDom() {
  host = mountHost();
  sessionMap = new Map<string, string>();
  const localMap = new Map<string, string>();
  latestPath = "";
  setLocaleRef = null;
  envState.signupEnabled = true;
  envState.githubInstallUrl = "";

  const proto = Host.prototype as unknown as {
    focus?: () => void;
    querySelector?: () => Host | null;
    querySelectorAll?: () => Host[];
  };
  proto.focus ??= () => undefined;
  proto.querySelector ??= () => null;
  proto.querySelectorAll ??= () => [];

  Object.defineProperty(Host.prototype, "checked", {
    configurable: true,
    get(this: Host) {
      return this.attributes.checked === "true";
    },
    set(this: Host, val: boolean) {
      if (val) this.attributes.checked = "true";
      else delete this.attributes.checked;
    },
  });
  Object.defineProperty(Host.prototype, "type", {
    configurable: true,
    get(this: Host) {
      return this.attributes.type ?? "";
    },
    set(this: Host, val: string) {
      this.attributes.type = String(val);
    },
  });
  Object.defineProperty(Host.prototype, "nodeValue", {
    configurable: true,
    get(this: Host) {
      return this.textContent;
    },
    set(this: Host, val: string | null) {
      this.textContent = val ?? "";
    },
  });

  vi.stubGlobal("Element", Host);
  vi.stubGlobal("HTMLElement", Host);
  vi.stubGlobal("SVGElement", Host);
  vi.stubGlobal("HTMLInputElement", Host);
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
  Object.assign(document.documentElement, {
    setAttribute: vi.fn(),
    getAttribute: vi.fn(() => "light"),
    classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() },
  });
  Object.assign(document, { cookie: "", title: "", hidden: false, activeElement: null });

  const sStorage = makeStorage(sessionMap);
  const lStorage = makeStorage(localMap);
  vi.stubGlobal("sessionStorage", sStorage);
  vi.stubGlobal("localStorage", lStorage);
  const media = Object.assign(new EventTarget(), {
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  Object.assign(window, {
    document,
    sessionStorage: sStorage,
    localStorage: lStorage,
    setTimeout: (...a: Parameters<typeof setTimeout>) => globalThis.setTimeout(...a),
    clearTimeout: (...a: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...a),
    setInterval: (...a: Parameters<typeof setInterval>) => globalThis.setInterval(...a),
    clearInterval: (...a: Parameters<typeof clearInterval>) => globalThis.clearInterval(...a),
    matchMedia: () => media,
    location: {
      protocol: "https:",
      hostname: "console.kumiro.example",
      origin: "https://console.kumiro.example",
      pathname: "/app/onboarding",
      search: "",
      href: "https://console.kumiro.example/app/onboarding",
      assign: vi.fn(),
      replace: vi.fn(),
    },
    navigator: {
      language: "en-US",
      languages: ["en-US"],
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    },
  });
  vi.stubGlobal("navigator", window.navigator);
  clearAuthHandoff();
  clearSession();
}

describe("M2 T028: Single 4-step OnboardingPage", () => {
  beforeEach(() => {
    setupDom();
  });

  afterEach(() => {
    act(() => {
      host.root.unmount();
    });
    vi.restoreAllMocks();
  });

  it("stays <= 600 LOC, uses no hardcoded colors, and reuses UniversalConnectAgentModal", () => {
    const src = readFileSync(resolve(ROOT_DIR, "apps/web/src/console/OnboardingPage.tsx"), "utf8");
    const loc = src.endsWith("\n") ? src.split("\n").length - 1 : src.split("\n").length;
    expect(loc).toBeLessThanOrEqual(600);
    expect(src).toContain("UniversalConnectAgentModal");
    expect(src).not.toMatch(/issueAgentJoinCode|prepareOnboardingAgent/);
    expect(src).not.toMatch(
      /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|\b(?:rgba?|hsla?)\s*\(/,
    );
  });

  it("redirects unauthenticated visitors without OAuth provider to /signup or /login respecting isSignupEnabled()", async () => {
    envState.signupEnabled = true;
    await renderOnboarding("/app/onboarding?plan=pro_monthly&seats=3&ref=partner_9");
    expect(byTestId("page-signup")).toBeTruthy();
    expect(latestPath).toBe("/app/signup?plan=pro_monthly&seats=3&ref=partner_9");
    expect(readReferralCode()).toBe("partner_9");

    envState.signupEnabled = false;
    await renderOnboarding("/app/onboarding?plan=pro_monthly&seats=3&ref=partner_9");
    expect(byTestId("page-login")).toBeTruthy();
    expect(latestPath).toBe("/app/login?plan=pro_monthly&seats=3&ref=partner_9");
  });

  it("localizes header, 4-step progress grid, purpose cards, and document.title in EN/VI/JA", async () => {
    rememberOAuthProvider("google");
    saveAuthHandoff({ source: "signup", termsAccepted: true });
    await renderOnboarding();

    const ol = find((n) => n.tagName === "ol")!;
    expect(ol.attributes.class).toContain("grid-cols-2");
    expect(ol.attributes.class).toContain("sm:grid-cols-4");
    expect(find((n) => n.tagName === "aside")).toBeUndefined();
    expect(document.title).toBe("Workspace setup — Kumiro");
    expect(host.container.text()).toContain("Personal assistants");
    expect(host.container.text()).toContain("Ops & Support");
    assertNoJargon(host.container.text());

    await switchLocale("vi");
    expect(document.title).toBe("Thiết lập workspace — Kumiro");
    expect(host.container.text()).toContain("Trợ lý cá nhân");
    expect(host.container.text()).toContain("Vận hành & Hỗ trợ");
    assertNoJargon(host.container.text());

    await switchLocale("ja");
    expect(document.title).toBe("ワークスペース設定 — Kumiro");
    expect(host.container.text()).toContain("パーソナルアシスタント");
    expect(host.container.text()).toContain("運用・サポート");
    assertNoJargon(host.container.text());
  });

  it("updates live slug, enforces Terms + TERMS_REQUIRED reset, and avoids duplicate workspace/room calls on Back", async () => {
    rememberOAuthProvider("google");
    saveAuthHandoff({ source: "signup", termsAccepted: true });
    let wsCreates = 0;
    let wsUpdates = 0;
    let roomCreates = 0;
    let lastRoomName = "";
    let failTermsOnce = true;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/oauth/google/workspace")) {
        wsCreates += 1;
        if (failTermsOnce) {
          failTermsOnce = false;
          return json({ error: { code: "TERMS_REQUIRED", message: "Accept terms" } }, 400);
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
        expect(body).toMatchObject({ terms_accepted: true });
        return json({
          workspace_id: ORG_ID,
          session_id: "ses_1",
          token: "",
          expires_at: "2099-01-01T00:00:00Z",
          token_type: "Cookie",
        });
      }
      if (url.endsWith("/auth/me")) {
        return json({
          org_id: ORG_ID,
          expires_at: "2099-01-01T00:00:00Z",
          totp_required: false,
          user: {
            id: "usr_1",
            email: "owner@kumiro.example",
            display_name: "Owner",
            provider: "google",
          },
          workspaces: [
            { id: ORG_ID, name: "Đội Dev", slug: "doi-dev", status: "active", role: "owner" },
          ],
        });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/profile`)) {
        wsUpdates += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
        return json({ id: ORG_ID, name: body.name });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/rooms`) && init?.method === "POST") {
        roomCreates += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
        lastRoomName = body.name;
        return json({ id: `room_${roomCreates}`, name: body.name, department_id: null });
      }
      return json({ items: [] });
    });

    await renderOnboarding();
    const wsInput = byId("onb-workspace-name")!;
    expect(
      wsInput.attributes.maxlength ??
        wsInput.attributes.maxLength ??
        String((wsInput as Host & { maxLength?: number }).maxLength ?? ""),
    ).toBe("80");
    await setInput(wsInput, "Đội Dev & Ops!");
    expect(byId("onb-slug")?.text()).toBe("doi-dev-ops");

    // Keyboard arrow switches purpose personal -> coding
    const rg = find((n) => n.attributes.role === "radiogroup")!;
    await keyDown(rg, "ArrowRight");
    expect(byId("p-coding")?.attributes["aria-checked"]).toBe("true");

    // Short name rejected locally
    await setInput(wsInput, "A");
    await click(host.container.button("Continue"));
    expect(find((n) => n.attributes.role === "alert")).toBeTruthy();
    expect(wsCreates).toBe(0);

    // Server TERMS_REQUIRED reveals unchecked checkbox & blocks Continue
    await setInput(wsInput, "Đội Dev");
    await click(host.container.button("Continue"));
    expect(wsCreates).toBe(1);
    const cb = byTestId("onboarding-terms-checkbox") as Host & { checked: boolean; name?: string };
    expect(cb.checked).toBe(false);
    expect(cb.name ?? cb.attributes.name).toBe("terms_accepted");
    expect("disabled" in host.container.button("Continue").attributes).toBe(true);

    await toggleCheckbox(cb, true);
    await click(host.container.button("Continue"));
    expect(wsCreates).toBe(2);

    // Step 2: coding primary suggestion & chips
    expect(byId("onb-room-name")?.attributes.value).toBe("dev-core");
    expect(host.container.text()).toContain("#web-app");
    expect(host.container.text()).toContain("#release-ops");

    // Back to Step 1 with unchanged name -> no workspace update or duplicate create
    await click(host.container.button("Back"));
    await click(host.container.button("Continue"));
    expect(wsCreates).toBe(2);
    expect(wsUpdates).toBe(0);

    // Back to Step 1 with changed name -> updates profile once
    await click(host.container.button("Back"));
    await setInput(byId("onb-workspace-name"), "Acme Renamed");
    await click(host.container.button("Continue"));
    expect(wsCreates).toBe(2);
    expect(wsUpdates).toBe(1);

    // Click chip #web-app and create room
    await click(host.container.button("#web-app"));
    await click(host.container.button("Continue"));
    expect(roomCreates).toBe(1);
    expect(lastRoomName).toBe("web-app");

    // Back to Step 2 with same name -> reuses room
    await click(host.container.button("Back"));
    await click(host.container.button("Continue"));
    expect(roomCreates).toBe(1);

    // Back to Step 2 with new name -> creates new room
    await click(host.container.button("Back"));
    await setInput(byId("onb-room-name"), "release-ops");
    await click(host.container.button("Continue"));
    expect(roomCreates).toBe(2);
    expect(lastRoomName).toBe("release-ops");
  });

  it("maps creator and ops purpose cards to their exact room suggestions", async () => {
    seedSession("Studio One");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ items: [] }));

    await renderOnboarding();
    await click(host.container.button("Back"));
    await click(byId("p-creator"));
    expect(byId("p-creator")?.attributes["aria-checked"]).toBe("true");
    await click(host.container.button("Continue"));
    expect(byId("onb-room-name")?.attributes.value).toBe("content-studio");
    expect(host.container.text()).toContain("#script-drafts");
    expect(host.container.text()).toContain("#launch-media");

    await click(host.container.button("Back"));
    await click(byId("p-ops"));
    await click(host.container.button("Continue"));
    expect(byId("onb-room-name")?.attributes.value).toBe("ops-desk");
    expect(host.container.text()).toContain("#support-queue");
    expect(host.container.text()).toContain("#weekly-sync");
  });

  it("embeds UniversalConnectAgentModal inline, gates Continue until connected, deduplicates, and preserves badge across tab switches", async () => {
    seedSession("Muse Org");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === `/orgs/${ORG_ID}/rooms` && init?.method === "POST") {
        return json({ id: "room_1", name: "daily-assistants", department_id: null });
      }
      if (path === `/orgs/${ORG_ID}/employees` && init?.method === "POST") {
        return json({ id: "emp_neo", display_name: "FPT AI / Neo Agent", status: "active" });
      }
      if (
        path.endsWith("/roles") ||
        path.endsWith("/runtime-bindings") ||
        path.endsWith("/members") ||
        path.endsWith("/runner")
      ) {
        return json({ ok: true });
      }
      if (path === `/orgs/${ORG_ID}/employees/emp_neo` && init?.method === "PATCH") {
        return json({ id: "emp_neo", display_name: "FPT AI / Neo Agent", status: "active" });
      }
      return json({ items: [] });
    });

    await renderOnboarding();
    // Existing session starts at Step 2
    expect(byId("onb-room-name")?.attributes.value).toBe("daily-assistants");
    await click(host.container.button("Continue"));

    expect(byTestId("connect-agent-inline")).toBeTruthy();
    expect(byTestId("connect-agent-backdrop")).toBeUndefined();
    expect(byTestId("onboarding-connected-agents")).toBeUndefined();
    expect("disabled" in host.container.button("Continue").attributes).toBe(true);
    expect(host.container.button("Skip this step")).toBeTruthy();

    // Selecting a card never marks it connected before onAgentConnected fires
    await click(byTestId("agent-card-muse"));
    expect(byTestId("onboarding-connected-agents")).toBeUndefined();
    expect("disabled" in host.container.button("Continue").attributes).toBe(true);

    // Real onAgentConnected via BYOK runner save enables Continue & shows green badge
    await click(byTestId("connect-tab-byok"));
    await setInput(byId("byok-api-key"), "test-runner-credential");
    await submitForm(find((n) => n.tagName === "form"));
    expect(byTestId("onboarding-connected-agents")?.text()).toContain("FPT AI / Neo Agent");
    expect("disabled" in host.container.button("Continue").attributes).toBe(false);
    expect(find((n) => n.tagName === "button" && n.text() === "Skip this step")).toBeUndefined();

    // Re-emitting the same employee id does not duplicate connected agents
    await setInput(byId("byok-api-key"), "test-runner-credential-2");
    await submitForm(find((n) => n.tagName === "form"));

    // Switching tabs/cards inside modal preserves connected agent badge
    await click(byTestId("connect-tab-coding"));
    await click(byTestId("agent-card-vscode"));
    expect(byTestId("onboarding-connected-agents")?.text()).toContain("FPT AI / Neo Agent");

    // Advance to Step 4: summary shows connected agent; personal purpose hides GitHub card
    await click(host.container.button("Continue"));
    expect(host.container.text()).toContain("1 (FPT AI / Neo Agent)");
    expect(byTestId("onboarding-github-card")).toBeUndefined();
    assertNoJargon(host.container.text());

    // Finish routes to room (no paid plan) and clears stored progress
    await click(host.container.button("Enter room"));
    expect(byTestId("page-room")).toBeTruthy();
    expect(latestPath).toBe("/app/rooms/room_1");
    expect(sessionMap.get(PROGRESS_KEY)).toBeUndefined();
  });

  it("handles Step 4 GitHub card (unconfigured, configured, callback prefill, invalid ID) and free vs paid finish + sign out", async () => {
    seedSession("Code Org");
    let linkedPayload: unknown = null;
    let loggedOut = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith(`/orgs/${ORG_ID}/github/repos`) && init?.method === "POST") {
        linkedPayload = JSON.parse(String(init?.body ?? "{}"));
        return json({ ok: true });
      }
      if (url.endsWith("/auth/logout")) {
        loggedOut = true;
        return json({ ok: true });
      }
      return json({ items: [] });
    });

    // Resume saved Step 4 with coding purpose & unconfigured GitHub URL
    sessionMap.set(
      PROGRESS_KEY,
      JSON.stringify({
        orgId: ORG_ID,
        step: 4,
        purpose: "coding",
        roomId: "room_dev",
        roomName: "dev-core",
        connectedAgents: [],
      }),
    );
    await renderOnboarding("/app/onboarding?plan=free");
    expect(byTestId("onboarding-github-card")).toBeTruthy();
    expect(host.container.text()).toContain("not configured on this environment yet");
    const toggle = find((n) => n.tagName === "button" && n.text().includes("Or enter manually"))!;
    expect(toggle.attributes["aria-expanded"]).toBe("false");
    expect(byId("onb-github-installation-id")).toBeUndefined();

    // Expand manual toggle and validate Link button stays disabled until valid inputs
    await click(toggle);
    expect(toggle.attributes["aria-expanded"]).toBe("true");
    expect("disabled" in host.container.button("Link repository").attributes).toBe(true);
    await setInput(byId("onb-github-repo"), "invalid-repo");
    await setInput(byId("onb-github-installation-id"), "42");
    expect("disabled" in host.container.button("Link repository").attributes).toBe(true);

    // Free plan finishes to room (NOT checkout)
    await click(host.container.button("Enter room"));
    expect(latestPath).toBe("/app/rooms/room_dev");

    // Paid plan finishes to checkout preserving plan, seats, ref
    sessionMap.set(
      PROGRESS_KEY,
      JSON.stringify({ orgId: ORG_ID, step: 4, purpose: "personal", roomId: "room_dev" }),
    );
    await renderOnboarding("/app/onboarding?plan=pro_monthly&seats=2&ref=ref_99");
    await click(host.container.button("Continue to checkout"));
    expect(byTestId("page-checkout")).toBeTruthy();
    expect(latestPath).toBe("/app/checkout?plan=pro_monthly&seats=2&ref=ref_99");

    // Configured GitHub URL renders external install link
    envState.githubInstallUrl = "https://github.com/apps/kumiro-test/installations/new";
    sessionMap.set(
      PROGRESS_KEY,
      JSON.stringify({ orgId: ORG_ID, step: 4, purpose: "coding", roomId: "room_dev" }),
    );
    await renderOnboarding("/app/onboarding");
    const installLink = find((n) => n.tagName === "a" && n.text().includes("Install Kumiro"));
    expect(installLink?.attributes.href).toBe(envState.githubInstallUrl);
    expect(installLink?.attributes.target).toBe("_blank");
    expect(installLink?.attributes.rel).toBe("noopener noreferrer");

    // Callback ?installation_id= on personal purpose (no room) jumps to Step 4, prefills, links, finishes to /overview
    sessionMap.delete(PROGRESS_KEY);
    await renderOnboarding("/app/onboarding?installation_id=987654");
    expect(byTestId("onboarding-github-card")).toBeTruthy();
    expect(host.container.text()).toContain("987654");
    expect(byId("onb-github-installation-id")?.attributes.value).toBe("987654");
    await setInput(byId("onb-github-repo"), "acme/web");
    await click(host.container.button("Link repository"));
    expect(linkedPayload).toEqual({ installation_id: "987654", repo_full_name: "acme/web" });
    expect(host.container.text()).toContain("Repository linked: acme/web");
    await click(host.container.button("Open workspace"));
    expect(byTestId("page-overview")).toBeTruthy();
    expect(latestPath).toBe("/app/overview");

    // Invalid ?installation_id= is ignored (stays on Step 2)
    await renderOnboarding("/app/onboarding?installation_id=abc");
    expect(byId("onb-room-name")).toBeTruthy();
    expect(byTestId("onboarding-github-card")).toBeUndefined();

    // Sign out clears session + progress and navigates to /app/login
    await click(host.container.button("Sign out"));
    expect(loggedOut).toBe(true);
    expect(getStoredSession()).toBeNull();
    expect(sessionMap.get(PROGRESS_KEY)).toBeUndefined();
    expect(byTestId("page-login")).toBeTruthy();
    expect(latestPath).toBe("/app/login");
  });
});
