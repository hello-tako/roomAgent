import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, readReferralCode, rememberReferralCode, saveSession } from "../api/session";
import { CheckoutPage } from "../console/CheckoutPage";
import { ConsoleLayout } from "../console/ConsoleLayout";
import W7CommercialPage from "../console/W7CommercialPage";
import {
  BILLING_POLL_INTERVAL_MS,
  UnifiedBillingPage,
} from "../console/billing/UnifiedBillingPage";
import { I18nProvider } from "../shared/i18n";
import { MotionProvider } from "../shared/motion";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const document = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});

const ORG_ID = "org_placeholder_m1_t017";
const USER_ID = "usr_placeholder_m1_t017";

let host: ReturnType<typeof mountHost>;
let assignSpy: ReturnType<typeof vi.fn>;

function makeJsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(data),
    json: async () => data,
  } as unknown as Response;
}

function patchEnvironment() {
  host = mountHost();
  assignSpy = vi.fn();
  const proto = Host.prototype as unknown as {
    focus?: () => void;
    querySelector?: (sel: string) => Host | null;
    querySelectorAll?: (sel: string) => Host[];
    scrollIntoView?: () => void;
  };
  if (!proto.focus) proto.focus = () => undefined;
  if (!proto.scrollIntoView) proto.scrollIntoView = () => undefined;
  if (!proto.querySelector) {
    proto.querySelector = function (this: Host, selector: string) {
      const tag = selector.toLowerCase();
      return this.all().find((n) => n.tagName.toLowerCase() === tag) ?? null;
    };
  }
  if (!proto.querySelectorAll) {
    proto.querySelectorAll = function (this: Host, selector: string) {
      const parts = selector
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      return this.all().filter((n) => parts.some((p) => n.tagName.toLowerCase() === p));
    };
  }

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
    cookie: "",
  });

  const sessionStore = new Map<string, string>();
  const media = Object.assign(new EventTarget(), { matches: true });
  Object.assign(window, {
    location: {
      protocol: "https:",
      hostname: "console.kumiro.example",
      port: "",
      origin: "https://console.kumiro.example",
      assign: assignSpy,
    },
    matchMedia: () => media,
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    setInterval: (...args: Parameters<typeof setInterval>) => globalThis.setInterval(...args),
    clearInterval: (...args: Parameters<typeof clearInterval>) => globalThis.clearInterval(...args),
    localStorage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    sessionStorage: {
      getItem: (k: string) => sessionStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        sessionStore.set(k, String(v));
      },
      removeItem: (k: string) => {
        sessionStore.delete(k);
      },
    },
  });

  vi.stubGlobal("navigator", {
    languages: ["en-US"],
    language: "en-US",
    userAgent: "vitest-agent",
    clipboard: { writeText: vi.fn(async () => undefined) },
  });
}

function seedSession() {
  saveSession({
    orgId: ORG_ID,
    token: "placeholder-m1-t017-token",
    expiresAt: "2099-01-01T00:00:00Z",
    user: {
      id: USER_ID,
      display_name: "Placeholder Owner",
      email: "placeholder-owner@kumiro.example",
      provider: "github",
    },
    workspaces: [
      {
        id: ORG_ID,
        name: "Placeholder Billing Workspace",
        slug: "placeholder-billing-workspace",
        status: "active",
        role: "owner",
      },
    ],
  });
}

function findByTestId(root: Host, testId: string): Host {
  const el = root.all().find((n) => n.attributes["data-testid"] === testId);
  if (!el) throw new Error(`Missing data-testid="${testId}"`);
  return el;
}

function maybeByTestId(root: Host, testId: string): Host | undefined {
  return root.all().find((n) => n.attributes["data-testid"] === testId);
}

async function clickNode(root: Host, target: Host) {
  const ev = new Event("click", { bubbles: true });
  Object.defineProperty(ev, "target", { value: target });
  await act(async () => {
    root.dispatchEvent(ev);
  });
}

async function typeInto(root: Host, input: Host, value: string) {
  input.setAttribute("value", value);
  const ev = new Event("input", { bubbles: true });
  Object.defineProperty(ev, "target", { value: input });
  await act(async () => {
    root.dispatchEvent(ev);
  });
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function renderEl(element: ReactElement) {
  await act(async () => {
    host.root.render(element);
  });
  await flushMicrotasks();
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location-probe">{loc.pathname}</div>;
}

function FullLocationProbe() {
  const loc = useLocation();
  return (
    <div data-testid="full-location-probe">
      {loc.pathname}
      {loc.search}
    </div>
  );
}

function renderInConsole(initialPath: string, child: ReactElement) {
  return renderEl(
    <MotionProvider>
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={[initialPath]}>
              <Routes>
                <Route path="/app/*" element={<ConsoleLayout />}>
                  <Route path="billing" element={child} />
                  <Route path="commercial" element={child} />
                  <Route path="*" element={<LocationProbe />} />
                </Route>
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>
    </MotionProvider>,
  );
}

beforeEach(() => {
  (globalThis as { __KUMIRO_ULTRA_FLAGS__?: Record<string, boolean> }).__KUMIRO_ULTRA_FLAGS__ = {
    W7_BILLING_V2_ENABLED: true,
    W7_TEAM_RBAC_V2_ENABLED: true,
    W7_ENTERPRISE_ENABLED: true,
    W7_REFERRALS_ENABLED: true,
  };
  patchEnvironment();
  seedSession();
});

afterEach(async () => {
  vi.useRealTimers();
  delete (globalThis as { __KUMIRO_ULTRA_FLAGS__?: Record<string, boolean> })
    .__KUMIRO_ULTRA_FLAGS__;
  clearSession();
  await act(async () => {
    host.root.unmount();
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CheckoutPage (T017)", () => {
  function stubCheckoutFetch(
    billingPayload: Record<string, unknown>,
    onCheckout?: (body: Record<string, unknown>) => Response | Promise<Response>,
  ) {
    const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith(`/orgs/${ORG_ID}/billing`) && method === "GET") {
        return makeJsonResponse(billingPayload);
      }
      if (url.endsWith(`/orgs/${ORG_ID}/billing/checkout`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return onCheckout
          ? await onCheckout(body)
          : makeJsonResponse({
              status: "created",
              checkout_url: "https://checkout.dodopayments.com/session/chk_placeholder_01",
            });
      }
      return makeJsonResponse({ ok: true });
    });
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  it("computes Team 3 seats total ($60/mo and $600/yr) and hides trial copy when trial_eligible is false", async () => {
    stubCheckoutFetch({
      billing_enabled: true,
      can_manage: true,
      status: "free",
      trial_eligible: false,
      plan: { code: "free", tier: "free", status: "free", interval: "none", seats: 1 },
    });

    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={["/app/checkout?plan=team_monthly&seats=3"]}>
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
                <Route path="*" element={<LocationProbe />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(findByTestId(host.container, "checkout-price-breakdown").text()).toContain(
      "$20 × 3 seats = $60/mo",
    );
    expect(findByTestId(host.container, "checkout-due-today").text()).toContain("$60");

    const text = host.container.text();
    expect(text.toLowerCase()).not.toContain("14-day free trial");
    expect(text).not.toContain("$0.00 due today");
    expect(text).not.toContain("$0.00");

    // Toggle to yearly: $200 × 3 seats = $600/yr
    await clickNode(host.container, findByTestId(host.container, "checkout-interval-yearly"));
    expect(findByTestId(host.container, "checkout-price-breakdown").text()).toContain(
      "$200 × 3 seats = $600/yr",
    );
    expect(findByTestId(host.container, "checkout-due-today").text()).toContain("$600");
  });

  it("redirects to valid Dodo checkout_url on submit when trial_eligible is true", async () => {
    let submittedBody: Record<string, unknown> | null = null;
    stubCheckoutFetch(
      {
        billing_enabled: true,
        can_manage: true,
        status: "free",
        trial_eligible: true,
        plan: { code: "free", tier: "free", status: "free", interval: "none", seats: 1 },
      },
      (body) => {
        submittedBody = body;
        return makeJsonResponse({
          status: "created",
          checkout_url: "https://test.checkout.dodopayments.com/session/chk_ok_01",
        });
      },
    );

    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={["/app/checkout?plan=team_monthly&seats=3"]}>
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
                <Route path="*" element={<LocationProbe />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(host.container.text().toLowerCase()).toContain("14-day free trial");
    expect(host.container.text()).toContain("$0.00 due today");

    await clickNode(host.container, findByTestId(host.container, "checkout-submit-btn"));
    await flushMicrotasks();

    expect(submittedBody).toMatchObject({
      plan_tier: "team",
      interval: "monthly",
      seats: 3,
    });
    expect(assignSpy).toHaveBeenCalledWith(
      "https://test.checkout.dodopayments.com/session/chk_ok_01",
    );
  });

  it.each([
    "https://evil.example/checkout",
    "https://evil-dodopayments.com/checkout",
    "http://checkout.dodopayments.com/insecure",
    "javascript:alert(1)",
  ])("rejects untrusted checkout_url (%s) without calling location.assign", async (badUrl) => {
    stubCheckoutFetch(
      {
        billing_enabled: true,
        can_manage: true,
        status: "free",
        trial_eligible: true,
        plan: { code: "free", tier: "free", status: "free", interval: "none", seats: 1 },
      },
      () => makeJsonResponse({ status: "created", checkout_url: badUrl }),
    );

    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={["/app/checkout?plan=pro_monthly"]}>
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await clickNode(host.container, findByTestId(host.container, "checkout-submit-btn"));
    await flushMicrotasks();

    expect(assignSpy).not.toHaveBeenCalled();
    expect(host.container.text()).toContain("untrusted redirect URL");
  });

  it("shows already-subscribed notice linking to /app/billing and handles 409 USE_CHANGE_PLAN", async () => {
    stubCheckoutFetch({
      billing_enabled: true,
      can_manage: true,
      status: "active",
      trial_eligible: false,
      plan: { code: "pro_monthly", tier: "pro", status: "active", interval: "monthly", seats: 1 },
    });

    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={["/app/checkout?plan=team_monthly"]}>
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
                <Route path="/app/billing" element={<LocationProbe />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(findByTestId(host.container, "checkout-already-subscribed").text()).toContain(
      "You already have an active plan — change plans or seats in Billing",
    );
    expect(maybeByTestId(host.container, "checkout-submit-btn")).toBeUndefined();
  });

  it("handles 409 USE_CHANGE_PLAN on submit by navigating to /app/billing", async () => {
    stubCheckoutFetch(
      {
        billing_enabled: true,
        can_manage: true,
        status: "free",
        trial_eligible: false,
        plan: { code: "free", tier: "free", status: "free", interval: "none", seats: 1 },
      },
      () =>
        makeJsonResponse(
          { error: { code: "USE_CHANGE_PLAN", message: "Use change-plan instead." } },
          409,
        ),
    );

    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={["/app/checkout?plan=pro_monthly"]}>
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
                <Route path="/app/billing" element={<LocationProbe />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    await clickNode(host.container, findByTestId(host.container, "checkout-submit-btn"));
    await flushMicrotasks();
    expect(findByTestId(host.container, "location-probe").text()).toBe("/app/billing");
  });

  it("clamps Team seat query parameter to [2, 200] bounds", async () => {
    stubCheckoutFetch({
      billing_enabled: true,
      can_manage: true,
      status: "free",
      trial_eligible: false,
      plan: { code: "free", tier: "free", status: "free", interval: "none", seats: 1 },
    });

    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter key="low" initialEntries={["/app/checkout?plan=team_monthly&seats=1"]}>
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
    expect(findByTestId(host.container, "checkout-seat-count").text()).toBe("2");

    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter key="high" initialEntries={["/app/checkout?plan=team_monthly&seats=999"]}>
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
    expect(findByTestId(host.container, "checkout-seat-count").text()).toBe("200");
  });

  it("preserves plan, seats, ref, and next on signed-out redirect, remembers valid ref, and drops invalid ref", async () => {
    clearSession();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => makeJsonResponse({ error: { code: "SESSION_INVALID" } }, 401)),
    );

    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter
              key="valid-ref"
              initialEntries={["/app/checkout?plan=team_monthly&seats=5&ref=partner_42"]}
            >
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
                <Route path="/app/login" element={<FullLocationProbe />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const loc = new URL(
      findByTestId(host.container, "full-location-probe").text(),
      "https://console.kumiro.example",
    );
    expect(loc.pathname).toBe("/app/login");
    expect(loc.searchParams.get("plan")).toBe("team_monthly");
    expect(loc.searchParams.get("seats")).toBe("5");
    expect(loc.searchParams.get("ref")).toBe("partner_42");
    expect(loc.searchParams.get("next")).toBe(
      "/app/checkout?plan=team_monthly&seats=5&ref=partner_42",
    );
    expect(readReferralCode()).toBe("partner_42");

    // Stored ref survives when ?ref= is absent; invalid ?ref= is rejected.
    window.sessionStorage.removeItem("kumiro.ref");
    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter
              key="bad-ref"
              initialEntries={["/app/checkout?plan=team_yearly&seats=4&ref=../bad"]}
            >
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
                <Route path="/app/login" element={<FullLocationProbe />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const badLoc = new URL(
      findByTestId(host.container, "full-location-probe").text(),
      "https://console.kumiro.example",
    );
    expect(badLoc.pathname).toBe("/app/login");
    expect(badLoc.searchParams.get("seats")).toBe("4");
    expect(badLoc.searchParams.get("ref")).toBeNull();
    expect(readReferralCode()).toBeNull();

    // Falls back to stored valid ref when query param is omitted.
    rememberReferralCode("stored_ref_7");
    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter
              key="stored-ref"
              initialEntries={["/app/checkout?plan=team_monthly&seats=3"]}
            >
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
                <Route path="/app/login" element={<FullLocationProbe />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const storedLoc = new URL(
      findByTestId(host.container, "full-location-probe").text(),
      "https://console.kumiro.example",
    );
    expect(storedLoc.searchParams.get("ref")).toBe("stored_ref_7");
    expect(storedLoc.searchParams.get("seats")).toBe("3");
  });

  it("redirects cleanly to /app/login with carry params on 401 via onUnauthorized", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        makeJsonResponse({ error: { code: "SESSION_INVALID", message: "Expired." } }, 401),
      ),
    );

    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={["/app/checkout?plan=team_monthly&seats=4&ref=ref_ok_1"]}>
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
                <Route path="/app/login" element={<FullLocationProbe />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    const loc = new URL(
      findByTestId(host.container, "full-location-probe").text(),
      "https://console.kumiro.example",
    );
    expect(loc.pathname).toBe("/app/login");
    expect(loc.searchParams.get("reason")).toBe("expired");
    expect(loc.searchParams.get("plan")).toBe("team_monthly");
    expect(loc.searchParams.get("seats")).toBe("4");
    expect(loc.searchParams.get("ref")).toBe("ref_ok_1");
    expect(loc.searchParams.get("next")).toBe(
      "/app/checkout?plan=team_monthly&seats=4&ref=ref_ok_1",
    );
  });

  it("disables checkout-submit-btn on billingError and reloads getUnifiedBilling on Retry", async () => {
    let billingCalls = 0;
    let checkoutPosts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith(`/orgs/${ORG_ID}/billing`) && method === "GET") {
          billingCalls += 1;
          if (billingCalls === 1) {
            return makeJsonResponse(
              { error: { code: "UPSTREAM_ERROR", message: "Billing temporarily unavailable." } },
              500,
            );
          }
          return makeJsonResponse({
            billing_enabled: true,
            can_manage: true,
            status: "free",
            trial_eligible: true,
            plan: { code: "free", tier: "free", status: "free", interval: "none", seats: 1 },
          });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/billing/checkout`) && method === "POST") {
          checkoutPosts += 1;
          return makeJsonResponse({
            status: "created",
            checkout_url: "https://checkout.dodopayments.com/s/1",
          });
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    await renderEl(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={["/app/checkout?plan=pro_monthly"]}>
              <Routes>
                <Route path="/app/checkout" element={<CheckoutPage />} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );

    expect(findByTestId(host.container, "checkout-billing-error").text()).toContain(
      "Billing temporarily unavailable.",
    );
    expect(findByTestId(host.container, "checkout-submit-btn").attributes).toHaveProperty(
      "disabled",
    );
    expect(checkoutPosts).toBe(0);

    await clickNode(host.container, findByTestId(host.container, "checkout-retry-btn"));
    await flushMicrotasks();

    expect(billingCalls).toBe(2);
    expect(maybeByTestId(host.container, "checkout-billing-error")).toBeUndefined();
    expect(findByTestId(host.container, "checkout-submit-btn").attributes).not.toHaveProperty(
      "disabled",
    );
  });
});

describe("UnifiedBillingPage (T017)", () => {
  function baseConsoleHandler(url: string): Response | null {
    if (url.includes(`/orgs/${ORG_ID}/rooms`)) {
      return makeJsonResponse({ items: [], next_cursor: null });
    }
    if (url.includes(`/orgs/${ORG_ID}/notifications`)) {
      return makeJsonResponse([]);
    }
    if (url.endsWith("/billing/plans")) {
      return makeJsonResponse({ billing_enabled: true, pricing_public: true, plans: [] });
    }
    return null;
  }

  it("hides portal button on Free (portal_available: false) and formats canonical 100 MB storage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        const base = baseConsoleHandler(url);
        if (base) return base;
        if (url.endsWith(`/orgs/${ORG_ID}/billing`)) {
          return makeJsonResponse({
            billing_enabled: true,
            can_manage: true,
            is_owner: true,
            status: "free",
            trial_eligible: true,
            portal_available: false,
            refund_eligible: false,
            plan: { code: "free", tier: "free", status: "free", interval: "none", seats: 1 },
            usage: { rooms: 1, agents: 2, tool_calls: 150, storage_bytes: 0 },
          });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/billing/invoices`)) {
          return makeJsonResponse({ invoices: [] });
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    await renderInConsole("/app/billing", <UnifiedBillingPage />);
    expect(maybeByTestId(host.container, "billing-portal-btn")).toBeUndefined();
    expect(findByTestId(host.container, "billing-meter-storage").text()).toContain("100 MB");
    expect(findByTestId(host.container, "billing-meter-storage").text()).not.toContain("1.0 MB");
  });

  it("renders trialing countdown banner with end date", async () => {
    const trialEnd = new Date(Date.now() + 9 * 86_400_000).toISOString();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        const base = baseConsoleHandler(url);
        if (base) return base;
        if (url.endsWith(`/orgs/${ORG_ID}/billing`)) {
          return makeJsonResponse({
            billing_enabled: true,
            can_manage: true,
            status: "trialing",
            trial_eligible: false,
            trial_ends_at: trialEnd,
            portal_available: true,
            refund_eligible: false,
            plan: {
              code: "pro_monthly",
              tier: "pro",
              status: "trialing",
              interval: "monthly",
              seats: 1,
              trial_ends_at: trialEnd,
            },
            usage: { rooms: 2, agents: 3, tool_calls: 500, storage_bytes: 1024 * 1024 * 512 },
          });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/billing/invoices`)) {
          return makeJsonResponse({ invoices: [] });
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    await renderInConsole("/app/billing", <UnifiedBillingPage />);
    const banner = findByTestId(host.container, "billing-trial-banner");
    expect(banner.text()).toContain("9 days left in your free trial");
    expect(findByTestId(host.container, "billing-meter-storage").text()).toContain("5 GB");
    // Refund button disabled when !refund_eligible
    expect(findByTestId(host.container, "billing-refund-btn").attributes).toHaveProperty(
      "disabled",
    );
  });

  it("renders past_due red banner with Portal button, confirms cancel/seat-change/refund (REFUND), and renders invoice tax & safe links", async () => {
    const called: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        const base = baseConsoleHandler(url);
        if (base) return base;
        if (url.endsWith(`/orgs/${ORG_ID}/billing`) && method === "GET") {
          return makeJsonResponse({
            billing_enabled: true,
            can_manage: true,
            is_owner: true,
            status: "past_due",
            grace_until: "2027-01-10T00:00:00Z",
            portal_available: true,
            refund_eligible: true,
            plan: {
              code: "team_monthly",
              tier: "team",
              status: "past_due",
              interval: "monthly",
              seats: 3,
              grace_until: "2027-01-10T00:00:00Z",
            },
            usage: { rooms: 4, agents: 5, tool_calls: 1200, storage_bytes: 0, seats_used: 3 },
          });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/billing/invoices`) && method === "GET") {
          return makeJsonResponse({
            invoices: [
              {
                id: "inv_1",
                org_id: ORG_ID,
                dodo_invoice_id: "dodo_inv_tax_01",
                plan_code: "team",
                billing_interval: "monthly",
                seat_quantity: 3,
                subtotal_cents: 6000,
                tax_cents: 600,
                total_cents: 6600,
                currency: "USD",
                status: "paid",
                refund_status: "none",
                dispute_status: "open",
                receipt_url: "https://receipts.dodopayments.com/r/inv_1",
                invoice_pdf_url: "javascript:alert(1)",
                created_at: "2026-12-10T00:00:00Z",
              },
            ],
          });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/billing/portal`) && method === "POST") {
          called.push("portal");
          return makeJsonResponse({ url: "https://customer.dodopayments.com/p/session_1" });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/billing/seats`) && method === "POST") {
          called.push("seats");
          return makeJsonResponse(
            {
              error: {
                code: "SEATS_IN_USE",
                message: "Cannot reduce seats below 3.",
                details: { active_members: 2, pending_invites: 1, min_seats: 2 },
              },
            },
            409,
          );
        }
        if (url.endsWith(`/orgs/${ORG_ID}/billing/cancel`) && method === "POST") {
          called.push("cancel");
          return makeJsonResponse({ ok: true, cancel_at_period_end: true, status: "past_due" });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/billing/refund`) && method === "POST") {
          called.push("refund");
          return makeJsonResponse({
            refunded: true,
            status: "refunded",
            refunded_cents: 6600,
            currency: "USD",
          });
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    await renderInConsole("/app/billing", <UnifiedBillingPage />);

    const banner = findByTestId(host.container, "billing-past-due-banner");
    expect(banner.attributes.class).toContain("--k-danger");
    expect(banner.attributes.class).not.toContain("--k-success");
    expect(banner.text()).toContain("Jan 10, 2027");

    // Invoice tax, total, dispute badge, safe receipt link, blocked javascript: PDF link
    const invRow = findByTestId(host.container, "billing-invoice-row-inv_1");
    expect(invRow.text()).toContain("$6.00 USD");
    expect(invRow.text()).toContain("$66.00 USD");
    expect(invRow.text()).toContain("Dispute: open");
    expect(findByTestId(host.container, "billing-invoice-receipt-inv_1").attributes.href).toBe(
      "https://receipts.dodopayments.com/r/inv_1",
    );
    expect(maybeByTestId(host.container, "billing-invoice-pdf-inv_1")).toBeUndefined();

    // Seat decrease opens ConfirmDialog and shows next billing date + 409 SEATS_IN_USE details
    await clickNode(host.container, findByTestId(host.container, "billing-seats-dec"));
    expect(called).toEqual([]);
    expect(findByTestId(host.container, "confirm-dialog").text()).toContain("next billing date");
    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-confirm"));
    await flushMicrotasks();
    expect(called).toEqual(["seats"]);
    expect(findByTestId(host.container, "billing-seats-error").text()).toContain(
      "2 active members",
    );
    expect(findByTestId(host.container, "billing-seats-error").text()).toContain(
      "1 pending invite",
    );

    // Cancel opens ConfirmDialog
    await clickNode(host.container, findByTestId(host.container, "billing-cancel-btn"));
    expect(called).toEqual(["seats"]);
    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-confirm"));
    await flushMicrotasks();
    expect(called).toEqual(["seats", "cancel"]);

    // Refund requires typing REFUND
    await clickNode(host.container, findByTestId(host.container, "billing-refund-btn"));
    expect(findByTestId(host.container, "confirm-dialog-confirm").attributes).toHaveProperty(
      "disabled",
    );
    await typeInto(host.container, findByTestId(host.container, "confirm-dialog-input"), "REFUND");
    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-confirm"));
    await flushMicrotasks();
    expect(called).toEqual(["seats", "cancel", "refund"]);

    // Portal button opens Dodo customer portal
    await clickNode(host.container, findByTestId(host.container, "billing-update-payment-btn"));
    await flushMicrotasks();
    expect(assignSpy).toHaveBeenCalledWith("https://customer.dodopayments.com/p/session_1");
  });

  it("polls after change-plan 202 pending_webhook without premature success toast", async () => {
    vi.useFakeTimers();
    let pollCount = 0;
    let currentTier: "pro" | "team" = "pro";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        const base = baseConsoleHandler(url);
        if (base) return base;
        if (url.endsWith(`/orgs/${ORG_ID}/billing`) && method === "GET") {
          pollCount += 1;
          return makeJsonResponse({
            billing_enabled: true,
            can_manage: true,
            is_owner: true,
            status: "active",
            portal_available: true,
            refund_eligible: false,
            plan: {
              code: currentTier === "team" ? "team_monthly" : "pro_monthly",
              tier: currentTier,
              status: "active",
              interval: "monthly",
              seats: currentTier === "team" ? 2 : 1,
            },
            subscription: {
              org_id: ORG_ID,
              plan_code: currentTier === "team" ? "team_monthly" : "pro_monthly",
              plan_tier: currentTier,
              billing_interval: "monthly",
              seats: currentTier === "team" ? 2 : 1,
              status: "active",
              pending_plan_change: null,
            },
            usage: {},
          });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/billing/invoices`) && method === "GET") {
          return makeJsonResponse({ invoices: [] });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/billing/change-plan`) && method === "POST") {
          return makeJsonResponse(
            {
              status: "pending_webhook",
              pending_plan_code: "team_monthly",
              pending_plan_tier: "team",
              pending_billing_interval: "monthly",
              pending_seat_quantity: 2,
            },
            202,
          );
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    await renderInConsole("/app/billing", <UnifiedBillingPage />);
    const initialPolls = pollCount;

    await clickNode(host.container, findByTestId(host.container, "billing-select-plan-team"));
    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-confirm"));
    await flushMicrotasks();

    // Pending banner shown, NO premature success banner
    expect(findByTestId(host.container, "billing-reconcile-banner").text()).toContain(
      "Waiting for Dodo Payments",
    );
    expect(maybeByTestId(host.container, "billing-confirmed-banner")).toBeUndefined();
    expect(host.container.text()).not.toContain("Upgrade succeeded");

    // Advance one poll interval while still on pro -> still reconciling
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BILLING_POLL_INTERVAL_MS);
    });
    expect(pollCount).toBeGreaterThan(initialPolls);
    expect(maybeByTestId(host.container, "billing-reconcile-banner")).toBeDefined();

    // Webhook lands -> next poll confirms Team
    currentTier = "team";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BILLING_POLL_INTERVAL_MS);
    });
    expect(maybeByTestId(host.container, "billing-reconcile-banner")).toBeUndefined();
    expect(findByTestId(host.container, "billing-confirmed-banner").text()).toContain("Team");
  });

  it("shows pending reconciliation banner on ?checkout=complete and polls until activated", async () => {
    vi.useFakeTimers();
    let activated = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        const base = baseConsoleHandler(url);
        if (base) return base;
        if (url.endsWith(`/orgs/${ORG_ID}/billing`)) {
          return makeJsonResponse({
            billing_enabled: true,
            can_manage: true,
            status: activated ? "trialing" : "free",
            trial_ends_at: activated ? "2027-01-01T00:00:00Z" : null,
            portal_available: activated,
            plan: {
              code: activated ? "pro_monthly" : "free",
              tier: activated ? "pro" : "free",
              status: activated ? "trialing" : "free",
              interval: activated ? "monthly" : "none",
              seats: 1,
            },
            usage: {},
          });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/billing/invoices`)) {
          return makeJsonResponse({ invoices: [] });
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    await renderInConsole("/app/billing?checkout=complete", <UnifiedBillingPage />);
    expect(maybeByTestId(host.container, "billing-reconcile-banner")).toBeDefined();
    expect(maybeByTestId(host.container, "billing-confirmed-banner")).toBeUndefined();

    activated = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BILLING_POLL_INTERVAL_MS);
    });
    expect(maybeByTestId(host.container, "billing-reconcile-banner")).toBeUndefined();
    expect(findByTestId(host.container, "billing-confirmed-banner").text()).toContain("Pro");
  });

  it("cancels polling, skips /billing/plans, clears stale state, and blocks stale orgId overwrites on workspace switch", async () => {
    vi.useFakeTimers();
    const ORG_A = ORG_ID;
    const ORG_B = "org_placeholder_m1_beta";
    const fetchedUrls: string[] = [];
    let alphaBillingCalls = 0;
    let resolveAlphaPoll: ((res: Response) => void) | null = null;
    let resolveAlphaPollInvoices: ((res: Response) => void) | null = null;
    let holdNextAlpha = false;

    const proPayload = (org: string) => ({
      billing_enabled: true,
      can_manage: true,
      is_owner: true,
      status: "active",
      portal_available: true,
      refund_eligible: false,
      plan: { code: "pro_monthly", tier: "pro", status: "active", interval: "monthly", seats: 1 },
      subscription: {
        org_id: org,
        plan_code: "pro_monthly",
        plan_tier: "pro",
        billing_interval: "monthly",
        seats: 1,
        status: "active",
        pending_plan_change: null,
      },
      usage: {},
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        fetchedUrls.push(url);
        if (url.includes("/rooms")) return makeJsonResponse({ items: [], next_cursor: null });
        if (url.includes("/notifications")) return makeJsonResponse([]);

        if (url.endsWith(`/orgs/${ORG_A}/billing`) && method === "GET") {
          alphaBillingCalls += 1;
          if (holdNextAlpha) {
            holdNextAlpha = false;
            return new Promise<Response>((resolve) => {
              resolveAlphaPoll = resolve;
            });
          }
          return makeJsonResponse(proPayload(ORG_A));
        }
        if (url.endsWith(`/orgs/${ORG_A}/billing/invoices`) && method === "GET") {
          if (resolveAlphaPoll && !resolveAlphaPollInvoices) {
            return new Promise<Response>((resolve) => {
              resolveAlphaPollInvoices = resolve;
            });
          }
          return makeJsonResponse({
            invoices: [
              {
                id: "inv_alpha_1",
                org_id: ORG_A,
                plan_code: "pro",
                billing_interval: "monthly",
                seat_quantity: 1,
                subtotal_cents: 800,
                tax_cents: 0,
                total_cents: 800,
                currency: "USD",
                status: "paid",
                refund_status: "none",
                dispute_status: "none",
                created_at: "2026-12-10T00:00:00Z",
              },
            ],
          });
        }
        if (url.endsWith(`/orgs/${ORG_A}/billing/change-plan`) && method === "POST") {
          return makeJsonResponse(
            {
              status: "pending_webhook",
              pending_plan_code: "team_monthly",
              pending_plan_tier: "team",
              pending_billing_interval: "monthly",
              pending_seat_quantity: 2,
            },
            202,
          );
        }
        if (url.endsWith(`/orgs/${ORG_B}/billing`) && method === "GET") {
          return makeJsonResponse({
            billing_enabled: true,
            can_manage: true,
            is_owner: true,
            status: "free",
            trial_eligible: true,
            portal_available: false,
            refund_eligible: false,
            plan: { code: "free", tier: "free", status: "free", interval: "none", seats: 1 },
            usage: {},
          });
        }
        if (url.endsWith(`/orgs/${ORG_B}/billing/invoices`) && method === "GET") {
          return makeJsonResponse({ invoices: [] });
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    const renderOrg = (activeOrg: string) =>
      renderEl(
        <MotionProvider>
          <ThemeProvider>
            <I18nProvider>
              <ToastProvider>
                <MemoryRouter initialEntries={["/app/billing"]}>
                  <Routes>
                    <Route path="/app/*" element={<ConsoleLayout />}>
                      <Route path="billing" element={<UnifiedBillingPage orgId={activeOrg} />} />
                    </Route>
                  </Routes>
                </MemoryRouter>
              </ToastProvider>
            </I18nProvider>
          </ThemeProvider>
        </MotionProvider>,
      );

    await renderOrg(ORG_A);
    expect(findByTestId(host.container, "billing-current-card").text()).toContain("Pro");
    expect(maybeByTestId(host.container, "billing-invoice-row-inv_alpha_1")).toBeDefined();
    expect(fetchedUrls.some((u) => u.endsWith("/billing/plans"))).toBe(false);

    // Start polling on ORG_A via 202 pending_webhook.
    await clickNode(host.container, findByTestId(host.container, "billing-select-plan-team"));
    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-confirm"));
    await flushMicrotasks();
    expect(maybeByTestId(host.container, "billing-reconcile-banner")).toBeDefined();

    // Trigger one poll for ORG_A and hold it in flight.
    holdNextAlpha = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BILLING_POLL_INTERVAL_MS);
    });
    expect(resolveAlphaPoll).not.toBeNull();
    const alphaCallsBeforeSwitch = alphaBillingCalls;

    // Switch workspace to ORG_B while ORG_A poll is in flight.
    await renderOrg(ORG_B);
    expect(findByTestId(host.container, "billing-current-card").text()).toContain("Free");
    expect(findByTestId(host.container, "billing-current-card").text()).not.toContain("Pro");
    expect(maybeByTestId(host.container, "billing-invoice-row-inv_alpha_1")).toBeUndefined();
    expect(maybeByTestId(host.container, "billing-reconcile-banner")).toBeUndefined();

    // Late ORG_A response carrying Team (which would satisfy ORG_A's poll) must be ignored.
    await act(async () => {
      resolveAlphaPoll?.(
        makeJsonResponse({
          billing_enabled: true,
          can_manage: true,
          is_owner: true,
          status: "active",
          portal_available: true,
          refund_eligible: false,
          plan: {
            code: "team_monthly",
            tier: "team",
            status: "active",
            interval: "monthly",
            seats: 2,
          },
          usage: {},
        }),
      );
      resolveAlphaPollInvoices?.(
        makeJsonResponse({
          invoices: [
            {
              id: "inv_alpha_late",
              org_id: ORG_A,
              plan_code: "team",
              billing_interval: "monthly",
              seat_quantity: 2,
              subtotal_cents: 4000,
              tax_cents: 0,
              total_cents: 4000,
              currency: "USD",
              status: "paid",
              refund_status: "none",
              dispute_status: "none",
              created_at: "2026-12-11T00:00:00Z",
            },
          ],
        }),
      );
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(findByTestId(host.container, "billing-current-card").text()).toContain("Free");
    expect(findByTestId(host.container, "billing-current-card").text()).not.toContain("Team");
    expect(maybeByTestId(host.container, "billing-invoice-row-inv_alpha_late")).toBeUndefined();
    expect(maybeByTestId(host.container, "billing-confirmed-banner")).toBeUndefined();
    expect(host.container.text()).not.toContain("Your subscription is now");

    // Polling interval for ORG_A must remain stopped.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BILLING_POLL_INTERVAL_MS * 3);
    });
    expect(alphaBillingCalls).toBe(alphaCallsBeforeSwitch);
  });
});

describe("W7CommercialPage T023 UI cleanup", () => {
  it("hides Enforce SSO / Enforced badge, shows honest Data Residency state, and removes usr_... paste input", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes(`/orgs/${ORG_ID}/rooms`)) {
          return makeJsonResponse({ items: [], next_cursor: null });
        }
        if (url.includes(`/orgs/${ORG_ID}/notifications`)) {
          return makeJsonResponse([]);
        }
        if (url.endsWith(`/orgs/${ORG_ID}/enterprise/sso`)) {
          return makeJsonResponse({
            sso: {
              org_id: ORG_ID,
              protocol: "oidc",
              issuer: "https://sso.kumiro.example",
              domain_allowlist: ["kumiro.example"],
              enabled: true,
            },
          });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/enterprise/scim/tokens`)) {
          return makeJsonResponse({ tokens: [] });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/enterprise/audit-exports`)) {
          return makeJsonResponse({ schedules: [] });
        }
        if (url.endsWith(`/orgs/${ORG_ID}/enterprise/residency`)) {
          return makeJsonResponse(
            { error: { code: "FEATURE_DISABLED", message: "Disabled." } },
            404,
          );
        }
        if (url.endsWith(`/orgs/${ORG_ID}/team/v2`)) {
          return makeJsonResponse({ members: [], groups: [], pending_ownership_transfers: [] });
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    await renderInConsole("/app/commercial?tab=enterprise", <W7CommercialPage />);
    const enterpriseText = host.container.text();
    expect(enterpriseText).not.toContain("Enforce SSO");
    expect(
      host.container.all().some((n) => n.tagName === "span" && n.text().trim() === "Enforced"),
    ).toBe(false);
    expect(findByTestId(host.container, "w7-sso-enforcement-notice").text()).toContain(
      "SSO enforcement is not yet available for this workspace.",
    );
    expect(findByTestId(host.container, "w7-residency-gated").text()).toContain("Not enabled");
    expect(maybeByTestId(host.container, "w7-save-residency-btn")).toBeUndefined();

    // Switch to Team / RBAC tab: no usr_... paste input, team-tab-slot mounted
    await clickNode(host.container, findByTestId(host.container, "w7-tab-rbac"));
    await flushMicrotasks();
    expect(findByTestId(host.container, "team-tab-slot")).toBeDefined();
    expect(
      host.container
        .all()
        .some((n) => n.tagName === "input" && n.attributes.placeholder === "usr_..."),
    ).toBe(false);
    expect(host.container.all().some((n) => n.attributes.id === "w7-rbac-user-id")).toBe(false);
  });
});
