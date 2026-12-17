import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/kumiro";
import { clearSession, saveSession } from "../api/session";
import {
  isW5FeatureDisabledError,
  type ChatConnectorRecord,
  type MarketplaceListingRecord,
  type PublicWebhookRecord,
  type ToolConnectorRecord,
} from "../api/w5";
import { ConsoleLayout } from "../console/ConsoleLayout";
import W5IntegrationsPage from "../console/W5IntegrationsPage";
import W5MarketplacePage, {
  SAMPLE_AGENT_MANIFEST_JSON,
  SAMPLE_PACK_MANIFEST_JSON,
} from "../console/W5MarketplacePage";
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

const ORG_ID = "org_placeholder_w5_01";
const ROOM_ID = "room_placeholder_w5_01";
const EMP_ID = "emp_placeholder_w5_01";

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
    location: { protocol: "https:", hostname: "console.kumiro.example" },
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
  });
}

function makeJsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(data),
    json: async () => data,
  } as unknown as Response;
}

function seedSession() {
  saveSession({
    orgId: ORG_ID,
    token: "placeholder-w5-token",
    expiresAt: "2099-01-01T00:00:00Z",
    user: {
      id: "usr_placeholder_w5_01",
      display_name: "Placeholder Lead",
      email: "placeholder-lead@kumiro.example",
      provider: "github",
    },
    workspaces: [
      {
        id: ORG_ID,
        name: "Placeholder W5 Workspace",
        slug: "placeholder-w5-workspace",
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

function queryByTestId(container: Host, testId: string): Host | null {
  return container.all().find((node) => node.attributes["data-testid"] === testId) ?? null;
}

function findByTestId(container: Host, testId: string): Host {
  const el = queryByTestId(container, testId);
  if (!el) throw new Error(`Missing element with data-testid=${testId}`);
  return el;
}

function findById(container: Host, id: string): Host {
  const el = container.all().find((node) => node.attributes.id === id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el;
}

async function clickNode(container: Host, target: Host) {
  const click = new Event("click", { bubbles: true });
  Object.defineProperty(click, "target", { value: target });
  await act(async () => {
    container.dispatchEvent(click);
  });
}

function readControlText(el: Host): string {
  const withProps = el as Host & { defaultValue?: string };
  return el.attributes.value ?? withProps.defaultValue ?? el.text();
}

async function setControlValue(container: Host, id: string, value: string, eventName = "input") {
  const el = findById(container, id);
  el.setAttribute("value", value);
  for (const opt of el.options) {
    opt.selected = opt.attributes.value === value;
  }
  const ev = new Event(eventName, { bubbles: true });
  Object.defineProperty(ev, "target", { value: el });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

async function submitFormByButtonTestId(container: Host, testId: string) {
  const button = findByTestId(container, testId);
  const form = container
    .all()
    .find((node) => node.tagName === "form" && node.all().includes(button));
  if (!form) throw new Error(`Missing form for ${testId}`);
  const ev = new Event("submit", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: form });
  await act(async () => {
    container.dispatchEvent(ev);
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
                    <Route path="integrations" element={<W5IntegrationsPage />} />
                    <Route path="marketplace" element={<W5MarketplacePage />} />
                    <Route path="overview" element={<LocationProbe />} />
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
  (globalThis as { __KUMIRO_ULTRA_FLAGS__?: Record<string, boolean> }).__KUMIRO_ULTRA_FLAGS__ = {
    W5_INTEGRATIONS_ENABLED: true,
    W5_MARKETPLACE_ENABLED: true,
  };
  host = mountHost();
  patchTestEnvironment();
  seedSession();
});

afterEach(async () => {
  delete (globalThis as { __KUMIRO_ULTRA_FLAGS__?: Record<string, boolean> })
    .__KUMIRO_ULTRA_FLAGS__;
  clearSession();
  await act(async () => {
    host.root.unmount();
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("W5 Integrations & Marketplace UI", () => {
  it("manages chat connectors, enforces Figma read_only on tool connectors, and lists/creates public API webhooks", async () => {
    const chatConnectors: ChatConnectorRecord[] = [];
    const toolConnectors: ToolConnectorRecord[] = [];
    const webhooks: PublicWebhookRecord[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ID,
              name: "w5-integrations-room",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/employees")) {
        return makeJsonResponse({
          items: [{ id: EMP_ID, display_name: "Triage Agent", status: "active" }],
          next_cursor: null,
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);

      if (url.endsWith(`/rooms/${ROOM_ID}/chat-connectors`) && method === "GET") {
        return makeJsonResponse({ ok: true, connectors: chatConnectors });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/chat-connectors`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          employee_id: string;
          channel: ChatConnectorRecord["channel"];
          external_target_id: string;
          wake_policy: ChatConnectorRecord["wake_policy"];
          sender_allowlist?: string[];
        };
        const created: ChatConnectorRecord = {
          id: "chat_w5_01",
          org_id: ORG_ID,
          room_id: ROOM_ID,
          employee_id: body.employee_id,
          channel: body.channel,
          external_target_id: body.external_target_id,
          secret_hint: "****5678",
          wake_policy: body.wake_policy,
          sender_allowlist: body.sender_allowlist ?? [],
          status: "active",
          created_by: "usr_placeholder_w5_01",
          created_at: "2026-12-16T00:00:00Z",
          updated_at: "2026-12-16T00:00:00Z",
        };
        chatConnectors.unshift(created);
        return makeJsonResponse({ ok: true, connector: created }, 201);
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/chat-connectors/chat_w5_01`) && method === "DELETE") {
        chatConnectors.splice(0, chatConnectors.length);
        return makeJsonResponse({ ok: true });
      }

      if (url.endsWith(`/rooms/${ROOM_ID}/tool-connectors`) && method === "GET") {
        return makeJsonResponse({ ok: true, connectors: toolConnectors });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/tool-connectors`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          provider: ToolConnectorRecord["provider"];
          mode: ToolConnectorRecord["mode"];
          target_ref: string;
        };
        expect(body.provider).toBe("figma");
        expect(body.mode).toBe("read_only");
        const created: ToolConnectorRecord = {
          id: "tool_w5_figma_01",
          org_id: ORG_ID,
          room_id: ROOM_ID,
          provider: body.provider,
          mode: body.mode,
          target_ref: body.target_ref,
          secret_hint: "****figm",
          status: "active",
          created_by: "usr_placeholder_w5_01",
          created_at: "2026-12-16T00:00:00Z",
          updated_at: "2026-12-16T00:00:00Z",
        };
        toolConnectors.unshift(created);
        return makeJsonResponse({ ok: true, connector: created }, 201);
      }
      if (
        url.endsWith(`/rooms/${ROOM_ID}/tool-connectors/tool_w5_figma_01/sync`) &&
        method === "POST"
      ) {
        return makeJsonResponse({
          ok: true,
          delivery: {
            id: "deliv_01",
            org_id: ORG_ID,
            connector_id: "tool_w5_figma_01",
            direction: "inbound",
            event_type: "manual.sync",
            external_delivery_id: "ext_01",
            status: "synced",
            created_at: "2026-12-16T00:01:00Z",
          },
        });
      }

      if (url.includes("/v1/webhooks") && method === "GET") {
        return makeJsonResponse({ ok: true, webhooks });
      }
      if (url.includes("/v1/webhooks") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          name: string;
          target_url: string;
          events?: string[];
        };
        const created: PublicWebhookRecord = {
          id: "wh_w5_01",
          org_id: ORG_ID,
          name: body.name,
          target_url: body.target_url,
          secret_hint: "****wh01",
          events: body.events ?? ["room.message"],
          status: "active",
          created_by: "usr_placeholder_w5_01",
          created_at: "2026-12-16T00:00:00Z",
          updated_at: "2026-12-16T00:00:00Z",
        };
        webhooks.unshift(created);
        return makeJsonResponse(
          { ok: true, webhook: created, signing_secret: "placeholder-whsec-created-once" },
          201,
        );
      }

      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/integrations", fetchMock as unknown as typeof fetch);
    await flushUi();

    // 1. Create & delete chat connector (reject missing secret first, then succeed)
    await setControlValue(host.container, "w5-chat-target", "#eng-alerts");
    await setControlValue(host.container, "w5-chat-allowlist", "u_101, u_102");
    await submitFormByButtonTestId(host.container, "submit-chat-connector");
    await flushUi();
    expect(host.container.text()).not.toContain("#eng-alerts");

    await setControlValue(host.container, "w5-chat-secret", "placeholder-chat-sig-secret");
    await submitFormByButtonTestId(host.container, "submit-chat-connector");
    await flushUi();

    expect(host.container.text()).toContain("#eng-alerts");
    expect(host.container.text()).toContain("wake: allowlist");
    expect(host.container.text()).toContain("u_101");

    await clickNode(
      host.container,
      findByTestId(host.container, "delete-chat-connector-chat_w5_01"),
    );
    await flushUi();
    expect(host.container.text()).not.toContain("#eng-alerts");

    // 2. Switch to Tool Connectors, choose Figma -> locked read_only
    await clickNode(host.container, findByTestId(host.container, "w5-tab-tools"));
    await flushUi();

    await setControlValue(host.container, "w5-tool-provider", "figma", "change");
    await flushUi();
    expect(findByTestId(host.container, "figma-readonly-notice").text()).toContain("read-only");
    const modeSelect = findById(host.container, "w5-tool-mode");
    expect("disabled" in modeSelect.attributes).toBe(true);
    expect(modeSelect.options.some((opt) => opt.selected && opt.value === "read_only")).toBe(true);

    await setControlValue(host.container, "w5-tool-target", "figma-file-abc123");
    await submitFormByButtonTestId(host.container, "submit-tool-connector");
    await flushUi();
    expect(host.container.text()).toContain("figma-file-abc123");
    expect(host.container.text()).toContain("read_only");

    await clickNode(
      host.container,
      findByTestId(host.container, "sync-tool-connector-tool_w5_figma_01"),
    );
    await flushUi();
    expect(host.container.text()).toContain("synced");

    // 3. Switch to Public API & SDKs tab
    await clickNode(host.container, findByTestId(host.container, "w5-tab-api"));
    await flushUi();
    expect(findByTestId(host.container, "w5-openapi-url").text()).toContain("/v1/openapi.json");
    expect(host.container.text()).toContain("KumiroClient");

    await setControlValue(host.container, "w5-wh-name", "Room Event Hook");
    await setControlValue(host.container, "w5-wh-url", "https://hooks.kumiro.example/v1");
    await submitFormByButtonTestId(host.container, "submit-public-webhook");
    await flushUi();
    expect(host.container.text()).toContain("Room Event Hook");
    expect(host.container.text()).toContain("https://hooks.kumiro.example/v1");
    expect(findByTestId(host.container, "w5-webhook-created-secret").text()).toContain(
      "placeholder-whsec-created-once",
    );
  });

  it("renders $0 Free Marketplace listings without revshare UI, submits, moderates, installs, and reviews", async () => {
    const listings: MarketplaceListingRecord[] = [
      {
        id: "mkt_existing_01",
        publisher_org_id: ORG_ID,
        publisher_user_id: "usr_placeholder_w5_01",
        slug: "spec-reviewer-pack",
        kind: "pack",
        name: "Spec Reviewer Pack",
        summary: "Structured PR & spec audit workflow.",
        version: "1.0.0",
        moderation_status: "approved",
        price_cents: 0,
        install_count: 12,
        rating_avg: 4.5,
        rating_count: 2,
        created_at: "2026-12-16T00:00:00Z",
        updated_at: "2026-12-16T00:00:00Z",
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ID,
              name: "w5-marketplace-room",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);

      const parsedUrl = new URL(url, "https://api.kumiro.example");
      if (parsedUrl.pathname.endsWith(`/orgs/${ORG_ID}/marketplace/listings`) && method === "GET") {
        return makeJsonResponse({ ok: true, listings });
      }
      if (
        parsedUrl.pathname.endsWith(`/orgs/${ORG_ID}/marketplace/listings`) &&
        method === "POST"
      ) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          slug: string;
          kind: MarketplaceListingRecord["kind"];
          name: string;
          summary: string;
          version: string;
        };
        const created: MarketplaceListingRecord = {
          id: "mkt_new_02",
          publisher_org_id: ORG_ID,
          publisher_user_id: "usr_placeholder_w5_01",
          slug: body.slug,
          kind: body.kind,
          name: body.name,
          summary: body.summary,
          version: body.version,
          moderation_status: "pending",
          price_cents: 0,
          install_count: 0,
          rating_avg: 0,
          rating_count: 0,
          created_at: "2026-12-16T00:00:00Z",
          updated_at: "2026-12-16T00:00:00Z",
        };
        listings.unshift(created);
        return makeJsonResponse({ ok: true, listing: created }, 201);
      }
      if (url.endsWith("/marketplace/listings/mkt_new_02/moderate") && method === "POST") {
        const target = listings.find((l) => l.id === "mkt_new_02")!;
        target.moderation_status = "approved";
        return makeJsonResponse({ ok: true, listing: target });
      }
      if (url.endsWith("/marketplace/listings/mkt_new_02/install") && method === "POST") {
        const target = listings.find((l) => l.id === "mkt_new_02")!;
        target.install_count += 1;
        return makeJsonResponse({
          ok: true,
          install: {
            id: "inst_mkt_01",
            listing_id: "mkt_new_02",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            installed_by: "usr_placeholder_w5_01",
            charged_cents: 0,
            status: "active",
            installed_at: "2026-12-16T00:00:00Z",
          },
          listing: target,
        });
      }
      if (url.endsWith("/marketplace/listings/mkt_new_02/reviews") && method === "POST") {
        const target = listings.find((l) => l.id === "mkt_new_02")!;
        target.rating_avg = 5;
        target.rating_count = 1;
        return makeJsonResponse({
          ok: true,
          review: {
            id: "rev_01",
            listing_id: "mkt_new_02",
            reviewer_org_id: ORG_ID,
            reviewer_user_id: "usr_placeholder_w5_01",
            rating: 5,
            comment: "Great agent",
            created_at: "2026-12-16T00:00:00Z",
            updated_at: "2026-12-16T00:00:00Z",
          },
          // Simulate partial server listing projection to verify UI preserves card fields.
          listing: { id: "mkt_new_02", rating_avg: 5, rating_count: 1 },
        });
      }

      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/marketplace", fetchMock as unknown as typeof fetch);
    await flushUi();

    expect(host.container.text()).toContain("Spec Reviewer Pack");
    expect(host.container.text()).toContain("$0 Free");
    expect(host.container.text().toLowerCase()).not.toContain("revshare");

    // Submit new listing
    await clickNode(host.container, findByTestId(host.container, "open-submit-listing"));
    await flushUi();
    await setControlValue(host.container, "w5-mkt-name", "Triage Helper");
    await setControlValue(host.container, "w5-mkt-slug", "triage-helper");
    await setControlValue(host.container, "w5-mkt-summary", "Routes incoming issues.");
    await submitFormByButtonTestId(host.container, "submit-marketplace-listing");
    await flushUi();

    expect(host.container.text()).toContain("Triage Helper");
    expect(host.container.text()).toContain("pending");

    // Moderate -> approved
    await clickNode(host.container, findByTestId(host.container, "approve-listing-mkt_new_02"));
    await flushUi();
    expect(findByTestId(host.container, "install-listing-mkt_new_02")).toBeDefined();

    // Install -> Installed
    await clickNode(host.container, findByTestId(host.container, "install-listing-mkt_new_02"));
    await flushUi();
    expect(findByTestId(host.container, "install-listing-mkt_new_02").text()).toContain(
      "Installed",
    );

    // Submit Review
    await clickNode(host.container, findByTestId(host.container, "open-review-mkt_new_02"));
    await flushUi();
    await setControlValue(host.container, "w5-rev-comment-mkt_new_02", "Great agent");
    await submitFormByButtonTestId(host.container, "submit-review-mkt_new_02");
    await flushUi();
    expect(host.container.text()).toContain("5.0 (1)");
    expect(host.container.text()).toContain("Triage Helper");
  });

  it("keeps /app/marketplace hidden from the 7-item sidebar while exposing core /app/integrations", async () => {
    delete (globalThis as { __KUMIRO_ULTRA_FLAGS__?: Record<string, boolean> })
      .__KUMIRO_ULTRA_FLAGS__;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({ items: [], next_cursor: null });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      return makeJsonResponse({});
    });

    await renderInConsole("/app/overview", fetchMock as unknown as typeof fetch);
    await flushUi();

    const marketplaceLinks = host.container
      .all()
      .filter((node) => node.tagName === "a" && node.attributes.href === "/app/marketplace");
    expect(marketplaceLinks).toHaveLength(0);
    expect(host.container.text()).not.toContain("Marketplace");
    const integrationLinks = host.container
      .all()
      .filter((node) => node.tagName === "a" && node.attributes.href === "/app/integrations");
    expect(integrationLinks.length).toBeGreaterThanOrEqual(1);
  });

  it("isolates featureDisabled per tab and only treats 404 FEATURE_DISABLED as feature-disabled", async () => {
    expect(
      isW5FeatureDisabledError(new ApiError(404, "FEATURE_DISABLED", "Feature disabled")),
    ).toBe(true);
    expect(isW5FeatureDisabledError(new ApiError(404, "NOT_FOUND", "Resource not found"))).toBe(
      false,
    );
    expect(isW5FeatureDisabledError(new ApiError(500, "INTERNAL", "Server error"))).toBe(false);

    let webhooksMode: "disabled" | "not_found" = "disabled";

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ID,
              name: "w5-tab-isolation-room",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/employees")) {
        return makeJsonResponse({
          items: [{ id: EMP_ID, display_name: "Triage Agent", status: "active" }],
          next_cursor: null,
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      if (url.endsWith(`/rooms/${ROOM_ID}/chat-connectors`) && method === "GET") {
        return makeJsonResponse({ ok: true, connectors: [] });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/tool-connectors`) && method === "GET") {
        return makeJsonResponse({ ok: true, connectors: [] });
      }
      if (url.includes("/v1/webhooks") && method === "GET") {
        if (webhooksMode === "disabled") {
          return makeJsonResponse(
            { error: { code: "FEATURE_DISABLED", message: "Public API disabled" } },
            404,
          );
        }
        return makeJsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/integrations", fetchMock as unknown as typeof fetch);
    await flushUi();

    // Chat tab starts clean (no disabled banner)
    expect(queryByTestId(host.container, "w5-feature-disabled-banner")).toBeNull();

    // Switch to Public API tab -> receives 404 FEATURE_DISABLED -> shows banner on API tab
    await clickNode(host.container, findByTestId(host.container, "w5-tab-api"));
    await flushUi();
    expect(queryByTestId(host.container, "w5-feature-disabled-banner")).not.toBeNull();

    // Switch back to Chat and Tools tabs -> banner MUST NOT leak onto Chat or Tools tabs
    await clickNode(host.container, findByTestId(host.container, "w5-tab-chat"));
    await flushUi();
    expect(queryByTestId(host.container, "w5-feature-disabled-banner")).toBeNull();

    await clickNode(host.container, findByTestId(host.container, "w5-tab-tools"));
    await flushUi();
    expect(queryByTestId(host.container, "w5-feature-disabled-banner")).toBeNull();

    // Now return 404 NOT_FOUND on /v1/webhooks -> must NOT trigger feature-disabled banner
    webhooksMode = "not_found";
    await clickNode(host.container, findByTestId(host.container, "w5-tab-api"));
    await flushUi();
    expect(queryByTestId(host.container, "w5-feature-disabled-banner")).toBeNull();
  });

  it("filters chat agents to active room snapshot members, wires optional outbound_token, displays inbound_url, and deduplicates upserts by id", async () => {
    const EMP_OUTSIDE = "emp_placeholder_outside";
    const EMP_IN_ROOM = "emp_placeholder_in_room";
    const EMP_SUSPENDED = "emp_placeholder_suspended";
    const postedChatBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ID,
              name: "w5-room-filter",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/employees")) {
        return makeJsonResponse({
          items: [
            { id: EMP_OUTSIDE, display_name: "Outside Agent", status: "active" },
            { id: EMP_IN_ROOM, display_name: "Room Member Agent", status: "active" },
            { id: EMP_SUSPENDED, display_name: "Suspended Agent", status: "suspended" },
          ],
          next_cursor: null,
        });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/snapshot`) && method === "GET") {
        return makeJsonResponse({
          room_id: ROOM_ID,
          members: [
            { employee_id: EMP_IN_ROOM, status: "active" },
            { employee_id: EMP_SUSPENDED, status: "active" },
          ],
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      if (url.endsWith(`/rooms/${ROOM_ID}/chat-connectors`) && method === "GET") {
        return makeJsonResponse({ ok: true, connectors: [] });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/tool-connectors`) && method === "GET") {
        return makeJsonResponse({ ok: true, connectors: [] });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/chat-connectors`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedChatBodies.push(body);
        const upserted: ChatConnectorRecord = {
          id: "chat_upsert_same_id",
          org_id: ORG_ID,
          room_id: ROOM_ID,
          employee_id: String(body.employee_id),
          channel: (body.channel as ChatConnectorRecord["channel"]) ?? "slack",
          external_target_id: String(body.external_target_id),
          secret_hint: "****9999",
          inbound_url:
            "https://api.kumiro.example/v1/connectors/chat/slack/chat_upsert_same_id/inbound",
          wake_policy: (body.wake_policy as ChatConnectorRecord["wake_policy"]) ?? "allowlist",
          sender_allowlist: [],
          status: "active",
          created_by: "usr_placeholder_w5_01",
          created_at: "2026-12-16T00:00:00Z",
          updated_at: "2026-12-16T00:00:00Z",
        };
        return makeJsonResponse({ ok: true, connector: upserted }, 201);
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/integrations", fetchMock as unknown as typeof fetch);
    await flushUi();
    await flushUi();

    // Verify #w5-chat-agent only lists active room members (EMP_IN_ROOM)
    const agentSelect = findById(host.container, "w5-chat-agent");
    const optionValues = agentSelect.options.map((opt) => opt.attributes.value);
    expect(optionValues).toEqual([EMP_IN_ROOM]);

    // Reject short outbound_token (< 8 chars) when non-empty
    await setControlValue(host.container, "w5-chat-target", "#ops-bridge");
    await setControlValue(host.container, "w5-chat-secret", "placeholder-chat-sig-secret");
    await setControlValue(host.container, "w5-chat-outbound-token", "placeholder".slice(0, 5));
    await submitFormByButtonTestId(host.container, "submit-chat-connector");
    await flushUi();
    expect(postedChatBodies).toHaveLength(0);

    // Succeed with valid outbound_token
    await setControlValue(
      host.container,
      "w5-chat-outbound-token",
      "placeholder-outbound-bot-token",
    );
    await submitFormByButtonTestId(host.container, "submit-chat-connector");
    await flushUi();

    expect(postedChatBodies).toHaveLength(1);
    expect(postedChatBodies[0]?.employee_id).toBe(EMP_IN_ROOM);
    expect(postedChatBodies[0]?.outbound_token).toBe("placeholder-outbound-bot-token");

    // Verify inbound_url and copy button render on chat connector card
    expect(
      findByTestId(host.container, "chat-connector-inbound-url-chat_upsert_same_id").text(),
    ).toContain("/v1/connectors/chat/slack/chat_upsert_same_id/inbound");
    await clickNode(
      host.container,
      findByTestId(host.container, "copy-chat-inbound-url-chat_upsert_same_id"),
    );
    await flushUi();

    // Upsert again returning same connector id with updated wake_policy -> must deduplicate!
    await setControlValue(host.container, "w5-chat-target", "#ops-bridge-v2");
    await setControlValue(host.container, "w5-chat-wake", "all_mentions", "change");
    await setControlValue(host.container, "w5-chat-secret", "placeholder-chat-sig-secret-2");
    await submitFormByButtonTestId(host.container, "submit-chat-connector");
    await flushUi();

    expect(postedChatBodies).toHaveLength(2);
    expect(postedChatBodies[1]?.wake_policy).toBe("all_mentions");
    const matchingCards = host.container
      .all()
      .filter(
        (node) => node.attributes["data-testid"] === "chat-connector-card-chat_upsert_same_id",
      );
    expect(matchingCards).toHaveLength(1);
    expect(matchingCards[0]?.text()).toContain("wake: all_mentions");
  });

  it("validates optional tool & webhook secrets, deletes tool connectors, and tests & deletes public webhooks", async () => {
    let toolPostCount = 0;
    let toolDeleted = false;
    let whPostCount = 0;
    let whTested = false;
    let whDeleted = false;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ID,
              name: "w5-actions-room",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/employees")) {
        return makeJsonResponse({
          items: [{ id: EMP_ID, display_name: "Triage Agent", status: "active" }],
          next_cursor: null,
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      if (url.endsWith(`/rooms/${ROOM_ID}/chat-connectors`) && method === "GET") {
        return makeJsonResponse({ ok: true, connectors: [] });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/tool-connectors`) && method === "GET") {
        return makeJsonResponse({ ok: true, connectors: [] });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/tool-connectors`) && method === "POST") {
        toolPostCount += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(body.signing_secret).toBeUndefined();
        return makeJsonResponse(
          {
            ok: true,
            connector: {
              id: "tool_auto_01",
              org_id: ORG_ID,
              room_id: ROOM_ID,
              provider: "github",
              mode: "read_write",
              target_ref: String(body.target_ref),
              secret_hint: "****auto",
              inbound_url:
                "https://api.kumiro.example/v1/connectors/tools/github/tool_auto_01/inbound",
              status: "active",
              created_by: "usr_placeholder_w5_01",
              created_at: "2026-12-16T00:00:00Z",
              updated_at: "2026-12-16T00:00:00Z",
            },
          },
          201,
        );
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/tool-connectors/tool_auto_01`) && method === "DELETE") {
        toolDeleted = true;
        return makeJsonResponse({ ok: true, deleted: true });
      }

      const parsedUrl = new URL(url, "https://api.kumiro.example");
      if (parsedUrl.pathname === "/v1/webhooks" && method === "GET") {
        return makeJsonResponse({ ok: true, webhooks: [] });
      }
      if (parsedUrl.pathname === "/v1/webhooks" && method === "POST") {
        whPostCount += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(body.signing_secret).toBeUndefined();
        return makeJsonResponse(
          {
            ok: true,
            webhook: {
              id: "whk_auto_01",
              org_id: ORG_ID,
              name: String(body.name),
              target_url: String(body.target_url),
              secret_hint: "****whau",
              events: ["room.message"],
              status: "active",
              created_by: "usr_placeholder_w5_01",
              created_at: "2026-12-16T00:00:00Z",
              updated_at: "2026-12-16T00:00:00Z",
            },
            signing_secret: "placeholder-whsec-auto-generated",
          },
          201,
        );
      }
      if (parsedUrl.pathname === "/v1/webhooks/whk_auto_01/test" && method === "POST") {
        whTested = true;
        return makeJsonResponse({
          ok: true,
          delivered: true,
          webhook_id: "whk_auto_01",
          status_code: 200,
        });
      }
      if (parsedUrl.pathname === "/v1/webhooks/whk_auto_01" && method === "DELETE") {
        expect(parsedUrl.searchParams.get("org_id")).toBe(ORG_ID);
        whDeleted = true;
        return makeJsonResponse({ ok: true, deleted: true });
      }

      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/integrations", fetchMock as unknown as typeof fetch);
    await flushUi();

    // 1. Tool Connectors: short secret (< 8 chars) rejected; empty secret auto-generates cleanly; inbound_url + delete work
    await clickNode(host.container, findByTestId(host.container, "w5-tab-tools"));
    await flushUi();

    await setControlValue(host.container, "w5-tool-target", "kumiro/repo-alpha");
    await setControlValue(host.container, "w5-tool-secret", "placeholder".slice(0, 6));
    await submitFormByButtonTestId(host.container, "submit-tool-connector");
    await flushUi();
    expect(toolPostCount).toBe(0);

    await setControlValue(host.container, "w5-tool-secret", "");
    await submitFormByButtonTestId(host.container, "submit-tool-connector");
    await flushUi();
    expect(toolPostCount).toBe(1);
    expect(
      findByTestId(host.container, "tool-connector-inbound-url-tool_auto_01").text(),
    ).toContain("/v1/connectors/tools/github/tool_auto_01/inbound");

    await clickNode(
      host.container,
      findByTestId(host.container, "delete-tool-connector-tool_auto_01"),
    );
    await flushUi();
    expect(toolDeleted).toBe(true);
    expect(queryByTestId(host.container, "tool-connector-card-tool_auto_01")).toBeNull();

    // 2. Public Webhooks: short secret (< 16 chars) rejected; empty secret auto-generates; test & delete work
    await clickNode(host.container, findByTestId(host.container, "w5-tab-api"));
    await flushUi();

    await setControlValue(host.container, "w5-wh-name", "Auto Secret Hook");
    await setControlValue(host.container, "w5-wh-url", "https://hooks.kumiro.example/auto");
    await setControlValue(host.container, "w5-wh-secret", "placeholder-12");
    await submitFormByButtonTestId(host.container, "submit-public-webhook");
    await flushUi();
    expect(whPostCount).toBe(0);

    await setControlValue(host.container, "w5-wh-secret", "");
    await submitFormByButtonTestId(host.container, "submit-public-webhook");
    await flushUi();
    expect(whPostCount).toBe(1);
    expect(queryByTestId(host.container, "public-webhook-card-whk_auto_01")).not.toBeNull();

    await clickNode(
      host.container,
      findByTestId(host.container, "test-public-webhook-whk_auto_01"),
    );
    await flushUi();
    expect(whTested).toBe(true);
    expect(findByTestId(host.container, "public-webhook-card-whk_auto_01").text()).toContain(
      "delivered",
    );

    await clickNode(
      host.container,
      findByTestId(host.container, "delete-public-webhook-whk_auto_01"),
    );
    await flushUi();
    expect(whDeleted).toBe(true);
    expect(queryByTestId(host.container, "public-webhook-card-whk_auto_01")).toBeNull();
  });

  it("hides Approve/Reject when can_moderate is false, hydrates per-room installed_listing_ids, sends server filters, and populates valid pack manifest JSON", async () => {
    const ROOM_ID_2 = "room_placeholder_w5_02";
    const observedQueries: string[] = [];

    const allListings: MarketplaceListingRecord[] = [
      {
        id: "mkt_approved_01",
        publisher_org_id: ORG_ID,
        publisher_user_id: "usr_placeholder_w5_01",
        slug: "ops-triage-pack",
        kind: "pack",
        name: "Ops Triage Pack",
        summary: "Structured incident triage pack.",
        version: "1.0.0",
        moderation_status: "approved",
        price_cents: 0,
        install_count: 5,
        rating_avg: 4.9,
        rating_count: 3,
        created_at: "2026-12-16T00:00:00Z",
        updated_at: "2026-12-16T00:00:00Z",
      },
      {
        id: "mkt_pending_02",
        publisher_org_id: ORG_ID,
        publisher_user_id: "usr_placeholder_w5_01",
        slug: "pending-agent-draft",
        kind: "agent",
        name: "Pending Agent Draft",
        summary: "Awaiting moderator review.",
        version: "1.0.0",
        moderation_status: "pending",
        price_cents: 0,
        install_count: 0,
        rating_avg: 0,
        rating_count: 0,
        created_at: "2026-12-16T00:00:00Z",
        updated_at: "2026-12-16T00:00:00Z",
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ID,
              name: "room-one",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00Z",
            },
            {
              id: ROOM_ID_2,
              name: "room-two",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);

      const parsedUrl = new URL(url, "https://api.kumiro.example");
      if (parsedUrl.pathname.endsWith(`/orgs/${ORG_ID}/marketplace/listings`) && method === "GET") {
        observedQueries.push(parsedUrl.search);
        const roomParam = parsedUrl.searchParams.get("room_id");
        const kindParam = parsedUrl.searchParams.get("kind");
        const statusParam = parsedUrl.searchParams.get("status");
        const filtered = allListings.filter((item) => {
          if (kindParam && item.kind !== kindParam) return false;
          if (statusParam && item.moderation_status !== statusParam) return false;
          return true;
        });
        return makeJsonResponse({
          ok: true,
          listings: filtered,
          can_moderate: false,
          installed_listing_ids: roomParam === ROOM_ID ? ["mkt_approved_01"] : undefined,
        });
      }
      if (url.endsWith("/marketplace/listings/mkt_approved_01/install") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { room_id?: string };
        expect(body.room_id).toBe(ROOM_ID_2);
        return makeJsonResponse({
          ok: true,
          install: {
            id: "inst_room2_01",
            listing_id: "mkt_approved_01",
            org_id: ORG_ID,
            room_id: ROOM_ID_2,
            installed_by: "usr_placeholder_w5_01",
            charged_cents: 0,
            status: "active",
            installed_at: "2026-12-16T00:00:00Z",
          },
        });
      }

      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/marketplace", fetchMock as unknown as typeof fetch);
    await flushUi();
    await flushUi();

    // 1. Non-moderator (can_moderate: false) MUST NOT see Approve or Reject buttons on pending listings
    expect(queryByTestId(host.container, "marketplace-card-mkt_pending_02")).not.toBeNull();
    expect(queryByTestId(host.container, "approve-listing-mkt_pending_02")).toBeNull();
    expect(queryByTestId(host.container, "reject-listing-mkt_pending_02")).toBeNull();

    // 2. ROOM_ID hydrated from installed_listing_ids -> mkt_approved_01 shows "Installed" & disabled
    const room1InstallBtn = findByTestId(host.container, "install-listing-mkt_approved_01");
    expect(room1InstallBtn.text()).toContain("Installed");
    expect("disabled" in room1InstallBtn.attributes).toBe(true);

    // 3. Switch #w5-mkt-room-select to ROOM_ID_2 -> re-fetches with room_id=ROOM_ID_2 and shows "Install" (not installed in room 2)
    await setControlValue(host.container, "w5-mkt-room-select", ROOM_ID_2, "change");
    await flushUi();
    await flushUi();

    const room2InstallBtn = findByTestId(host.container, "install-listing-mkt_approved_01");
    expect(room2InstallBtn.text()).toBe("Install");
    expect("disabled" in room2InstallBtn.attributes).toBe(false);
    expect(observedQueries.some((q) => q.includes(`room_id=${ROOM_ID_2}`))).toBe(true);

    // Install into ROOM_ID_2 -> marks ROOM_ID_2 installed while Workspace default ("") remains uninstalled
    await clickNode(host.container, room2InstallBtn);
    await flushUi();
    expect(findByTestId(host.container, "install-listing-mkt_approved_01").text()).toContain(
      "Installed",
    );

    await setControlValue(host.container, "w5-mkt-room-select", "", "change");
    await flushUi();
    await flushUi();
    expect(findByTestId(host.container, "install-listing-mkt_approved_01").text()).toBe("Install");

    await setControlValue(host.container, "w5-mkt-room-select", ROOM_ID_2, "change");
    await flushUi();
    await flushUi();
    expect(findByTestId(host.container, "install-listing-mkt_approved_01").text()).toContain(
      "Installed",
    );

    // 4. Server-side kind & status filters sent as query params
    await host.container.click("pack");
    await flushUi();
    await setControlValue(host.container, "w5-mkt-status-filter", "approved", "change");
    await flushUi();

    const latestQuery = observedQueries[observedQueries.length - 1] ?? "";
    expect(latestQuery).toContain("kind=pack");
    expect(latestQuery).toContain("status=approved");
    expect(latestQuery).toContain(`room_id=${ROOM_ID_2}`);

    // 5. Open submit modal & switch #w5-mkt-kind from "agent" -> "pack" -> populates valid IndustryPackManifest JSON
    await clickNode(host.container, findByTestId(host.container, "open-submit-listing"));
    await flushUi();

    const manifestTextareaBefore = findById(host.container, "w5-mkt-manifest");
    const initialText = readControlText(manifestTextareaBefore);
    expect(initialText.trim()).toBe(SAMPLE_AGENT_MANIFEST_JSON.trim());

    await setControlValue(host.container, "w5-mkt-kind", "pack", "change");
    await flushUi();

    const manifestTextareaPack = findById(host.container, "w5-mkt-manifest");
    const packText = readControlText(manifestTextareaPack);
    expect(packText.trim()).toBe(SAMPLE_PACK_MANIFEST_JSON.trim());

    const parsedPack = JSON.parse(packText) as {
      schema_version: string;
      id: string;
      name: string;
      tagline: string;
      version: string;
      category: string;
      summary: string;
      room_template: { slug: string; default_name: string; brief: string; default_view: string };
      suggested_roles: Array<{
        role_id: string;
        label: string;
        instructions: string;
        recommended_clients: string[];
      }>;
      tools: string[];
      workflow_steps: Array<{
        id: string;
        title: string;
        owner_role: string;
        output_kind: string;
        sample_output: string;
      }>;
      approval_gates: Array<{
        step_id: string;
        action_kind: string;
        requires_human_approval: boolean;
      }>;
      artifact_templates: unknown[];
      docs_md: string;
      starter_prompts: string[];
    };

    expect(parsedPack.schema_version).toBe("1.0");
    expect(parsedPack.version).toBe("1.0.0");
    expect(parsedPack.category).toBe("itops");
    expect(parsedPack.room_template.slug).toBeTruthy();
    expect(parsedPack.suggested_roles.length).toBeGreaterThan(0);
    expect(parsedPack.workflow_steps.length).toBeGreaterThan(0);
    expect(parsedPack.approval_gates.length).toBeGreaterThan(0);
    expect(Array.isArray(parsedPack.artifact_templates)).toBe(true);
    expect(parsedPack.starter_prompts.length).toBeGreaterThan(0);

    const roleIds = new Set(parsedPack.suggested_roles.map((r) => r.role_id));
    const stepIds = new Set(parsedPack.workflow_steps.map((s) => s.id));
    for (const step of parsedPack.workflow_steps) {
      expect(roleIds.has(step.owner_role)).toBe(true);
    }
    for (const gate of parsedPack.approval_gates) {
      expect(stepIds.has(gate.step_id)).toBe(true);
    }

    // Switching back to "agent" while unmodified restores SAMPLE_AGENT_MANIFEST_JSON
    await setControlValue(host.container, "w5-mkt-kind", "agent", "change");
    await flushUi();
    const restoredText = readControlText(findById(host.container, "w5-mkt-manifest"));
    expect(restoredText.trim()).toBe(SAMPLE_AGENT_MANIFEST_JSON.trim());

    // User-modified manifest is preserved when toggling kind
    const customManifest = JSON.stringify({ instructions: "Custom edited agent instructions." });
    await setControlValue(host.container, "w5-mkt-manifest", customManifest);
    await setControlValue(host.container, "w5-mkt-kind", "pack", "change");
    await flushUi();
    expect(readControlText(findById(host.container, "w5-mkt-manifest"))).toBe(customManifest);
  });
});
