import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import type {
  ChatConnectorRecord,
  MarketplaceListingRecord,
  PublicWebhookRecord,
  ToolConnectorRecord,
} from "../api/w5";
import { ConsoleLayout } from "../console/ConsoleLayout";
import W5IntegrationsPage from "../console/W5IntegrationsPage";
import W5MarketplacePage from "../console/W5MarketplacePage";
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

function findByTestId(container: Host, testId: string): Host {
  const el = container.all().find((node) => node.attributes["data-testid"] === testId);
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

async function setControlValue(container: Host, id: string, value: string, eventName = "input") {
  const el = findById(container, id);
  el.setAttribute("value", value);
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

      if (url.endsWith(`/orgs/${ORG_ID}/marketplace/listings`) && method === "GET") {
        return makeJsonResponse({ ok: true, listings });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/marketplace/listings`) && method === "POST") {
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

  it("hides /app/integrations and /app/marketplace nav links when W5 flags are default-OFF", async () => {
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

    const w5NavLinks = host.container
      .all()
      .filter(
        (node) =>
          node.tagName === "a" &&
          (node.attributes.href === "/app/integrations" ||
            node.attributes.href === "/app/marketplace"),
      );
    expect(w5NavLinks).toHaveLength(0);
    expect(host.container.text()).not.toContain("Integrations");
    expect(host.container.text()).not.toContain("Marketplace");
  });
});
