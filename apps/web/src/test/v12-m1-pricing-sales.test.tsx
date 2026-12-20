import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, readReferralCode, saveSession } from "../api/session";
import { ConsoleLayout } from "../console/ConsoleLayout";
import { UnifiedBillingPage } from "../console/billing/UnifiedBillingPage";
import HomeBelowFold from "../landing/HomeBelowFold";
import { PricingPage } from "../landing/SatellitePages";
import { LegalMarkdown } from "../landing/legal-markdown";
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

vi.mock("../landing/ScrollStorytelling", () => ({
  LandingBelowFold: () => null,
}));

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
    contains?: (target: unknown) => boolean;
    querySelector?: (sel: string) => Host | null;
    querySelectorAll?: (sel: string) => Host[];
    scrollIntoView?: () => void;
  };
  proto.focus = function (this: Host) {
    (document as unknown as { activeElement: Host | null }).activeElement = this;
  };
  proto.contains = function (this: Host, target: unknown) {
    return this.all().includes(target as Host);
  };
  if (!proto.scrollIntoView) proto.scrollIntoView = () => undefined;
  const matchesSimpleSelector = (node: Host, rawPart: string): boolean => {
    const part = rawPart.trim().toLowerCase();
    if (!part) return false;
    if (part === '[tabindex="0"]') return node.attributes.tabindex === "0";
    if (part === "a[href]") return node.tagName.toLowerCase() === "a" && "href" in node.attributes;
    if (part.endsWith(":not([disabled])")) {
      const tag = part.slice(0, -":not([disabled])".length);
      return node.tagName.toLowerCase() === tag && !("disabled" in node.attributes);
    }
    return node.tagName.toLowerCase() === part;
  };
  proto.querySelector = function (this: Host, selector: string) {
    const parts = selector.split(",");
    return this.all().find((n) => parts.some((p) => matchesSimpleSelector(n, p))) ?? null;
  };
  proto.querySelectorAll = function (this: Host, selector: string) {
    const parts = selector.split(",");
    return this.all().filter((n) => parts.some((p) => matchesSimpleSelector(n, p)));
  };

  vi.stubGlobal("Element", Host);
  vi.stubGlobal("HTMLElement", Host);
  vi.stubGlobal("SVGElement", Host);
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));

  const head = new Host("head");
  Object.assign(document.documentElement, {
    setAttribute: vi.fn(),
    getAttribute: vi.fn(),
  });
  Object.assign(document, {
    title: "",
    head,
    querySelector: () => null,
    getElementById: (id: string) => head.children.find((n) => n.attributes.id === id) ?? null,
    activeElement: null,
    cookie: "",
  });

  const media = Object.assign(new EventTarget(), { matches: true });
  const storage = new Map<string, string>();
  const sessionStore = new Map<string, string>();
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
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/billing/plans")) {
        return makeJsonResponse({ billing_enabled: true, pricing_public: true, plans: [] }, 200);
      }
      return makeJsonResponse({ ok: true }, 200);
    }),
  );
}

function stubPricingFetch(
  contactSalesHandler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
) {
  const contactSalesMock = vi.fn(contactSalesHandler);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/billing/plans") && (!init?.method || init.method === "GET")) {
        return makeJsonResponse({ billing_enabled: true, pricing_public: true, plans: [] }, 200);
      }
      return contactSalesMock(input, init);
    }),
  );
  return contactSalesMock;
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
  delete (window as unknown as { turnstile?: unknown }).turnstile;
  await act(async () => {
    host.root.unmount();
  });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PricingPage Contact Sales modal", () => {
  it("opens modal, posts matching JSON to /v1/public/contact-sales without credentials, shows confirmation on 201, and resets form", async () => {
    const fetchMock = stubPricingFetch(async () =>
      makeJsonResponse({ ok: true, id: "lead_123", lead_id: "lead_123", status: "new" }, 201),
    );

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
    const fetchMock = stubPricingFetch(async () =>
      makeJsonResponse({ ok: true, id: "lead_200" }, 200),
    );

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
    const fetchMock = stubPricingFetch(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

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
    stubPricingFetch(async () => makeJsonResponse({ ok: true }, 200))
      .mockResolvedValueOnce(
        makeJsonResponse(
          { error: { code: "INVALID_INPUT", message: "Valid contact_email is required." } },
          400,
        ),
      )
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));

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

  it("loads Turnstile script once when VITE_TURNSTILE_SITE_KEY is set, sends turnstile_token, resets on failure, and removes on close", async () => {
    vi.stubEnv("VITE_TURNSTILE_SITE_KEY", "placeholder-turnstile-sitekey");
    type CapturedOpts = {
      sitekey: string;
      action: string;
      theme: string;
      callback: (token: string) => void;
      "expired-callback": () => void;
      "error-callback": () => void;
    };
    let capturedOpts: CapturedOpts | null = null;
    const renderSpy = vi.fn((_el: unknown, opts: CapturedOpts) => {
      capturedOpts = opts;
      return "widget_placeholder_1";
    });
    const resetSpy = vi.fn();
    const removeSpy = vi.fn();

    const fetchMock = stubPricingFetch(async () => makeJsonResponse({ ok: true }, 200))
      .mockResolvedValueOnce(
        makeJsonResponse(
          { error: { code: "VERIFICATION_FAILED", message: "Verification failed." } },
          403,
        ),
      )
      .mockResolvedValueOnce(makeJsonResponse({ ok: true, id: "lead_ts_1" }, 201));

    await renderPricing();
    // Script is not injected before modal opens.
    expect((document.head as unknown as Host).children.length).toBe(0);

    await clickNode(host.container, findByTestId(host.container, "pricing-contact-sales-btn"));
    const scripts = (document.head as unknown as Host).children;
    expect(scripts.length).toBe(1);
    const scriptNode = scripts[0] as Host & {
      id?: string;
      src?: string;
      async?: boolean;
      defer?: boolean;
    };
    expect(scriptNode.id).toBe("cf-turnstile-script");
    expect(scriptNode.src).toBe(
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
    );
    expect(scriptNode.async).toBe(true);
    expect(scriptNode.defer).toBe(true);
    expect(findByTestId(host.container, "contact-sales-submit").attributes).toHaveProperty(
      "disabled",
    );
    expect(findByTestId(host.container, "contact-sales-turnstile-status")).toBeDefined();

    // Script finishes loading -> renders Turnstile widget explicitly.
    (window as unknown as { turnstile: unknown }).turnstile = {
      render: renderSpy,
      reset: resetSpy,
      remove: removeSpy,
    };
    await act(async () => {
      scriptNode.dispatchEvent(new Event("load"));
    });
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(capturedOpts).toMatchObject({
      sitekey: "placeholder-turnstile-sitekey",
      action: "contact_sales",
      theme: "light",
    });

    // Token received -> submit enabled.
    await act(async () => {
      capturedOpts?.callback("placeholder-turnstile-token-01");
    });
    expect(findByTestId(host.container, "contact-sales-submit").attributes).not.toHaveProperty(
      "disabled",
    );

    await typeInto(host.container, findByTestId(host.container, "contact-sales-name"), "Alex");
    await typeInto(
      host.container,
      findByTestId(host.container, "contact-sales-email"),
      "alex@company.example",
    );
    await typeInto(host.container, findByTestId(host.container, "contact-sales-message"), "Hello");

    // Failed submit sends token, resets widget, and disables submit again.
    await submitForm(host.container, findByTestId(host.container, "contact-sales-form"));
    await flushMicrotasks();
    const firstBody = JSON.parse(
      String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    ) as Record<string, unknown>;
    expect(firstBody.turnstile_token).toBe("placeholder-turnstile-token-01");
    expect(resetSpy).toHaveBeenCalledWith("widget_placeholder_1");
    expect(findByTestId(host.container, "contact-sales-submit").attributes).toHaveProperty(
      "disabled",
    );

    // Fresh token -> succeeds and cleans up widget.
    await act(async () => {
      capturedOpts?.callback("placeholder-turnstile-token-02");
    });
    await submitForm(host.container, findByTestId(host.container, "contact-sales-form"));
    await flushMicrotasks();
    const secondBody = JSON.parse(
      String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body),
    ) as Record<string, unknown>;
    expect(secondBody.turnstile_token).toBe("placeholder-turnstile-token-02");
    expect(findByTestId(host.container, "contact-sales-success")).toBeDefined();
    expect(removeSpy).toHaveBeenCalledWith("widget_placeholder_1");

    // Reopening reuses the single script tag without injecting duplicates.
    await clickNode(host.container, findByTestId(host.container, "contact-sales-done"));
    await clickNode(host.container, findByTestId(host.container, "pricing-contact-sales-btn"));
    expect((document.head as unknown as Host).children.length).toBe(1);
    expect(renderSpy).toHaveBeenCalledTimes(2);
  });

  it("shows clear message when sitekey is empty and server returns 403 VERIFICATION_REQUIRED", async () => {
    vi.stubEnv("VITE_TURNSTILE_SITE_KEY", "");
    stubPricingFetch(async () =>
      makeJsonResponse(
        { error: { code: "VERIFICATION_REQUIRED", message: "Verification required." } },
        403,
      ),
    );

    await renderPricing();
    await clickNode(host.container, findByTestId(host.container, "pricing-contact-sales-btn"));
    expect(maybeByTestId(host.container, "contact-sales-turnstile")).toBeUndefined();
    expect(findByTestId(host.container, "contact-sales-submit").attributes).not.toHaveProperty(
      "disabled",
    );

    await typeInto(host.container, findByTestId(host.container, "contact-sales-name"), "Alex");
    await typeInto(
      host.container,
      findByTestId(host.container, "contact-sales-email"),
      "alex@company.example",
    );
    await typeInto(host.container, findByTestId(host.container, "contact-sales-message"), "Hello");
    await submitForm(host.container, findByTestId(host.container, "contact-sales-form"));
    await flushMicrotasks();

    const errText = findByTestId(host.container, "contact-sales-error").text();
    expect(errText).toContain("Human verification is required and currently unavailable");
    expect(errText).toContain("contact support");
  });

  it("traps Tab and Shift+Tab focus within ContactSalesModal", async () => {
    await renderPricing();
    await clickNode(host.container, findByTestId(host.container, "pricing-contact-sales-btn"));

    const closeBtn = findByTestId(host.container, "contact-sales-close");
    const submitBtn = findByTestId(host.container, "contact-sales-submit");

    // Forward Tab from last focusable wraps to first focusable.
    (submitBtn as unknown as { focus: () => void }).focus();
    const tabForward = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
      key: "Tab",
      shiftKey: false,
    });
    await act(async () => {
      window.dispatchEvent(tabForward);
    });
    expect(tabForward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab from first focusable wraps to last focusable.
    const tabBack = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
      key: "Tab",
      shiftKey: true,
    });
    await act(async () => {
      window.dispatchEvent(tabBack);
    });
    expect(tabBack.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(submitBtn);
  });
});

describe("LegalMarkdown inline code and Pricing CTA ref/signup gating", () => {
  function FullLocationProbe() {
    const loc = useLocation();
    return (
      <div data-testid="full-location-probe">
        {loc.pathname}
        {loc.search}
      </div>
    );
  }

  it("renders inline backtick code as styled <code> elements without literal backticks", async () => {
    await renderEl(
      <MemoryRouter>
        <LegalMarkdown source={"Sent via `mail.kumiro.dev` with **bold** and [refund](/refund)."} />
      </MemoryRouter>,
    );

    const codeNodes = host.container.all().filter((n) => n.tagName.toLowerCase() === "code");
    expect(codeNodes.length).toBe(1);
    expect(codeNodes[0]?.text()).toBe("mail.kumiro.dev");
    expect(codeNodes[0]?.attributes.class).toContain("bg-[var(--k-bg-elevated)]");
    expect(codeNodes[0]?.attributes.class).toContain("font-mono");
    expect(codeNodes[0]?.attributes.class).toContain("text-[0.9em]");
    expect(host.container.text()).not.toContain("`");
  });

  it("forwards ?ref= on PricingPage and HomeBelowFold when signup is enabled, and routes to /app/login when disabled", async () => {
    const clickCardCta = async (cardTestId: string) => {
      const card = findByTestId(host.container, cardTestId);
      const tier = cardTestId.replace(/^(?:home-)?pricing-card-/, "");
      const btn =
        card.all().find((n) => n.attributes["data-testid"] === `pricing-cta-${tier}`) ??
        card.all().find((n) => n.tagName.toLowerCase() === "button");
      if (!btn) throw new Error(`Missing CTA button in ${cardTestId}`);
      await clickNode(host.container, btn);
    };

    for (const [cardId, expected] of [
      ["pricing-card-free", "/app/signup?ref=partner_99"],
      ["pricing-card-pro", "/app/signup?plan=pro_yearly&ref=partner_99"],
      ["pricing-card-team", "/app/signup?plan=team_yearly&seats=2&ref=partner_99"],
    ] as const) {
      await renderEl(
        <MemoryRouter key={cardId} initialEntries={["/pricing?ref=partner_99"]}>
          <I18nProvider>
            <Routes>
              <Route path="/pricing" element={<PricingPage />} />
              <Route path="*" element={<FullLocationProbe />} />
            </Routes>
          </I18nProvider>
        </MemoryRouter>,
      );
      await clickCardCta(cardId);
      expect(findByTestId(host.container, "full-location-probe").text()).toBe(expected);
    }
    expect(readReferralCode()).toBe("partner_99");

    // Signup disabled -> label "Sign in" and target /app/login
    vi.stubEnv("VITE_ENABLE_SIGNUP", "false");
    await renderEl(
      <MemoryRouter key="pricing-closed" initialEntries={["/pricing?ref=partner_99"]}>
        <I18nProvider>
          <Routes>
            <Route path="/pricing" element={<PricingPage />} />
            <Route path="*" element={<FullLocationProbe />} />
          </Routes>
        </I18nProvider>
      </MemoryRouter>,
    );
    expect(findByTestId(host.container, "pricing-card-pro").text()).toContain("Sign in");
    await clickCardCta("pricing-card-pro");
    expect(findByTestId(host.container, "full-location-probe").text()).toBe(
      "/app/login?plan=pro_yearly&ref=partner_99",
    );

    // HomeBelowFold mirrors signup toggle & ref forwarding
    vi.stubEnv("VITE_ENABLE_SIGNUP", "true");
    await renderEl(
      <MemoryRouter key="home-open" initialEntries={["/?ref=partner_99"]}>
        <I18nProvider>
          <Routes>
            <Route path="/" element={<HomeBelowFold />} />
            <Route path="*" element={<FullLocationProbe />} />
          </Routes>
        </I18nProvider>
      </MemoryRouter>,
    );
    await clickCardCta("home-pricing-card-team");
    expect(findByTestId(host.container, "full-location-probe").text()).toBe(
      "/app/signup?plan=team_yearly&seats=2&ref=partner_99",
    );

    vi.stubEnv("VITE_ENABLE_SIGNUP", "false");
    await renderEl(
      <MemoryRouter key="home-closed" initialEntries={["/?ref=partner_99"]}>
        <I18nProvider>
          <Routes>
            <Route path="/" element={<HomeBelowFold />} />
            <Route path="*" element={<FullLocationProbe />} />
          </Routes>
        </I18nProvider>
      </MemoryRouter>,
    );
    expect(findByTestId(host.container, "home-pricing-card-pro").text()).toContain("Sign in");
    await clickCardCta("home-pricing-card-pro");
    expect(findByTestId(host.container, "full-location-probe").text()).toBe(
      "/app/login?plan=pro_yearly&ref=partner_99",
    );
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
