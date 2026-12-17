import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, cookie: "", createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

import {
  createOAuthWorkspace,
  hydrateSessionFromCookie,
  oauthStartUrl,
  readCsrfCookie,
  requestJson,
  safeNext,
  safePlan,
  safeRef,
  safeSeats,
} from "../api/kumiro";
import { apiHref, isBffConsoleBrowser, resolveConsoleApiUrl } from "../api/origin";
import {
  clearAuthHandoff,
  clearSession,
  getStoredSession,
  LEGAL_PRIVACY_VERSION,
  LEGAL_TERMS_VERSION,
  onUnauthorized,
  readAuthHandoff,
  saveSession,
} from "../api/session";
import { hasSignedInHintCookie } from "../api/session-probe";
import { AuthCallbackPage, AuthLinkPage, AuthPage, AuthTotpPage } from "../console/AuthFlowPages";
import ConsoleRoutes from "../console/ConsoleRoutes";
import { LandingLayout } from "../landing/LandingLayout";
import { I18nProvider } from "../shared/i18n";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";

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

function setupDom(hostname = "console.kumiro.example") {
  host = mountHost();
  sessionStore = new Map<string, string>();
  const localStore = new Map<string, string>();
  latestPath = "";

  const proto = Host.prototype as unknown as {
    focus?: () => void;
    checked?: boolean;
    type?: string;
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

  Object.defineProperty(Host.prototype, "nodeValue", {
    configurable: true,
    get(this: Host) {
      return this.textContent;
    },
    set(this: Host, val: string | null) {
      this.textContent = val ?? "";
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
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    matchMedia: () => media,
    location: {
      protocol: "https:",
      hostname,
      origin: `https://${hostname}`,
      pathname: "/app/overview",
      search: "",
      hash: "",
      href: `https://${hostname}/app/overview`,
      assign: vi.fn(),
      replace: vi.fn(),
    },
    navigator: { language: "en-US", languages: ["en-US"] },
  });
  vi.stubGlobal("navigator", { language: "en-US", languages: ["en-US"] });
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

async function renderEl(el: ReactElement) {
  await act(async () => {
    host.root.render(el);
  });
}

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  setupDom();
  clearSession();
  clearAuthHandoff();
});

afterEach(() => {
  act(() => {
    host?.root.unmount();
  });
  clearSession();
  clearAuthHandoff();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function sampleSession(token = "") {
  return {
    orgId: "org_00000000000000000000000000000001",
    token,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    user: {
      id: "usr_00000000000000000000000000000001",
      email: "user@example.invalid",
      display_name: "Fixture Owner",
      provider: "github" as const,
    },
    workspaces: [
      {
        id: "org_00000000000000000000000000000001",
        name: "Fixture Space",
        slug: "fixture-space",
        status: "active",
        role: "owner" as const,
      },
    ],
  };
}

describe("M1 T019/T020 — Web Auth, Zero sessionStorage Bearer & UI Flows", () => {
  it("saveSession writes zero token bytes to sessionStorage", () => {
    const placeholderToken = `hum_${"0".repeat(64)}`;
    saveSession(sampleSession(placeholderToken));

    const raw = sessionStore.get("kumiro.session.v1") ?? "";
    expect(raw.length).toBeGreaterThan(0);
    expect(raw).not.toContain(placeholderToken);
    expect(raw).not.toContain('"token"');

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.token).toBeUndefined();
    expect(parsed.orgId).toBe("org_00000000000000000000000000000001");
    // In-memory token remains available for unit-test callers.
    expect(getStoredSession()?.token).toBe(placeholderToken);
  });

  it("origin.ts routes console.kumiro.dev and console-staging.kumiro.dev to /api and resolves relative base", () => {
    expect(isBffConsoleBrowser()).toBe(false);
    expect(apiHref("/auth/me", "/api")).toBe("https://console.kumiro.example/api/auth/me");

    Object.assign(window.location, {
      hostname: "console.kumiro.dev",
      origin: "https://console.kumiro.dev",
    });
    expect(isBffConsoleBrowser()).toBe(true);
    expect(resolveConsoleApiUrl()).toBe("/api");
    expect(apiHref("/auth/me")).toBe("https://console.kumiro.dev/api/auth/me");

    Object.assign(window.location, {
      hostname: "console-staging.kumiro.dev",
      origin: "https://console-staging.kumiro.dev",
    });
    expect(resolveConsoleApiUrl()).toBe("/api");
    expect(apiHref("/billing/plans")).toBe("https://console-staging.kumiro.dev/api/billing/plans");

    vi.stubEnv("VITE_USE_BFF_PROXY", "0");
    expect(isBffConsoleBrowser()).toBe(false);
    expect(resolveConsoleApiUrl()).toBe("https://api.kumiro.dev");
  });

  it("attaches credentials: include and X-CSRF-Token from __Host-kumiro_csrf, and hydrates via /auth/me", async () => {
    saveSession(sampleSession(""));
    document.cookie = "__Host-kumiro_csrf=placeholder-csrf-token";
    expect(readCsrfCookie()).toBe("placeholder-csrf-token");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await requestJson("/orgs/org_1/rooms", { method: "POST", body: { name: "design" } });
    const [, init] = fetchSpy.mock.calls[0]!;
    expect(init?.credentials).toBe("include");
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    expect(hdrs["x-csrf-token"]).toBe("placeholder-csrf-token");
    expect(hdrs.authorization).toBeUndefined();

    // Hydrate from cookie in a fresh tab (empty memory/storage).
    clearSession();
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          org_id: "org_00000000000000000000000000000009",
          expires_at: new Date(Date.now() + 7200_000).toISOString(),
          totp_required: false,
          user: {
            id: "usr_00000000000000000000000000000009",
            email: "tab@example.invalid",
            display_name: "New Tab",
            provider: "google",
          },
          workspaces: [
            {
              id: "org_00000000000000000000000000000009",
              name: "Restored Space",
              slug: "restored-space",
              status: "active",
              role: "owner",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const hydrated = await hydrateSessionFromCookie();
    expect(hydrated?.orgId).toBe("org_00000000000000000000000000000009");
    expect(hydrated?.token).toBe("");
    expect(getStoredSession()?.orgId).toBe("org_00000000000000000000000000000009");
  });

  it("401 TOTP_REQUIRED does NOT clear session and routes to /app/auth/totp", async () => {
    saveSession(sampleSession(""));
    const unauthSpy = vi.fn();
    const unsub = onUnauthorized(unauthSpy);

    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ error: { code: "TOTP_REQUIRED", message: "2FA required." } }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
    );

    await renderEl(
      <Providers initialEntries={["/app/overview"]}>
        <Routes>
          <Route path="/app/*" element={<ConsoleRoutes />} />
        </Routes>
      </Providers>,
    );
    await flush();

    await expect(requestJson("/orgs/org_1/rooms")).rejects.toMatchObject({
      status: 401,
      code: "TOTP_REQUIRED",
    });
    await flush();

    expect(unauthSpy).not.toHaveBeenCalled();
    expect(getStoredSession()?.orgId).toBe("org_00000000000000000000000000000001");
    expect(getStoredSession()?.totpRequired).toBe(true);
    expect(latestPath.startsWith("/app/auth/totp")).toBe(true);
    unsub();
  });

  it("Terms checkbox starts unchecked and disables signup buttons until ticked; forwards legal consent + ref on workspace creation", async () => {
    await renderEl(
      <Providers
        initialEntries={[
          "/app/signup?plan=team_yearly&seats=5&ref=ref_code_1&next=%2Fapp%2Fbilling",
        ]}
      >
        <AuthPage mode="signup" />
      </Providers>,
    );
    await flush();

    const checkbox = host.container
      .all()
      .find((n) => n.tagName === "input" && n.attributes.type === "checkbox") as
      (Host & { checked: boolean }) | undefined;
    expect(checkbox).toBeTruthy();
    expect(checkbox?.checked).toBe(false);

    const googleBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("Google"));
    const githubBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("GitHub"));
    expect("disabled" in (googleBtn?.attributes ?? {})).toBe(true);
    expect("disabled" in (githubBtn?.attributes ?? {})).toBe(true);

    // Set checked first, then rewind _valueTracker so React's wrapped setter sees a false -> true transition.
    const tracked = checkbox as Host & {
      checked: boolean;
      _valueTracker?: { setValue: (v: string) => void };
    };
    tracked.checked = true;
    tracked._valueTracker?.setValue("false");
    const toggleEv = new Event("click", { bubbles: true });
    Object.defineProperty(toggleEv, "target", { value: checkbox });
    await act(async () => {
      host.container.dispatchEvent(toggleEv);
    });
    await flush();

    expect("disabled" in (googleBtn?.attributes ?? {})).toBe(false);
    const clickEv = new Event("click", { bubbles: true });
    Object.defineProperty(clickEv, "target", { value: googleBtn });
    await act(async () => {
      host.container.dispatchEvent(clickEv);
    });

    const assignMock = window.location.assign as ReturnType<typeof vi.fn>;
    expect(assignMock).toHaveBeenCalledTimes(1);
    const startHref = String(assignMock.mock.calls[0]![0]);
    const back = new URL(new URL(startHref).searchParams.get("return_to")!);
    expect(back.searchParams.get("plan")).toBe("team_yearly");
    expect(back.searchParams.get("seats")).toBe("5");
    expect(back.searchParams.get("ref")).toBe("ref_code_1");
    expect(back.searchParams.get("next")).toBe("/app/billing");

    const handoff = readAuthHandoff();
    expect(handoff).toMatchObject({
      plan: "team_yearly",
      seats: 5,
      ref: "ref_code_1",
      next: "/app/billing",
      source: "signup",
      termsAccepted: true,
      termsVersion: LEGAL_TERMS_VERSION,
      privacyVersion: LEGAL_PRIVACY_VERSION,
    });

    // createOAuthWorkspace reads the handoff automatically (including when called by OnboardingPage).
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            workspace_id: "org_00000000000000000000000000000002",
            session_id: "ses_1",
            token: "",
            auth_mode: "cookie",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            token_type: "Cookie",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            org_id: "org_00000000000000000000000000000002",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            totp_required: false,
            user: {
              id: "usr_2",
              email: "a@example.invalid",
              display_name: "A",
              provider: "google",
            },
            workspaces: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    await createOAuthWorkspace("google", "My Team");
    const sentBody = JSON.parse(String(fetchSpy.mock.calls[0]![1]?.body)) as Record<
      string,
      unknown
    >;
    expect(sentBody).toMatchObject({
      name: "My Team",
      source: "signup",
      terms_accepted: true,
      terms_version: LEGAL_TERMS_VERSION,
      privacy_version: LEGAL_PRIVACY_VERSION,
      ref_code: "ref_code_1",
    });
  });

  it("VITE_ENABLE_SIGNUP=false blocks /app/signup with closed notice and sign-in link", async () => {
    vi.stubEnv("VITE_ENABLE_SIGNUP", "false");
    await renderEl(
      <Providers initialEntries={["/app/signup"]}>
        <AuthPage mode="signup" />
      </Providers>,
    );
    await flush();

    const notice = host.container
      .all()
      .find((n) => n.attributes["data-testid"] === "signup-closed-notice");
    expect(notice).toBeTruthy();
    expect(host.container.text()).toContain("Sign-ups are currently closed");
    const loginLink = host.container
      .all()
      .find((n) => n.tagName === "a" && n.attributes.href?.includes("/app/login"));
    expect(loginLink).toBeTruthy();
  });

  it("preserves plan/seats/ref/next, rejects next=//evil.com, and resets callback consumed guard on network error", async () => {
    expect(safePlan("pro_monthly")).toBe("pro_monthly");
    expect(safeSeats("4")).toBe(4);
    expect(safeSeats("0")).toBeNull();
    expect(safeSeats("999")).toBeNull();
    expect(safeRef("partner_01")).toBe("partner_01");
    expect(safeRef("../bad")).toBeNull();
    expect(safeNext("//evil.com")).toBeNull();
    expect(safeNext("https://evil.com/app/overview")).toBeNull();
    expect(safeNext("/app/overview")).toBe("/app/overview");

    const url = new URL(
      oauthStartUrl("github", "https://console.kumiro.dev", {
        plan: "pro_yearly",
        seats: 3,
        ref: "ally_99",
        next: "//evil.com",
      }),
    );
    const back = new URL(url.searchParams.get("return_to")!);
    expect(back.searchParams.get("plan")).toBe("pro_yearly");
    expect(back.searchParams.get("seats")).toBe("3");
    expect(back.searchParams.get("ref")).toBe("ally_99");
    expect(back.searchParams.has("next")).toBe(false);

    // OAuth callback network error resets consumed.current so clicking Try again retries cleanly.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            link_required: false,
            workspaces: [{ id: "org_retry_1", name: "Retry Space", status: "active" }],
            can_create: false,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            workspace_id: "org_retry_1",
            session_id: "ses_retry_1",
            token: "",
            auth_mode: "cookie",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            token_type: "Cookie",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            org_id: "org_retry_1",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            totp_required: false,
            user: {
              id: "usr_r",
              email: "r@example.invalid",
              display_name: "R",
              provider: "github",
            },
            workspaces: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

    await renderEl(
      <Providers
        initialEntries={[
          "/app/auth/callback?oauth=ready&provider=github&next=%2Fapp%2Foverview&ref=ally_99",
        ]}
      >
        <AuthCallbackPage />
      </Providers>,
    );
    await flush(12);

    const retryBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("Try again"));
    expect(retryBtn).toBeTruthy();

    const clickEv = new Event("click", { bubbles: true });
    Object.defineProperty(clickEv, "target", { value: retryBtn });
    await act(async () => {
      host.container.dispatchEvent(clickEv);
    });
    await flush(12);

    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(latestPath).toBe("/app/overview");
  });

  it("renders AuthTotpPage (with recovery toggle), AuthLinkPage, and LandingLayout kumiro_signed_in hint", async () => {
    saveSession({ ...sampleSession(""), totpRequired: true });
    await renderEl(
      <Providers initialEntries={["/app/auth/totp?next=%2Fapp%2Frooms"]}>
        <AuthTotpPage />
      </Providers>,
    );
    await flush();
    expect(host.container.text()).toContain("Verify your identity");
    const toggleBtn = host.container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("Use a recovery code"));
    expect(toggleBtn).toBeTruthy();
    const clickToggle = new Event("click", { bubbles: true });
    Object.defineProperty(clickToggle, "target", { value: toggleBtn });
    await act(async () => {
      host.container.dispatchEvent(clickToggle);
    });
    expect(host.container.text()).toContain("Use authenticator app");

    await renderEl(
      <Providers initialEntries={["/app/auth/link?provider=google"]}>
        <AuthLinkPage />
      </Providers>,
    );
    await flush();
    expect(host.container.text()).toContain("Link Google to your existing account");

    // LandingLayout honors kumiro_signed_in=1 hint cookie and shows Open Console.
    clearSession();
    document.cookie = "kumiro_signed_in=1";
    expect(hasSignedInHintCookie()).toBe(true);
    await renderEl(
      <Providers initialEntries={["/"]}>
        <LandingLayout>
          <div>Hero</div>
        </LandingLayout>
      </Providers>,
    );
    await flush();
    expect(host.container.text().toLowerCase()).toContain("open console");
  });
});
