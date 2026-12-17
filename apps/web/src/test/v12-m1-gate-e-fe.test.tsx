import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = {
    oninput: null,
    cookie: "",
    hidden: false,
    createElement: () => ({ style: {} }),
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const envFlags = vi.hoisted(() => ({
  emailAuth: false,
  v7Ui: false,
}));

vi.mock(import("../shared/constants"), async (original) => {
  const mod = await original();
  return {
    ...mod,
    get EMAIL_AUTH_ENABLED() {
      return envFlags.emailAuth;
    },
    get V7_UI() {
      return envFlags.v7Ui;
    },
  };
});

import { subscribeUpgradeRequired, type UpgradePromptDetail } from "../api/errors";
import { ApiError, openBillingPortal, requestJson, startBillingCheckout } from "../api/kumiro";
import {
  clearAuthHandoff,
  clearSession,
  getStoredSession,
  onTotpRequired,
  onUnauthorized,
  readReferralCode,
  rememberOAuthProvider,
  saveAuthHandoff,
  saveSession,
} from "../api/session";
import { exportFountain } from "../api/v10";
import { getPublicRoomReplay } from "../api/v9";
import { downloadArtifactMedia, uploadArtifactMedia } from "../api/w3";
import { exportCreatorStoryboardSrt } from "../api/w4";
import { startBillingV2Trial } from "../api/w7";
import {
  AuthCallbackPage,
  AuthLinkPage,
  AuthPage,
  AuthTotpPage,
  buildPostAuthDestination,
} from "../console/AuthFlowPages";
import ConsoleRoutes from "../console/ConsoleRoutes";
import { McpDeviceApprovePage, McpOAuthConsentPage } from "../console/McpOAuthConsentPage";
import { OnboardingPage } from "../console/OnboardingPage";
import { useRoomSocket, type RoomSocketStatus } from "../console/useRoomSocket";
import { I18nProvider } from "../shared/i18n";
import { SUPPORT_EMAIL } from "../shared/constants";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";

const ORG_ID = "org_00000000000000000000000000000001";
const ROOM_ID = "room_000000000000000000000000000001";
const INVITE_REF = `kmr_inv_${"p".repeat(48)}`;
const PLACEHOLDER_BEARER = `hum_${"0".repeat(64)}`;

let host: ReturnType<typeof mountHost>;
let sessionStore: Map<string, string>;
let latestPath = "";

function LocationTracker() {
  const loc = useLocation();
  latestPath = `${loc.pathname}${loc.search}`;
  return null;
}

function makeStorage(map: Map<string, string>): Storage {
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (idx: number) => [...map.keys()][idx] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setupDom(hostname = "console.kumiro.example") {
  host = mountHost();
  sessionStore = new Map<string, string>();
  const localStore = new Map<string, string>();
  latestPath = "";

  const proto = Host.prototype as unknown as {
    focus?: () => void;
    querySelector?: (sel: string) => Host | null;
    querySelectorAll?: (sel: string) => Host[];
  };
  if (!proto.focus) proto.focus = () => undefined;
  if (!proto.querySelector) proto.querySelector = () => null;
  if (!proto.querySelectorAll) proto.querySelectorAll = () => [];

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
  Object.assign(document, {
    cookie: "",
    title: "",
    hidden: false,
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
  const sStorage = makeStorage(sessionStore);
  const lStorage = makeStorage(localStore);
  vi.stubGlobal("localStorage", lStorage);
  vi.stubGlobal("sessionStorage", sStorage);
  Object.assign(window, {
    document,
    sessionStorage: sStorage,
    localStorage: lStorage,
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    setInterval: (...args: Parameters<typeof setInterval>) => globalThis.setInterval(...args),
    clearInterval: (...args: Parameters<typeof clearInterval>) => globalThis.clearInterval(...args),
    matchMedia: () => media,
    location: {
      protocol: "https:",
      hostname,
      port: "",
      origin: `https://${hostname}`,
      pathname: "/app/overview",
      search: "",
      hash: "",
      href: `https://${hostname}/app/overview`,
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
}

function Providers({
  initialEntries,
  children,
}: {
  initialEntries: string[];
  children: ReactElement;
}) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <ToastProvider>
          <MemoryRouter key={initialEntries.join("|")} initialEntries={initialEntries}>
            <LocationTracker />
            {children}
          </MemoryRouter>
        </ToastProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

function remount(hostname = "console.kumiro.example") {
  act(() => {
    host?.root.unmount();
  });
  setupDom(hostname);
}

async function waitFor(assertion: () => void, attempts = 25) {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      assertion();
      return;
    } catch (err) {
      lastErr = err;
      await act(async () => {
        await new Promise((r) => globalThis.setTimeout(r, 10));
      });
    }
  }
  throw lastErr;
}

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function renderEl(el: ReactElement) {
  await act(async () => {
    host.root.render(el);
  });
  await flush(10);
}

async function clickNode(target: Host) {
  const ev = new Event("click", { bubbles: true });
  Object.defineProperty(ev, "target", { value: target });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
  await flush(10);
}

async function setInput(target: Host, value: string) {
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

async function toggleCheckbox(target: Host, nextChecked: boolean) {
  const tracked = target as Host & {
    checked: boolean;
    _valueTracker?: { setValue: (v: string) => void };
  };
  tracked.checked = nextChecked;
  tracked._valueTracker?.setValue(String(!nextChecked));
  const ev = new Event("click", { bubbles: true });
  Object.defineProperty(ev, "target", { value: target });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
  await flush(4);
}

async function submitForm(form: Host) {
  const ev = new Event("submit", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: form });
  await act(async () => {
    host.container.dispatchEvent(ev);
  });
  await flush(10);
}

function byTestId(id: string): Host {
  const found = host.container.all().find((n) => n.attributes["data-testid"] === id);
  if (!found) throw new Error(`Missing data-testid="${id}" in: ${host.container.text()}`);
  return found;
}

function maybeTestId(id: string): Host | undefined {
  return host.container.all().find((n) => n.attributes["data-testid"] === id);
}

function sampleSession(bearer = "") {
  return {
    orgId: ORG_ID,
    token: bearer,
    expiresAt: "2099-01-01T00:00:00Z",
    user: {
      id: "usr_00000000000000000000000000000001",
      email: "owner@test.example",
      display_name: "Owner",
      provider: "github" as const,
    },
    workspaces: [
      {
        id: ORG_ID,
        name: "Primary Space",
        slug: "primary-space",
        status: "active",
        role: "owner" as const,
      },
    ],
  };
}

beforeEach(() => {
  envFlags.emailAuth = false;
  envFlags.v7Ui = false;
  setupDom();
  clearSession();
  clearAuthHandoff();
});

afterEach(() => {
  vi.useRealTimers();
  act(() => {
    host?.root.unmount();
  });
  clearSession();
  clearAuthHandoff();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("M1 Gate E FE fixes", () => {
  it("H1: McpOAuthConsentPage and McpDeviceApprovePage use /api BFF and hydrate from cookie before redirecting", async () => {
    setupDom("console.kumiro.dev");
    clearSession();

    const urls: string[] = [];
    let resolveMe: ((r: Response) => void) | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/api/auth/me")) {
        return new Promise<Response>((r) => {
          resolveMe = r;
        });
      }
      if (url.includes("/api/oauth/mcp/client-info")) {
        return jsonRes({ client_name: "MCP Client" });
      }
      if (url.includes("/api/orgs/")) {
        return jsonRes({ items: [{ id: "emp_1", display_name: "Agent One" }], next_cursor: null });
      }
      if (url.includes("/api/oauth/mcp/device/info")) {
        return jsonRes({
          client_id: "cli_1",
          client_name: "CLI",
          scopes: ["room.read"],
          expires_at: "2099-01-01T00:00:00Z",
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await act(async () => {
      host.root.render(
        <Providers
          initialEntries={[
            "/app/oauth/mcp/consent?client_id=placeholder-c&redirect_uri=https://client.example/cb",
          ]}
        >
          <Routes>
            <Route path="/app/oauth/mcp/consent" element={<McpOAuthConsentPage />} />
            <Route path="/app/login" element={<div data-testid="login-page">Login</div>} />
          </Routes>
        </Providers>,
      );
    });
    expect(host.container.text()).toContain("Checking session");
    expect(maybeTestId("login-page")).toBeUndefined();

    resolveMe!(
      jsonRes({
        org_id: ORG_ID,
        expires_at: "2099-01-01T00:00:00Z",
        totp_required: false,
        user: {
          id: "usr_1",
          email: "owner@test.example",
          display_name: "Owner",
          provider: "google",
        },
        workspaces: [
          { id: ORG_ID, name: "Primary", slug: "primary", status: "active", role: "owner" },
        ],
      }),
    );
    await flush(12);

    expect(host.container.text()).toContain("Authorize MCP Client");
    expect(host.container.text()).toContain("MCP Client");
    expect(urls.every((u) => u.startsWith("https://console.kumiro.dev/api/"))).toBe(true);

    // Device page redirects only AFTER hydrateSessionFromCookie resolves null.
    remount("console.kumiro.dev");
    clearSession();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonRes({ error: { code: "SESSION_INVALID" } }, 401),
    );
    await renderEl(
      <Providers initialEntries={["/app/device?user_code=ABCD-1234"]}>
        <Routes>
          <Route path="/app/device" element={<McpDeviceApprovePage />} />
          <Route path="/app/login" element={<div data-testid="login-page">Login</div>} />
        </Routes>
      </Providers>,
    );
    expect(byTestId("login-page")).toBeTruthy();
    expect(latestPath).toContain("/app/login?next=%2Fapp%2Fdevice%3Fuser_code%3DABCD-1234");
  });

  it("H4: TOTP_INVALID skips notifyUnauthorized & onTotpRequired, auth:false defaults to same-origin, and billing redirects are allowlisted", async () => {
    saveSession(sampleSession(""));
    const unauth = vi.fn();
    const totp = vi.fn();
    const unsubU = onUnauthorized(unauth);
    const unsubT = onTotpRequired(totp);

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockResolvedValueOnce(
      jsonRes({ error: { code: "TOTP_INVALID", message: "Wrong code." } }, 401),
    );
    await expect(
      requestJson("/me/2fa/totp/verify", { method: "POST", body: { code: "000000" } }),
    ).rejects.toMatchObject({ status: 401, code: "TOTP_INVALID" });
    expect(unauth).not.toHaveBeenCalled();
    expect(totp).not.toHaveBeenCalled();
    expect(getStoredSession()?.orgId).toBe(ORG_ID);
    unsubU();
    unsubT();

    fetchSpy.mockResolvedValueOnce(jsonRes({ slug: "demo", title: "Demo", steps: [] }));
    await getPublicRoomReplay("demo");
    expect(fetchSpy.mock.calls.at(-1)?.[1]?.credentials).toBe("same-origin");

    fetchSpy.mockResolvedValueOnce(jsonRes({ ok: true }));
    await requestJson("/auth/me", { auth: false, credentials: "include" });
    expect(fetchSpy.mock.calls.at(-1)?.[1]?.credentials).toBe("include");

    // safeRedirect allowlist on startBillingCheckout & openBillingPortal
    fetchSpy.mockResolvedValueOnce(
      jsonRes({ checkout_url: "https://checkout.dodopayments.com/session/1" }),
    );
    expect(await startBillingCheckout(ORG_ID, "pro_yearly")).toBe(
      "https://checkout.dodopayments.com/session/1",
    );

    fetchSpy.mockResolvedValueOnce(jsonRes({ url: "https://console.kumiro.example/portal/1" }));
    expect(await openBillingPortal(ORG_ID)).toBe("https://console.kumiro.example/portal/1");

    const userinfoUrl = `https://u:p${"@"}checkout.dodopayments.com/session/1`;
    for (const bad of [
      "http://checkout.dodopayments.com/session/1",
      "https://evil.example/pay",
      "https://dodopayments.com.evil.example/pay",
      userinfoUrl,
      "not-a-url",
    ]) {
      fetchSpy.mockResolvedValueOnce(jsonRes({ checkout_url: bad }));
      await expect(startBillingCheckout(ORG_ID, "pro_yearly")).rejects.toMatchObject({
        status: 502,
        code: "BILLING_URL_INVALID",
      });
    }

    // w7 startBillingV2Trial validates checkout_url when non-empty
    fetchSpy.mockResolvedValueOnce(jsonRes({ status: "ok", checkout_url: "" }));
    expect(
      (
        await startBillingV2Trial(ORG_ID, {
          plan_code: "pro",
          billing_interval: "yearly",
          seat_quantity: 1,
        })
      ).checkout_url,
    ).toBeNull();

    fetchSpy.mockResolvedValueOnce(
      jsonRes({ status: "ok", checkout_url: "https://checkout.dodopayments.com/session/2" }),
    );
    expect(
      (
        await startBillingV2Trial(ORG_ID, {
          plan_code: "pro",
          billing_interval: "yearly",
          seat_quantity: 1,
        })
      ).checkout_url,
    ).toBe("https://checkout.dodopayments.com/session/2");

    fetchSpy.mockResolvedValueOnce(
      jsonRes({ status: "ok", checkout_url: "https://evil.example/steal" }),
    );
    await expect(
      startBillingV2Trial(ORG_ID, {
        plan_code: "pro",
        billing_interval: "yearly",
        seat_quantity: 1,
      }),
    ).rejects.toMatchObject({ status: 502, code: "BILLING_URL_INVALID" });
  });

  it("L7: removes malformed sessionStorage entry failing validMeta", async () => {
    vi.resetModules();
    sessionStore.set("kumiro.session.v1", JSON.stringify({ orgId: 123, broken: true }));
    const freshSession = await import("../api/session");
    expect(freshSession.getStoredSession()).toBeNull();
    expect(sessionStore.has("kumiro.session.v1")).toBe(false);

    vi.resetModules();
    sessionStore.set("kumiro.session.v1", "{not-json");
    const freshSession2 = await import("../api/session");
    expect(freshSession2.getStoredSession()).toBeNull();
    expect(sessionStore.has("kumiro.session.v1")).toBe(false);
  });

  it("H8 & L2: w3 upload sends CSRF & emits 402 modal event; w4/v10 omit empty Bearer and v10 exempts TOTP codes", async () => {
    saveSession(sampleSession(""));
    document.cookie = "__Host-kumiro_csrf=placeholder-csrf-w3";

    const upgrades: UpgradePromptDetail[] = [];
    const unsubUp = subscribeUpgradeRequired((d) => upgrades.push(d));
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    fetchSpy.mockResolvedValueOnce(
      jsonRes(
        {
          error: {
            code: "PLAN_LIMIT_REACHED",
            message: "Storage limit reached.",
            details: { resource: "storage_bytes", current: 100, limit: 100, current_plan: "free" },
          },
        },
        402,
      ),
    );
    await expect(
      uploadArtifactMedia(ORG_ID, ROOM_ID, "art_1", new Uint8Array([1, 2, 3]), "image/png"),
    ).rejects.toBeInstanceOf(ApiError);
    const uploadHeaders = fetchSpy.mock.calls[0]![1]?.headers as Record<string, string>;
    expect(uploadHeaders["x-csrf-token"]).toBe("placeholder-csrf-w3");
    expect(uploadHeaders.authorization).toBeUndefined();
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]?.resource).toBe("storage_bytes");
    unsubUp();

    // GET media download does not attach x-csrf-token
    fetchSpy.mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }));
    await downloadArtifactMedia(ORG_ID, ROOM_ID, "art_1");
    expect(
      (fetchSpy.mock.calls.at(-1)?.[1]?.headers as Record<string, string>)["x-csrf-token"],
    ).toBeUndefined();

    // w4 export omits Authorization when empty, sets when present
    fetchSpy.mockResolvedValueOnce(
      new Response("1\n00:00:00,000 --> 00:00:01,000\nhi", { status: 200 }),
    );
    await exportCreatorStoryboardSrt(ORG_ID, ROOM_ID);
    expect(
      (fetchSpy.mock.calls.at(-1)?.[1]?.headers as Record<string, string>).authorization,
    ).toBeUndefined();

    saveSession(sampleSession(PLACEHOLDER_BEARER));
    fetchSpy.mockResolvedValueOnce(new Response("1\n", { status: 200 }));
    await exportCreatorStoryboardSrt(ORG_ID, ROOM_ID);
    expect((fetchSpy.mock.calls.at(-1)?.[1]?.headers as Record<string, string>).authorization).toBe(
      `Bearer ${PLACEHOLDER_BEARER}`,
    );

    // v10 exportFountain omits Authorization when empty and exempts TOTP_REQUIRED / TOTP_INVALID
    saveSession(sampleSession(""));
    const unauth = vi.fn();
    const unsubU = onUnauthorized(unauth);
    for (const code of ["TOTP_REQUIRED", "TOTP_INVALID"]) {
      fetchSpy.mockResolvedValueOnce(jsonRes({ error: { code, message: "TOTP" } }, 401));
      await expect(exportFountain(ORG_ID, ROOM_ID)).rejects.toMatchObject({ status: 401, code });
      expect(
        (fetchSpy.mock.calls.at(-1)?.[1]?.headers as Record<string, string>).authorization,
      ).toBeUndefined();
    }
    expect(unauth).not.toHaveBeenCalled();

    fetchSpy.mockResolvedValueOnce(
      jsonRes({ error: { code: "SESSION_INVALID", message: "Expired" } }, 401),
    );
    await expect(exportFountain(ORG_ID, ROOM_ID)).rejects.toMatchObject({
      status: 401,
      code: "SESSION_INVALID",
    });
    expect(unauth).toHaveBeenCalledTimes(1);
    unsubU();
  });

  it("H6: useRoomSocket halts on revoked & 401/403 ticket failure, and retries with backoff on 5xx", async () => {
    vi.useFakeTimers();

    class FakeWebSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeWebSocket.OPEN;
      sent: string[] = [];
      closed = false;
      constructor(public url: string) {
        super();
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {
        if (this.closed) return;
        this.closed = true;
        this.readyState = FakeWebSocket.CLOSED;
        this.dispatchEvent(new Event("close"));
      }
    }
    const sockets: FakeWebSocket[] = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);

    let currentStatus: RoomSocketStatus = "connecting";
    function Harness({ onEvents = () => {} }: { onEvents?: () => void }) {
      const { status } = useRoomSocket({
        orgId: ORG_ID,
        roomId: ROOM_ID,
        enabled: true,
        lastSeq: 0,
        onEvents,
      });
      currentStatus = status;
      return <div data-testid="ws-status">{status}</div>;
    }

    // 1. Revoked frame closes socket, calls notifyUnauthorized, no reconnect/poll.
    saveSession(sampleSession(PLACEHOLDER_BEARER));
    const unauth = vi.fn();
    const unsubU = onUnauthorized(unauth);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await act(async () => {
      host.root.render(<Harness />);
      await Promise.resolve();
    });
    expect(sockets).toHaveLength(1);
    await act(async () => {
      sockets[0]!.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify({ type: "session.revoked" }) }),
      );
    });
    expect(sockets[0]!.closed).toBe(true);
    expect(unauth).toHaveBeenCalledTimes(1);
    expect(currentStatus).toBe("fallback");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(sockets).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    unsubU();

    // 2. 401/403 ticket failure stops without polling or reconnecting.
    for (const status of [401, 403] as const) {
      remount();
      vi.stubGlobal("WebSocket", FakeWebSocket);
      sockets.length = 0;
      fetchSpy.mockReset();
      saveSession(sampleSession(""));
      fetchSpy.mockResolvedValueOnce(
        jsonRes({ error: { code: status === 401 ? "TOTP_REQUIRED" : "FORBIDDEN" } }, status),
      );
      await act(async () => {
        host.root.render(<Harness />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(currentStatus).toBe("fallback");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(0);
    }

    // 3. Transient 503 retries with backoff, polls after 3 failures, then recovers on 4th attempt.
    remount();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    sockets.length = 0;
    fetchSpy.mockReset();
    saveSession(sampleSession(""));
    let ticketCalls = 0;
    let eventPolls = 0;
    fetchSpy.mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/socket-ticket")) {
        ticketCalls += 1;
        if (ticketCalls <= 3) return jsonRes({ error: { code: "UNAVAILABLE" } }, 503);
        return jsonRes({ ticket: `placeholder-ticket-${ticketCalls}`, expires_at: "2099-01-01" });
      }
      if (url.includes("/events?")) {
        eventPolls += 1;
        return jsonRes({ head_seq: 0, events: [] });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await act(async () => {
      host.root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(ticketCalls).toBe(1);
    expect(currentStatus).toBe("reconnecting");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(ticketCalls).toBe(2);
    expect(currentStatus).toBe("reconnecting");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(ticketCalls).toBe(3);
    expect(currentStatus).toBe("fallback");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(ticketCalls).toBe(4);
    expect(sockets).toHaveLength(1);
    await act(async () => {
      sockets[0]!.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify({ type: "session.ready" }) }),
      );
    });
    expect(currentStatus).toBe("live");
    const pollsBefore = eventPolls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(eventPolls).toBe(pollsBefore);
  });

  it("M2: buildPostAuthDestination & OnboardingPage preserve plan, seats, and ref across handoff clear", async () => {
    const dest = buildPostAuthDestination({
      plan: "team_yearly",
      seats: 6,
      ref: "partner_42",
      next: "/app/overview",
    });
    expect(dest).toBe("/app/checkout?plan=team_yearly&seats=6&ref=partner_42");
    expect(readReferralCode()).toBe("partner_42");

    // Link return path takes precedence over plan carry so AuthLinkPage completes.
    expect(
      buildPostAuthDestination({
        plan: "pro_yearly",
        next: "/app/auth/link?provider=google",
      }),
    ).toBe("/app/auth/link?provider=google");

    // OnboardingPage preserves plan/seats/ref from handoff even after createOAuthWorkspace clears it.
    clearSession();
    rememberOAuthProvider("google");
    saveAuthHandoff({
      plan: "team_yearly",
      seats: 7,
      ref: "ref_onb_7",
      source: "signup",
      termsAccepted: true,
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/oauth/google/workspace")) {
        return jsonRes({
          workspace_id: ORG_ID,
          session_id: "ses_1",
          token: "",
          expires_at: "2099-01-01T00:00:00Z",
          token_type: "Cookie",
        });
      }
      if (url.endsWith("/auth/me")) {
        return jsonRes({
          org_id: ORG_ID,
          expires_at: "2099-01-01T00:00:00Z",
          totp_required: false,
          user: {
            id: "usr_1",
            email: "owner@test.example",
            display_name: "Owner",
            provider: "google",
          },
          workspaces: [{ id: ORG_ID, name: "Acme", slug: "acme", status: "active", role: "owner" }],
        });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/rooms`)) {
        return jsonRes({ id: ROOM_ID, name: "backend-core", department_id: null });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/employees`)) {
        return jsonRes({ id: "emp_1", display_name: "Primary agent", status: "active" });
      }
      if (url.includes("/roles") || url.includes("/runtime-bindings") || url.endsWith("/members")) {
        return jsonRes({ ok: true });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/employees/emp_1`)) {
        return jsonRes({
          id: "emp_1",
          display_name: "Primary agent",
          status: "active",
          created_at: "2026-01-01",
          roles: [],
          permissions: ["room.read"],
        });
      }
      if (url.endsWith("/join-codes")) {
        return jsonRes({ join_id: "jc_1", code: "placeholder-code", expires_at: "2099-01-01" });
      }
      return jsonRes({ items: [] });
    });

    await renderEl(
      <Providers initialEntries={["/app/onboarding"]}>
        <Routes>
          <Route path="/app/onboarding" element={<OnboardingPage />} />
          <Route path="/app/checkout" element={<div data-testid="checkout-landed">Checkout</div>} />
        </Routes>
      </Providers>,
    );

    const wsInput = host.container.all().find((n) => n.attributes.id === "onb-workspace-name")!;
    await setInput(wsInput, "Acme");
    await clickNode(host.container.button("Continue"));
    await clickNode(host.container.button("Continue"));
    const skipBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("Skip"));
    await clickNode(skipBtn ?? host.container.button("Continue"));
    const finishBtn = host.container
      .all()
      .reverse()
      .find((n) => n.tagName === "button" && !n.attributes.disabled)!;
    await clickNode(finishBtn);

    expect(byTestId("checkout-landed")).toBeTruthy();
    expect(latestPath).toBe("/app/checkout?plan=team_yearly&seats=7&ref=ref_onb_7");
  });

  it("REG-2: OnboardingPage shows unchecked Terms checkbox for new OAuth users without prior consent (e.g. from /app/login) and submits terms_accepted", async () => {
    clearSession();
    rememberOAuthProvider("google");
    saveAuthHandoff({ source: "login" });
    let submittedBody: Record<string, unknown> | null = null;
    let created = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/oauth/google/workspace")) {
        submittedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        created = true;
        return jsonRes({
          workspace_id: ORG_ID,
          session_id: "ses_1",
          token: "",
          expires_at: "2099-01-01T00:00:00Z",
          token_type: "Cookie",
        });
      }
      if (url.endsWith("/auth/me")) {
        if (!created)
          return jsonRes({ error: { code: "UNAUTHORIZED", message: "No session" } }, 401);
        return jsonRes({
          org_id: ORG_ID,
          expires_at: "2099-01-01T00:00:00Z",
          totp_required: false,
          user: {
            id: "usr_1",
            email: "owner@test.example",
            display_name: "Owner",
            provider: "google",
          },
          workspaces: [
            { id: ORG_ID, name: "Login Org", slug: "login-org", status: "active", role: "owner" },
          ],
        });
      }
      return jsonRes({ items: [] });
    });

    await renderEl(
      <Providers initialEntries={["/app/onboarding"]}>
        <Routes>
          <Route path="/app/onboarding" element={<OnboardingPage />} />
        </Routes>
      </Providers>,
    );

    const wsInput = host.container.all().find((n) => n.attributes.id === "onb-workspace-name")!;
    await setInput(wsInput, "Login Org");
    const checkbox = byTestId("onboarding-terms-checkbox") as Host & { checked: boolean };
    expect(checkbox.checked).toBe(false);
    const continueBtn = host.container.button("Continue");
    expect("disabled" in continueBtn.attributes).toBe(true);

    await toggleCheckbox(checkbox, true);
    const enabledContinue = host.container.button("Continue");
    expect("disabled" in enabledContinue.attributes).toBe(false);
    await clickNode(enabledContinue);

    expect(submittedBody).toMatchObject({ name: "Login Org", terms_accepted: true });
  });

  it("M3: AuthCallbackPage does not auto-accept invite when user already has workspaces, and decline returns to workspace", async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push(`${method} ${url.pathname}`);
      if (url.pathname.endsWith("/oauth/google/workspaces")) {
        return jsonRes({
          link_required: false,
          workspaces: [{ id: ORG_ID, name: "Existing Org", status: "active" }],
          can_create: true,
        });
      }
      if (url.pathname.endsWith("/v1/invites/preview")) {
        return jsonRes({
          org_name: "Other Org",
          role: "admin",
          expires_at: "2099-05-01T00:00:00Z",
          status: "pending",
        });
      }
      if (method === "POST" && url.pathname.endsWith("/oauth/google/session")) {
        return jsonRes({
          workspace_id: ORG_ID,
          session_id: "ses_1",
          token: "",
          expires_at: "2099-01-01T00:00:00Z",
          token_type: "Cookie",
        });
      }
      if (url.pathname.endsWith("/auth/me")) {
        return jsonRes({
          org_id: ORG_ID,
          expires_at: "2099-01-01T00:00:00Z",
          totp_required: false,
          user: {
            id: "usr_1",
            email: "owner@test.example",
            display_name: "Owner",
            provider: "google",
          },
          workspaces: [
            { id: ORG_ID, name: "Existing Org", slug: "existing", status: "active", role: "owner" },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    });

    await renderEl(
      <Providers
        initialEntries={[
          `/app/auth/callback?oauth=ready&provider=google&next=${encodeURIComponent(`/app/invite/${INVITE_REF}`)}`,
        ]}
      >
        <Routes>
          <Route path="/app/auth/callback" element={<AuthCallbackPage />} />
          <Route path="/app" element={<div data-testid="app-home">Home</div>} />
          <Route
            path="/app/invite/:token"
            element={<div data-testid="invite-bounce">Bounce</div>}
          />
        </Routes>
      </Providers>,
    );

    expect(calls.some((c) => c.includes("accept-invite"))).toBe(false);
    const card = byTestId("oauth-invite-confirm");
    expect(card.text()).toContain("Accept invitation to join?");
    expect(card.text()).toContain("Other Org");
    expect(card.text()).toContain("admin");

    await clickNode(byTestId("oauth-invite-decline-button"));
    expect(calls.some((c) => c.includes("accept-invite"))).toBe(false);
    expect(byTestId("app-home")).toBeTruthy();
    expect(maybeTestId("invite-bounce")).toBeUndefined();
  });

  it("M3 & M6: Email OTP requires explicit checkbox to include invite_token and handles session:null without false toast/loop", async () => {
    envFlags.emailAuth = true;
    const verifyBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/v1/invites/preview")) {
        return jsonRes({
          org_name: "Beta Team",
          role: "member",
          expires_at: "2099-05-01T00:00:00Z",
          status: "pending",
        });
      }
      if (url.endsWith("/auth/email-otp/request")) {
        return jsonRes({ challenge_id: "chg_1", expires_at: "2099-01-01", delivery: "email" });
      }
      if (url.endsWith("/auth/email-otp/verify")) {
        verifyBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return jsonRes({
          user_id: "usr_1",
          email: "member@test.example",
          workspaces: [],
          session: null,
          totp_required: false,
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await renderEl(
      <Providers
        initialEntries={[`/app/login?next=${encodeURIComponent(`/app/invite/${INVITE_REF}`)}`]}
      >
        <Routes>
          <Route path="/app/login" element={<AuthPage mode="login" />} />
          <Route path="/app/onboarding" element={<div data-testid="onb-loop">Onb</div>} />
        </Routes>
      </Providers>,
    );

    expect(byTestId("auth-invite-banner").text()).toContain("Beta Team");
    expect(byTestId("auth-invite-banner").text()).toContain("member");

    const emailInput = host.container.all().find((n) => n.attributes.id === "auth-email")!;
    await setInput(emailInput, "member@test.example");
    await submitForm(host.container.all().find((n) => n.tagName === "form")!);

    const confirmBox = byTestId("auth-invite-confirm-checkbox") as Host & { checked: boolean };
    expect(confirmBox.checked).toBe(false);

    const digitInputs = host.container
      .all()
      .filter((n) => n.tagName === "input" && n.attributes.inputMode === "numeric");
    for (let i = 0; i < 6; i += 1) {
      await setInput(digitInputs[i]!, String(i + 1));
    }
    await submitForm(host.container.all().find((n) => n.tagName === "form")!);

    expect(verifyBodies[0]?.invite_token).toBeUndefined();
    expect(byTestId("email-otp-no-workspace")).toBeTruthy();
    expect(maybeTestId("onb-loop")).toBeUndefined();
    expect(host.container.text()).not.toContain("Signed in to Kumiro");
    expect(host.container.text()).toContain("no workspace is attached");

    // Now test with checkbox checked -> includes invite_token.
    remount();
    await renderEl(
      <Providers
        initialEntries={[`/app/login?next=${encodeURIComponent(`/app/invite/${INVITE_REF}`)}`]}
      >
        <AuthPage mode="login" />
      </Providers>,
    );
    await setInput(
      host.container.all().find((n) => n.attributes.id === "auth-email")!,
      "member@test.example",
    );
    await submitForm(host.container.all().find((n) => n.tagName === "form")!);
    await toggleCheckbox(byTestId("auth-invite-confirm-checkbox"), true);
    const digits2 = host.container
      .all()
      .filter((n) => n.tagName === "input" && n.attributes.inputMode === "numeric");
    for (let i = 0; i < 6; i += 1) {
      await setInput(digits2[i]!, String(i + 1));
    }
    await submitForm(host.container.all().find((n) => n.tagName === "form")!);
    expect(verifyBodies[1]?.invite_token).toBe(INVITE_REF);
  });

  it("M4: AuthCallbackPage renders zero-workspace disabled state and restarts OAuth on ?oauth=error", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonRes({ link_required: false, workspaces: [], can_create: false }),
    );
    await renderEl(
      <Providers initialEntries={["/app/auth/callback?oauth=ready&provider=google"]}>
        <AuthCallbackPage />
      </Providers>,
    );
    const box = byTestId("oauth-no-workspace");
    expect(box.text()).toContain("No workspace available");
    expect(box.text()).toContain("disabled");
    expect(byTestId("oauth-contact-support").attributes.href).toBe(`mailto:${SUPPORT_EMAIL}`);
    expect(box.text()).toContain("Sign out");
    expect(box.text()).toContain("Back to sign in");

    // ?oauth=error Try again restarts OAuth preserving carry params.
    remount();
    saveAuthHandoff({ plan: "team_yearly", seats: 4, ref: "ally_1", next: "/app/overview" });
    await renderEl(
      <Providers initialEntries={["/app/auth/callback?oauth=error&provider=google&code=expired"]}>
        <AuthCallbackPage />
      </Providers>,
    );
    await clickNode(host.container.button("Try again"));
    const assignMock = window.location.assign as ReturnType<typeof vi.fn>;
    expect(assignMock).toHaveBeenCalledTimes(1);
    const startUrl = new URL(String(assignMock.mock.calls[0]![0]));
    expect(startUrl.pathname).toBe("/oauth/google/start");
    const back = new URL(startUrl.searchParams.get("return_to")!);
    expect(back.searchParams.get("plan")).toBe("team_yearly");
    expect(back.searchParams.get("seats")).toBe("4");
    expect(back.searchParams.get("ref")).toBe("ally_1");
    expect(back.searchParams.get("next")).toBe("/app/overview");
  });

  it("M5: AuthLinkPage preserves next=location.pathname+search when signed out and includes linking note", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonRes({ error: { code: "SESSION_INVALID" } }, 401),
    );
    await renderEl(
      <Providers initialEntries={["/app/auth/link?provider=github&next=%2Fapp%2Foverview"]}>
        <Routes>
          <Route path="/app/auth/link" element={<AuthLinkPage />} />
        </Routes>
      </Providers>,
    );
    const link = byTestId("auth-link-signin");
    const parsed = new URL(link.attributes.href ?? "", "https://console.kumiro.example");
    expect(parsed.pathname).toBe("/app/login");
    expect(parsed.searchParams.get("next")).toBe(
      "/app/auth/link?provider=github&next=%2Fapp%2Foverview",
    );
    expect(host.container.text().toLowerCase()).toContain("email verification code");
  });

  it("M7 & L6: closed signup renders AuthPage even with V7_UI, InviteAcceptPage hides signup & retries on network error, LanguageSwitcher present without duplicates, clean copy", async () => {
    vi.stubEnv("VITE_ENABLE_SIGNUP", "false");
    envFlags.v7Ui = true;
    vi.resetModules();
    const { default: FreshConsoleRoutes } = await import("../console/ConsoleRoutes");
    const { I18nProvider: FreshI18n } = await import("../shared/i18n");
    const { ThemeProvider: FreshTheme } = await import("../shared/theme");
    const { ToastProvider: FreshToast } = await import("../shared/ui");
    await renderEl(
      <FreshTheme>
        <FreshI18n>
          <FreshToast>
            <MemoryRouter initialEntries={["/app/signup"]}>
              <Routes>
                <Route path="/app/*" element={<FreshConsoleRoutes />} />
              </Routes>
            </MemoryRouter>
          </FreshToast>
        </FreshI18n>
      </FreshTheme>,
    );
    await waitFor(() => {
      expect(byTestId("signup-closed-notice")).toBeTruthy();
    });

    // InviteAcceptPage hides Create account link when signup disabled, and handles network error cleanly.
    remount();
    let attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/v1/invites/preview")) {
        attempts += 1;
        if (attempts === 1) throw new TypeError("Failed to fetch");
        return jsonRes({
          org_name: "Retry Labs",
          role: "member",
          expires_at: "2099-05-01T00:00:00Z",
          status: "pending",
        });
      }
      if (url.includes("/auth/me")) {
        return jsonRes({ error: { code: "SESSION_INVALID" } }, 401);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await renderEl(
      <Providers initialEntries={[`/app/invite/${INVITE_REF}`]}>
        <Routes>
          <Route path="/app/*" element={<ConsoleRoutes />} />
        </Routes>
      </Providers>,
    );
    await waitFor(() => {
      expect(host.container.text()).toContain(
        "Could not load invitation. Check your connection and try again.",
      );
    });
    expect(host.container.text()).not.toContain("TypeError");
    expect(host.container.text()).not.toContain("Failed to fetch");

    // StandaloneThemeShell renders LanguageSwitcher on invite page
    const langSelectsInvite = host.container
      .all()
      .filter((n) => n.tagName === "select" || /language/i.test(n.attributes["aria-label"] ?? ""));
    expect(langSelectsInvite.length).toBeGreaterThanOrEqual(1);

    await clickNode(byTestId("invite-retry-button"));
    expect(host.container.text()).toContain("Join Retry Labs");
    expect(maybeTestId("invite-signup-link")).toBeUndefined();

    // AuthTotpPage & AuthLinkPage include LanguageSwitcher; AuthPage has single copy-cleaned switcher.
    vi.unstubAllEnvs();
    envFlags.v7Ui = false;
    for (const el of [<AuthTotpPage key="t" />, <AuthLinkPage key="l" />]) {
      remount();
      vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonRes({}, 401));
      await renderEl(<Providers initialEntries={["/app/auth/totp"]}>{el}</Providers>);
      const switchers = host.container
        .all()
        .filter((n) => /language/i.test(n.attributes["aria-label"] ?? ""));
      expect(switchers.length).toBe(1);
    }

    remount();
    await renderEl(
      <Providers initialEntries={["/app/login"]}>
        <AuthPage mode="login" />
      </Providers>,
    );
    const loginText = host.container.text();
    expect(loginText).toContain("Secure sign-in");
    expect(loginText).toContain("Encrypted sessions");
    expect(loginText).toContain("Human approvals");
    expect(loginText).not.toContain("Zero-Trust Sign-In");
    expect(loginText).not.toContain("Zero-Trust PKCE");
    expect(loginText).not.toContain("Deterministic Leases");
    expect(
      host.container.all().filter((n) => /language/i.test(n.attributes["aria-label"] ?? "")).length,
    ).toBe(1);

    remount();
    await renderEl(
      <Providers initialEntries={["/app/signup"]}>
        <AuthPage mode="signup" />
      </Providers>,
    );
    expect(host.container.text()).toContain("Create workspace");
    expect(host.container.text()).not.toContain("Workspace Provisioning");
  });
});
