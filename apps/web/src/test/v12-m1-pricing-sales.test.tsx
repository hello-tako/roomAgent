import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { ConsoleLayout } from "../console/ConsoleLayout";
import { UnifiedBillingPage } from "../console/billing/UnifiedBillingPage";
import { PricingPage } from "../landing/SatellitePages";
import { BRAND_URLS } from "../shared/constants";
import { I18nProvider } from "../shared/i18n";
import { MotionProvider } from "../shared/motion";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const document = {
    oninput: null,
    createElement: () => ({ style: {} }),
    querySelector: () => null,
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});

const ORG_ID = "org_placeholder_m1_sales";
const USER_ID = "usr_placeholder_m1_sales";

let host: ReturnType<typeof mountHost>;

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
    title: "",
    querySelector: () => null,
    getElementById: () => null,
    activeElement: null,
    cookie: "",
  });

  const media = Object.assign(new EventTarget(), { matches: true });
  const storage = new Map<string, string>();
  Object.assign(window, {
    location: {
      protocol: "https:",
      hostname: "console.kumiro.example",
      port: "",
      origin: "https://console.kumiro.example",
      pathname: "/pricing",
      search: "",
      href: "https://console.kumiro.example/pricing",
      assign: vi.fn(),
    },
    matchMedia: () => media,
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    setInterval: (...args: Parameters<typeof setInterval>) => globalThis.setInterval(...args),
    clearInterval: (...args: Parameters<typeof clearInterval>) => globalThis.clearInterval(...args),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, String(v));
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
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
    clipboard: { writeText: vi.fn(async () => undefined) },
  });
}

function seedSession() {
  saveSession({
    orgId: ORG_ID,
    token: "placeholder-m1-sales-token",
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

async function submitForm(root: Host, form: Host) {
  const ev = new Event("submit", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: form });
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

function renderPricing() {
  return renderEl(
    <MemoryRouter initialEntries={["/pricing"]}>
      <I18nProvider>
        <PricingPage />
      </I18nProvider>
    </MemoryRouter>,
  );
}

function renderBilling(initialPath: string, props: { embedded?: boolean; orgId?: string } = {}) {
  return renderEl(
    <MotionProvider>
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={[initialPath]}>
              <Routes>
                <Route path="/app/*" element={<ConsoleLayout />}>
                  <Route path="billing" element={<UnifiedBillingPage {...props} />} />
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
  patchEnvironment();
});

afterEach(async () => {
  clearSession();
  await act(async () => {
    host.root.unmount();
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PricingPage Contact Sales modal", () => {
  it("opens modal, posts matching JSON to /v1/public/contact-sales without credentials, shows confirmation on 201, and resets form", async () => {
    const fetchMock = vi.fn(async () =>
      makeJsonResponse({ ok: true, id: "lead_123", lead_id: "lead_123", status: "new" }, 201),
    );
    vi.stubGlobal("fetch", fetchMock);

    await renderPricing();

    expect(maybeByTestId(host.container, "contact-sales-modal")).toBeUndefined();
    const trigger = findByTestId(host.container, "pricing-contact-sales-btn");
    await clickNode(host.container, trigger);

    const modal = findByTestId(host.container, "contact-sales-modal");
    expect(modal.attributes.role).toBe("dialog");
    expect(modal.attributes["aria-modal"]).toBe("true");
    expect(findByTestId(host.container, "contact-sales-email").attributes.placeholder).toBe(
      "you@company.example",
    );

    await typeInto(host.container, findByTestId(host.container, "contact-sales-name"), "Alex Doe");
    await typeInto(
      host.container,
      findByTestId(host.container, "contact-sales-email"),
      "alex@company.example",
    );
    await typeInto(
      host.container,
      findByTestId(host.container, "contact-sales-company"),
      "Acme Labs",
    );
    await typeInto(host.container, findByTestId(host.container, "contact-sales-team-size"), "50");
    await typeInto(
      host.container,
      findByTestId(host.container, "contact-sales-message"),
      "Need 50 seats and annual invoicing.",
    );

    await submitForm(host.container, findByTestId(host.container, "contact-sales-form"));
    await flushMicrotasks();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BRAND_URLS.API_URL}/v1/public/contact-sales`);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(init.credentials).toBeUndefined();
    expect(JSON.parse(String(init.body))).toEqual({
      contact_name: "Alex Doe",
      contact_email: "alex@company.example",
      company: "Acme Labs",
      team_size: 50,
      message: "Need 50 seats and annual invoicing.",
    });

    const success = findByTestId(host.container, "contact-sales-success");
    expect(success.text()).toContain("Inquiry received");
    expect(success.text()).toContain("lead_123");

    await clickNode(host.container, findByTestId(host.container, "contact-sales-done"));
    expect(maybeByTestId(host.container, "contact-sales-modal")).toBeUndefined();

    // Reopening shows a clean reset form
    await clickNode(host.container, findByTestId(host.container, "pricing-contact-sales-btn"));
    expect(findByTestId(host.container, "contact-sales-name").value).toBe("");
    expect(findByTestId(host.container, "contact-sales-email").value).toBe("");
    expect(findByTestId(host.container, "contact-sales-company").value).toBe("");
    expect(findByTestId(host.container, "contact-sales-team-size").value).toBe("");
    expect(findByTestId(host.container, "contact-sales-message").value).toBe("");
  });

  it("displays confirmation on 200 and omits blank optional fields", async () => {
    const fetchMock = vi.fn(async () => makeJsonResponse({ ok: true, id: "lead_200" }, 200));
    vi.stubGlobal("fetch", fetchMock);

    await renderPricing();
    await clickNode(host.container, findByTestId(host.container, "pricing-contact-sales-btn"));
    await typeInto(host.container, findByTestId(host.container, "contact-sales-name"), "Sam");
    await typeInto(
      host.container,
      findByTestId(host.container, "contact-sales-email"),
      "sam@company.example",
    );
    await typeInto(
      host.container,
      findByTestId(host.container, "contact-sales-message"),
      "Security review question.",
    );
    await submitForm(host.container, findByTestId(host.container, "contact-sales-form"));
    await flushMicrotasks();

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.credentials).toBeUndefined();
    expect(JSON.parse(String(init.body))).toEqual({
      contact_name: "Sam",
      contact_email: "sam@company.example",
      message: "Security review question.",
    });
    expect(findByTestId(host.container, "contact-sales-success").text()).toContain("lead_200");
  });

  it("displays rate-limit error on 429, prevents duplicate concurrent submits, and closes via Esc and backdrop", async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await renderPricing();
    await clickNode(host.container, findByTestId(host.container, "pricing-contact-sales-btn"));
    await typeInto(host.container, findByTestId(host.container, "contact-sales-name"), "Alex");
    await typeInto(
      host.container,
      findByTestId(host.container, "contact-sales-email"),
      "alex@company.example",
    );
    await typeInto(host.container, findByTestId(host.container, "contact-sales-message"), "Hello");

    const form = findByTestId(host.container, "contact-sales-form");
    await submitForm(host.container, form);
    await submitForm(host.container, form);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFetch(
        makeJsonResponse(
          { error: { code: "RATE_LIMITED", message: "Too many submissions." } },
          429,
        ),
      );
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(maybeByTestId(host.container, "contact-sales-success")).toBeUndefined();
    expect(findByTestId(host.container, "contact-sales-error").text()).toContain(
      "Too many submissions",
    );

    // Close via Escape
    await act(async () => {
      const esc = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
        key: "Escape",
      });
      window.dispatchEvent(esc);
    });
    expect(maybeByTestId(host.container, "contact-sales-modal")).toBeUndefined();

    // Reopen and close via backdrop click
    await clickNode(host.container, findByTestId(host.container, "pricing-contact-sales-btn"));
    expect(findByTestId(host.container, "contact-sales-modal")).toBeDefined();
    await clickNode(host.container, findByTestId(host.container, "contact-sales-backdrop"));
    expect(maybeByTestId(host.container, "contact-sales-modal")).toBeUndefined();
  });

  it("displays 400 validation error and network error gracefully", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        makeJsonResponse(
          { error: { code: "INVALID_INPUT", message: "Valid contact_email is required." } },
          400,
        ),
      )
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);

    await renderPricing();
    await clickNode(host.container, findByTestId(host.container, "pricing-contact-sales-btn"));
    await typeInto(host.container, findByTestId(host.container, "contact-sales-name"), "Alex");
    await typeInto(
      host.container,
      findByTestId(host.container, "contact-sales-email"),
      "invalid-email",
    );
    await typeInto(host.container, findByTestId(host.container, "contact-sales-message"), "Hello");

    await submitForm(host.container, findByTestId(host.container, "contact-sales-form"));
    await flushMicrotasks();
    expect(findByTestId(host.container, "contact-sales-error").text()).toContain(
      "Valid contact_email is required.",
    );

    await submitForm(host.container, findByTestId(host.container, "contact-sales-form"));
    await flushMicrotasks();
    expect(findByTestId(host.container, "contact-sales-error").text()).toContain("Network error");
  });
});

describe("UnifiedBillingPage Team & seats tab", () => {
  function stubBillingFetch() {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      urls.push(url);
      if (url.includes(`/orgs/${ORG_ID}/rooms`)) {
        return makeJsonResponse({ items: [], next_cursor: null });
      }
      if (url.includes(`/orgs/${ORG_ID}/notifications`)) {
        return makeJsonResponse([]);
      }
      if (url.endsWith("/billing/plans")) {
        return makeJsonResponse({ billing_enabled: true, pricing_public: true, plans: [] });
      }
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
          usage: { rooms: 0, agents: 0, tool_calls: 0, storage_bytes: 0 },
        });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/billing/invoices`)) {
        return makeJsonResponse({ invoices: [] });
      }
      if (url.endsWith(`/v1/orgs/${ORG_ID}/members`)) {
        return makeJsonResponse({
          members: [
            {
              user_id: USER_ID,
              display_name: "Placeholder Owner",
              email: "placeholder-owner@kumiro.example",
              role: "owner",
              status: "active",
              is_primary_owner: true,
            },
          ],
          seats: { used: 1, active: 1, pending: 0, limit: 1 },
        });
      }
      if (url.endsWith(`/v1/orgs/${ORG_ID}/invites`)) {
        return makeJsonResponse({ invites: [] });
      }
      return makeJsonResponse({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    return { fetchMock, urls };
  }

  it("shows Team & seats tab when standalone, skips /members on mount, and mounts TeamTab on click", async () => {
    seedSession();
    const { urls } = stubBillingFetch();

    await renderBilling("/app/billing");

    expect(findByTestId(host.container, "billing-tabs")).toBeDefined();
    const billingTab = findByTestId(host.container, "billing-tab-billing");
    const teamTabBtn = findByTestId(host.container, "billing-tab-team");
    expect(billingTab.attributes["aria-selected"]).toBe("true");
    expect(teamTabBtn.attributes["aria-selected"]).toBe("false");
    expect(teamTabBtn.text()).toContain("Team & seats");
    expect(findByTestId(host.container, "billing-invoices-section")).toBeDefined();
    expect(maybeByTestId(host.container, "team-tab")).toBeUndefined();
    expect(urls.some((u) => u.includes(`/v1/orgs/${ORG_ID}/members`))).toBe(false);

    await clickNode(host.container, teamTabBtn);
    await flushMicrotasks();

    expect(findByTestId(host.container, "billing-tab-team").attributes["aria-selected"]).toBe(
      "true",
    );
    expect(findByTestId(host.container, "team-tab")).toBeDefined();
    expect(maybeByTestId(host.container, "billing-invoices-section")).toBeUndefined();
    expect(urls.some((u) => u.includes(`/v1/orgs/${ORG_ID}/members`))).toBe(true);
  });

  it("renders TeamTab immediately when ?tab=team is in the URL", async () => {
    seedSession();
    const { urls } = stubBillingFetch();

    await renderBilling("/app/billing?tab=team");

    expect(findByTestId(host.container, "billing-tab-team").attributes["aria-selected"]).toBe(
      "true",
    );
    expect(findByTestId(host.container, "team-tab")).toBeDefined();
    expect(urls.some((u) => u.includes(`/v1/orgs/${ORG_ID}/members`))).toBe(true);
  });

  it("hides the tab strip and TeamTab when embedded", async () => {
    seedSession();
    const { urls } = stubBillingFetch();

    await renderBilling("/app/billing?tab=team", { embedded: true, orgId: ORG_ID });

    expect(maybeByTestId(host.container, "billing-tabs")).toBeUndefined();
    expect(maybeByTestId(host.container, "team-tab")).toBeUndefined();
    expect(findByTestId(host.container, "billing-current-card")).toBeDefined();
    expect(urls.some((u) => u.includes(`/v1/orgs/${ORG_ID}/members`))).toBe(false);
  });
});
