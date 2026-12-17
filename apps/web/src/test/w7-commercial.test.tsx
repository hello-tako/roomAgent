import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { ConsoleLayout } from "../console/ConsoleLayout";
import W7CommercialPage from "../console/W7CommercialPage";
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

const ORG_ID = "org_placeholder_w7_01";
const ROOM_ID = "room_placeholder_w7_01";
const USER_ID = "usr_placeholder_w7_01";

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
  if (!Object.getOwnPropertyDescriptor(proto, "nodeValue")) {
    Object.defineProperty(proto, "nodeValue", {
      configurable: true,
      get(this: Host) {
        return this.textContent;
      },
      set(this: Host, val: unknown) {
        this.textContent = val == null ? "" : String(val);
      },
    });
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
    clipboard: { writeText: vi.fn(async () => undefined) },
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
    token: "placeholder-w7-token",
    expiresAt: "2099-01-01T00:00:00Z",
    user: {
      id: USER_ID,
      display_name: "Placeholder Lead",
      email: "placeholder-lead@kumiro.example",
      provider: "github",
    },
    workspaces: [
      {
        id: ORG_ID,
        name: "Placeholder W7 Workspace",
        slug: "placeholder-w7-workspace",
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
  if (el.tagName === "select") {
    el.value = value;
  } else {
    el.setAttribute("value", value);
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

async function confirmPendingDialog(container: Host, requireText?: string) {
  const dialog = findByTestId(container, "confirm-dialog");
  expect(dialog.attributes.role).toBe("alertdialog");
  if (requireText) {
    const input = findByTestId(container, "confirm-dialog-input");
    expect(findByTestId(container, "confirm-dialog-confirm").attributes).toHaveProperty("disabled");
    input.setAttribute("value", requireText);
    const ev = new Event("input", { bubbles: true });
    Object.defineProperty(ev, "target", { value: input });
    await act(async () => {
      container.dispatchEvent(ev);
    });
  }
  await clickNode(container, findByTestId(container, "confirm-dialog-confirm"));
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
                    <Route path="commercial" element={<W7CommercialPage />} />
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
    W7_BILLING_V2_ENABLED: true,
    W7_TEAM_RBAC_V2_ENABLED: true,
    W7_ENTERPRISE_ENABLED: true,
    W7_REFERRALS_ENABLED: true,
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

describe("W7 Commercial Console UI", () => {
  it("renders usage meters, disabled_off overage notice, Dodo Billing V2 lifecycle actions, and invoices", async () => {
    let subscription = {
      org_id: ORG_ID,
      dodo_subscription_id: "sub_placeholder_01",
      plan_code: "free",
      billing_interval: "monthly",
      seat_quantity: 1,
      status: "free",
      dunning_attempt: 0,
      cancel_at_period_end: false,
    };
    const invoices = [
      {
        id: "inv_row_1",
        org_id: ORG_ID,
        dodo_invoice_id: "dodo_inv_01",
        plan_code: "pro",
        billing_interval: "monthly",
        seat_quantity: 1,
        amount_cents: 800,
        currency: "USD",
        status: "paid",
        reason: "subscription",
        refunded_cents: 0,
        created_at: "2026-12-15T00:00:00Z",
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes(`/orgs/${ORG_ID}/rooms`)) {
        return makeJsonResponse({
          items: [{ id: ROOM_ID, name: "general", status: "active" }],
          next_cursor: null,
        });
      }
      if (url.includes(`/orgs/${ORG_ID}/notifications`)) {
        return makeJsonResponse([]);
      }
      if (url.includes(`/orgs/${ORG_ID}/metering`)) {
        return makeJsonResponse({
          period_ym: "2026-12",
          usage: {
            agent_messages: 420,
            tasks_completed: 18,
            runner_minutes: 36,
            storage_bytes: 204800,
            packs_installed: 2,
            integrations_active: 3,
          },
          quotas: {
            agent_messages: 1000,
            tasks_completed: 100,
            runner_minutes: 120,
            storage_bytes: 1048576,
            packs_installed: 5,
            integrations_active: 5,
          },
          overage: {
            billed_status: "disabled_off",
            overage_enabled: false,
          },
        });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/billing/v2`) && method === "GET") {
        return makeJsonResponse({ subscription, invoices });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/billing/v2/trial`) && method === "POST") {
        subscription = { ...subscription, plan_code: "pro", status: "trialing" };
        return makeJsonResponse({ subscription, invoices });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/billing/v2/subscription`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        subscription = {
          ...subscription,
          plan_code: String(body.plan_code ?? "team"),
          billing_interval: String(body.billing_interval ?? "yearly"),
          seat_quantity: Number(body.seat_quantity ?? 3),
          status: "active",
        };
        return makeJsonResponse({ subscription, invoices });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/billing/v2/cancel`) && method === "POST") {
        subscription = { ...subscription, cancel_at_period_end: true };
        return makeJsonResponse({ subscription });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/billing/v2/refund`) && method === "POST") {
        subscription = { ...subscription, status: "refunded" };
        return makeJsonResponse({
          subscription,
          invoice: { ...invoices[0], status: "refunded", refunded_cents: 800 },
        });
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/commercial", fetchMock as unknown as typeof fetch);
    await flushUi();

    const text = host.container.text();
    expect(text).toContain("disabled_off");
    expect(text).toContain("Pro $8/mo or $80/yr");
    expect(text).toContain("Team $20/seat/mo or $200/seat/yr");
    expect(text).toContain("dodo_inv_01");
    expect(text).toContain("$8.00 USD");
    expect(findByTestId(host.container, "w7-meter-agent_messages").text()).toContain("420");
    expect(findByTestId(host.container, "w7-meter-integrations_active").text()).toContain("3");

    await clickNode(host.container, findByTestId(host.container, "w7-start-trial-btn"));
    await flushUi();
    expect(findByTestId(host.container, "w7-billing-status-card").text()).toContain("trialing");

    await setControlValue(host.container, "w7-plan-select", "team", "change");
    await setControlValue(host.container, "w7-interval-select", "yearly", "change");
    await setControlValue(host.container, "w7-seats-input", "3", "input");
    await submitFormByButtonTestId(host.container, "w7-change-plan-btn");
    await confirmPendingDialog(host.container);
    await flushUi();
    expect(findByTestId(host.container, "w7-billing-status-card").text()).toContain("team");

    await clickNode(host.container, findByTestId(host.container, "w7-refund-btn"));
    await confirmPendingDialog(host.container, "REFUND");
    await flushUi();
    expect(findByTestId(host.container, "w7-billing-status-card").text()).toContain("refunded");
  });

  it("manages 5-role RBAC bindings, groups, 2-step ownership transfer, enterprise controls, and recorded-only referrals", async () => {
    const bindings = [
      {
        id: "rb_1",
        org_id: ORG_ID,
        user_id: USER_ID,
        role: "owner",
        room_scope: [] as string[],
        granted_by: USER_ID,
        status: "active",
        created_at: "2026-12-15T00:00:00Z",
        updated_at: "2026-12-15T00:00:00Z",
      },
    ];
    const groups: Array<Record<string, unknown>> = [];
    const transfers: Array<Record<string, unknown>> = [];
    const scimTokens: Array<Record<string, unknown>> = [];
    const auditExports: Array<Record<string, unknown>> = [];
    const referralCodes: Array<Record<string, unknown>> = [];
    const attributions = [
      {
        id: "attr_1",
        code: "KUMIRO-PLACEHOLDER",
        referred_org_id: "org_placeholder_ref_02",
        stage: "paid",
        reward_note: "Pending policy",
        payout_status: "recorded_only",
        created_at: "2026-12-15T00:00:00Z",
        updated_at: "2026-12-15T00:00:00Z",
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes(`/orgs/${ORG_ID}/rooms`)) {
        return makeJsonResponse({
          items: [{ id: ROOM_ID, name: "general", status: "active" }],
          next_cursor: null,
        });
      }
      if (url.includes(`/orgs/${ORG_ID}/notifications`)) {
        return makeJsonResponse([]);
      }
      if (url.includes(`/orgs/${ORG_ID}/metering`)) {
        return makeJsonResponse({
          period_ym: "2026-12",
          overage: { billed_status: "disabled_off" },
        });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/billing/v2`)) {
        return makeJsonResponse({
          subscription: { org_id: ORG_ID, plan_code: "free" },
          invoices: [],
        });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/team/v2`) && method === "GET") {
        return makeJsonResponse({
          members: bindings,
          groups,
          pending_ownership_transfers: transfers,
        });
      }
      if (url.includes(`/orgs/${ORG_ID}/team/v2/roles/`) && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const targetUid = url.split("/team/v2/roles/")[1] ?? "";
        const rec = {
          id: "rb_2",
          org_id: ORG_ID,
          user_id: decodeURIComponent(targetUid),
          role: String(body.role),
          room_scope: (body.room_scope as string[]) ?? [],
          granted_by: USER_ID,
          status: "active",
          created_at: "2026-12-15T00:00:00Z",
          updated_at: "2026-12-15T00:00:00Z",
        };
        bindings.push(rec);
        return makeJsonResponse(rec);
      }
      if (url.endsWith(`/orgs/${ORG_ID}/team/v2/groups`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const grp = {
          id: "grp_1",
          org_id: ORG_ID,
          name: String(body.name),
          slug: "reviewers",
          description: String(body.description ?? ""),
          members: [],
          created_by: USER_ID,
          created_at: "2026-12-15T00:00:00Z",
          updated_at: "2026-12-15T00:00:00Z",
        };
        groups.push(grp);
        return makeJsonResponse({ group: grp }, 201);
      }
      if (url.endsWith(`/orgs/${ORG_ID}/team/v2/groups/grp_1/members`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        groups[0] = { ...groups[0], members: [String(body.user_id)] };
        return makeJsonResponse({ group: groups[0] }, 201);
      }
      if (url.endsWith(`/orgs/${ORG_ID}/team/v2/ownership-transfer`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const tr = {
          id: "xfer_1",
          org_id: ORG_ID,
          from_user_id: USER_ID,
          to_user_id: String(body.to_user_id),
          status: "pending",
          expires_at: "2026-12-22T00:00:00Z",
          created_at: "2026-12-15T00:00:00Z",
        };
        transfers.push(tr);
        return makeJsonResponse(
          { transfer_id: tr.id, transfer: tr, transfer_token: "placeholder_kmr_xfer_token" },
          201,
        );
      }
      if (url.endsWith(`/orgs/${ORG_ID}/team/v2/ownership-transfer/accept`) && method === "POST") {
        transfers[0] = { ...transfers[0], status: "completed" };
        return makeJsonResponse({ transfer_id: "xfer_1", status: "completed" });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/enterprise/sso`)) {
        if (method === "GET") return makeJsonResponse({ sso: null });
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return makeJsonResponse({ sso: { org_id: ORG_ID, ...body } });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/enterprise/scim/tokens`)) {
        if (method === "GET") return makeJsonResponse({ tokens: scimTokens });
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const tok = {
          id: "scim_1",
          org_id: ORG_ID,
          name: String(body.name),
          token_hint: "scim_****1234",
          status: "active",
          created_by: USER_ID,
          created_at: "2026-12-15T00:00:00Z",
        };
        scimTokens.push(tok);
        return makeJsonResponse({ token: tok, scim_token: "placeholder_scim_secret_once" }, 201);
      }
      if (url.endsWith(`/orgs/${ORG_ID}/enterprise/audit-exports`)) {
        if (method === "GET") return makeJsonResponse({ schedules: auditExports });
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const ex = {
          id: "audexp_1",
          org_id: ORG_ID,
          cadence: body.cadence,
          format: body.format,
          destination_ref: body.destination_ref,
          status: "active",
          last_row_count: 0,
          created_at: "2026-12-15T00:00:00Z",
        };
        auditExports.push(ex);
        return makeJsonResponse({ schedule: ex }, 201);
      }
      if (url.endsWith(`/orgs/${ORG_ID}/enterprise/audit-exports/audexp_1/run`)) {
        auditExports[0] = { ...auditExports[0], last_row_count: 42 };
        return makeJsonResponse({
          ok: true,
          export_id: "audexp_1",
          row_count: 42,
          last_exported_at: "2026-12-15T01:00:00Z",
        });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/enterprise/residency`)) {
        if (method === "GET") {
          return makeJsonResponse({
            org_id: ORG_ID,
            region: "auto",
            do_location_hint: "auto",
            r2_prefix: `orgs/${ORG_ID}/`,
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return makeJsonResponse({
          org_id: ORG_ID,
          region: body.region,
          do_location_hint: "weur",
          r2_prefix: `eu/orgs/${ORG_ID}/`,
        });
      }
      if (url.endsWith("/v1/enterprise/contact-sales") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(typeof body.email).toBe("string");
        return makeJsonResponse({ lead_id: "lead_placeholder_01" }, 201);
      }
      if (url.endsWith(`/orgs/${ORG_ID}/referrals`)) {
        return makeJsonResponse({ codes: referralCodes, attributions });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/referrals/code`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const code = {
          code: "KUMIRO-REF-99",
          owner_org_id: ORG_ID,
          owner_user_id: USER_ID,
          kind: body.kind,
          status: "active",
          created_at: "2026-12-15T00:00:00Z",
        };
        referralCodes.push(code);
        return makeJsonResponse({ code }, 201);
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/commercial?tab=rbac", fetchMock as unknown as typeof fetch);
    await flushUi();

    // Assign guest role with room scope
    await setControlValue(host.container, "w7-rbac-user-id", "usr_placeholder_guest", "input");
    await setControlValue(host.container, "w7-rbac-role", "guest", "change");
    await setControlValue(host.container, "w7-rbac-room-scope", ROOM_ID, "input");
    await submitFormByButtonTestId(host.container, "w7-assign-role-btn");
    await flushUi();
    expect(findByTestId(host.container, "w7-binding-usr_placeholder_guest").text()).toContain(
      "guest",
    );

    // Create group and add member
    await setControlValue(host.container, "w7-group-name", "Release Reviewers", "input");
    await submitFormByButtonTestId(host.container, "w7-create-group-btn");
    await flushUi();
    await setControlValue(host.container, "w7-grp-member-grp_1", "usr_placeholder_m2", "input");
    await submitFormByButtonTestId(host.container, "w7-add-group-member-grp_1");
    await flushUi();
    expect(findByTestId(host.container, "w7-group-grp_1").text()).toContain("usr_placeholder_m2");

    // 2-step ownership transfer
    await setControlValue(host.container, "w7-transfer-to-user", "usr_placeholder_next", "input");
    await submitFormByButtonTestId(host.container, "w7-initiate-transfer-btn");
    await flushUi();
    expect(findByTestId(host.container, "w7-transfer-token-banner").text()).toContain(
      "placeholder_kmr_xfer_token",
    );
    await setControlValue(
      host.container,
      "w7-transfer-accept-token-xfer_1",
      "placeholder_kmr_xfer_token",
      "input",
    );
    await clickNode(host.container, findByTestId(host.container, "w7-accept-transfer-xfer_1"));
    await confirmPendingDialog(host.container);
    await flushUi();
    expect(findByTestId(host.container, "w7-transfer-xfer_1").text()).toContain("completed");

    // Enterprise tab
    await clickNode(host.container, findByTestId(host.container, "w7-tab-enterprise"));
    await flushUi();
    await setControlValue(host.container, "w7-scim-name", "Okta SCIM", "input");
    await submitFormByButtonTestId(host.container, "w7-issue-scim-btn");
    await flushUi();
    expect(findByTestId(host.container, "w7-scim-once-token").text()).toContain(
      "placeholder_scim_secret_once",
    );

    await setControlValue(host.container, "w7-audit-dest", "r2://audit/siem", "input");
    await submitFormByButtonTestId(host.container, "w7-create-audit-export-btn");
    await flushUi();
    await clickNode(host.container, findByTestId(host.container, "w7-run-export-audexp_1"));
    await flushUi();
    expect(findByTestId(host.container, "w7-audit-export-audexp_1").text()).toContain("42");

    await setControlValue(host.container, "w7-sales-company", "Placeholder Co", "input");
    await setControlValue(
      host.container,
      "w7-sales-email",
      "placeholder-buyer@kumiro.example",
      "input",
    );
    await submitFormByButtonTestId(host.container, "w7-contact-sales-btn");
    await flushUi();
    expect(findByTestId(host.container, "w7-sales-confirmation").text()).toContain(
      "lead_placeholder_01",
    );

    // Referrals tab
    await clickNode(host.container, findByTestId(host.container, "w7-tab-referrals"));
    await flushUi();
    expect(findByTestId(host.container, "w7-recorded-only-badge").text()).toContain(
      "Recorded only (manual payout pending owner policy)",
    );
    await submitFormByButtonTestId(host.container, "w7-create-referral-btn");
    await flushUi();
    expect(findByTestId(host.container, "w7-ref-code-KUMIRO-REF-99").text()).toContain(
      "KUMIRO-REF-99",
    );
  });

  it("shows enterprise gated notice when W7_ENTERPRISE_ENABLED is off and extracts extended plans with plan_code", async () => {
    (globalThis as { __KUMIRO_ULTRA_FLAGS__?: Record<string, boolean> }).__KUMIRO_ULTRA_FLAGS__ = {
      W7_BILLING_V2_ENABLED: true,
      W7_TEAM_RBAC_V2_ENABLED: false,
      W7_ENTERPRISE_ENABLED: false,
      W7_REFERRALS_ENABLED: false,
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/notifications")) return makeJsonResponse([]);
      return makeJsonResponse({ items: [] });
    });
    await renderInConsole("/app/commercial?tab=enterprise", fetchMock as unknown as typeof fetch);
    await flushUi();
    expect(findByTestId(host.container, "w7-enterprise-gated-notice").text()).toContain(
      "Enterprise controls are gated off",
    );
    expect(
      host.container.all().some((n) => n.attributes["data-testid"] === "w7-contact-sales-btn"),
    ).toBe(false);

    const { getBillingV2Summary } = await import("../api/w7");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        makeJsonResponse({
          subscription: {
            org_id: ORG_ID,
            plan_code: "free",
            billing_interval: "monthly",
            seat_quantity: 1,
            status: "free",
          },
          invoices: [],
          available_plans: [
            { plan_code: "business", monthly_cents: 4500, yearly_cents: 45000 },
            { plan_code: "enterprise", monthly_cents: 0, yearly_cents: 0 },
          ],
        }),
      ),
    );
    const billing = await getBillingV2Summary(ORG_ID);
    expect(billing.extended_plans).toEqual([
      {
        code: "business",
        name: "Business",
        monthly_usd: 45,
        yearly_usd: 450,
        price_label: "$45/seat/mo",
      },
      {
        code: "enterprise",
        name: "Enterprise",
        monthly_usd: 0,
        yearly_usd: 0,
        price_label: "Custom",
      },
    ]);
  });

  it("distinguishes 404 FEATURE_DISABLED from business 404 NOT_FOUND, sends activate vs change_plan, gates trial label, allows 1000 seats, and formats fractional cents", async () => {
    const { ApiError } = await import("../api/kumiro");
    const { isW7FeatureDisabledError, getBillingV2Summary } = await import("../api/w7");

    expect(isW7FeatureDisabledError(new ApiError(404, "FEATURE_DISABLED", "Disabled"))).toBe(true);
    expect(isW7FeatureDisabledError(new ApiError(404, "NOT_FOUND", "Org missing"))).toBe(false);
    expect(
      isW7FeatureDisabledError(new ApiError(404, "REFERRAL_CODE_NOT_FOUND", "Code missing")),
    ).toBe(false);
    expect(isW7FeatureDisabledError(new ApiError(403, "FEATURE_DISABLED", "Denied"))).toBe(false);
    expect(isW7FeatureDisabledError(new Error("404"))).toBe(false);

    // Fractional cents + yearly-only plan formatting
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        makeJsonResponse({
          subscription: {
            org_id: ORG_ID,
            plan_code: "free",
            billing_interval: "monthly",
            seat_quantity: 1,
            status: "free",
          },
          invoices: [],
          available_plans: [
            { plan_code: "business", monthly_cents: 4950, yearly_cents: 49599 },
            { plan_code: "enterprise", monthly_cents: 0, yearly_cents: 99950 },
          ],
        }),
      ),
    );
    const parsedSummary = await getBillingV2Summary(ORG_ID);
    expect(parsedSummary.extended_plans).toEqual([
      {
        code: "business",
        name: "Business",
        monthly_usd: 49.5,
        yearly_usd: 495.99,
        price_label: "$49.50/seat/mo",
      },
      {
        code: "enterprise",
        name: "Enterprise",
        monthly_usd: 0,
        yearly_usd: 999.5,
        price_label: "$999.50/seat/yr",
      },
    ]);

    const recordedActions: string[] = [];
    let subscription: Record<string, unknown> = {
      org_id: ORG_ID,
      dodo_subscription_id: "sub_placeholder_prev_trial",
      plan_code: "pro",
      billing_interval: "monthly",
      seat_quantity: 1,
      status: "trialing",
      trial_ends_at: "2026-12-29T00:00:00Z",
      refundable_until: null,
      dunning_attempt: 0,
      cancel_at_period_end: false,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes(`/orgs/${ORG_ID}/rooms`)) {
        return makeJsonResponse({ items: [], next_cursor: null });
      }
      if (url.includes(`/orgs/${ORG_ID}/notifications`)) {
        return makeJsonResponse([]);
      }
      if (url.includes(`/orgs/${ORG_ID}/metering`)) {
        return makeJsonResponse(
          { error: { code: "FEATURE_DISABLED", message: "Feature is disabled." } },
          404,
        );
      }
      if (url.endsWith(`/orgs/${ORG_ID}/billing/v2`) && method === "GET") {
        return makeJsonResponse({
          subscription,
          invoices: [],
          available_plans: [{ plan_code: "business", monthly_cents: 4500, yearly_cents: 45000 }],
        });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/billing/v2/subscription`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        recordedActions.push(String(body.action));
        subscription = {
          ...subscription,
          plan_code: String(body.plan_code),
          billing_interval: String(body.billing_interval),
          seat_quantity: Number(body.seat_quantity),
          status: "active",
          refundable_until: "2026-12-30T00:00:00Z",
          cancel_at_period_end: false,
        };
        return makeJsonResponse({ subscription, invoices: [] });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/billing/v2/cancel`) && method === "POST") {
        subscription = { ...subscription, cancel_at_period_end: true };
        return makeJsonResponse({ subscription });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/referrals`) && method === "GET") {
        return makeJsonResponse(
          { error: { code: "NOT_FOUND", message: "Organization was not found." } },
          404,
        );
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/commercial", fetchMock as unknown as typeof fetch);
    await flushUi();

    // Metering 404 FEATURE_DISABLED shows metering-disabled notice instead of fake 0 / Unlimited meters
    expect(findByTestId(host.container, "w7-metering-gated").text()).toContain(
      "Usage metering is disabled",
    );
    expect(
      host.container.all().some((n) => n.attributes["data-testid"] === "w7-meter-agent_messages"),
    ).toBe(false);

    // Seat input max is 1000 and extended plan option renders yearly pricing
    const seatsInput = findById(host.container, "w7-seats-input");
    expect(seatsInput.attributes.max).toBe("1000");
    expect(findById(host.container, "w7-plan-select").text()).toContain(
      "Business ($45/seat/mo · $450/seat/yr)",
    );

    // Trialing workspace shows "Trial ends 2026-12-29"
    expect(findByTestId(host.container, "w7-billing-status-card").text()).toContain(
      "Trial ends 2026-12-29",
    );

    // Activating from trialing sends action="activate" and switches window label to "Refundable until 2026-12-30"
    await setControlValue(host.container, "w7-plan-select", "team", "change");
    await setControlValue(host.container, "w7-seats-input", "750", "input");
    await submitFormByButtonTestId(host.container, "w7-change-plan-btn");
    await confirmPendingDialog(host.container);
    await flushUi();
    expect(recordedActions).toEqual(["activate"]);
    expect(findByTestId(host.container, "w7-billing-status-card").text()).toContain(
      "Refundable until 2026-12-30",
    );
    expect(findByTestId(host.container, "w7-billing-status-card").text()).not.toContain(
      "Trial ends 2026-12-29",
    );

    // Updating an active subscription sends action="change_plan"
    await setControlValue(host.container, "w7-seats-input", "900", "input");
    await submitFormByButtonTestId(host.container, "w7-change-plan-btn");
    await confirmPendingDialog(host.container);
    await flushUi();
    expect(recordedActions).toEqual(["activate", "change_plan"]);
    expect(findByTestId(host.container, "w7-billing-status-card").text()).toContain("900");

    // Scheduling cancellation at period end shows "Cancels at period end" despite trial_ends_at & refundable_until
    await clickNode(host.container, findByTestId(host.container, "w7-cancel-btn"));
    await confirmPendingDialog(host.container);
    await flushUi();
    expect(findByTestId(host.container, "w7-billing-status-card").text()).toContain(
      "Cancels at period end",
    );

    // Business 404 NOT_FOUND on referrals tab must NOT treat referrals as feature-disabled
    await clickNode(host.container, findByTestId(host.container, "w7-tab-referrals"));
    await flushUi();
    expect(
      host.container.all().some((n) => n.attributes["data-testid"] === "w7-referrals-gated"),
    ).toBe(false);
    expect(host.container.text()).toContain("Organization was not found.");
  });

  it("preserves suspended/removed member statuses, removes group members, cancels and syncs ownership transfers", async () => {
    const members = [
      {
        id: "rb_owner",
        org_id: ORG_ID,
        user_id: USER_ID,
        role: "owner",
        room_scope: [] as string[],
        granted_by: USER_ID,
        status: "active",
        created_at: "2026-12-15T00:00:00Z",
        updated_at: "2026-12-15T00:00:00Z",
      },
      {
        id: "rb_susp",
        org_id: ORG_ID,
        user_id: "usr_placeholder_suspended",
        role: "member",
        room_scope: [] as string[],
        granted_by: USER_ID,
        status: "suspended",
        created_at: "2026-12-15T00:00:00Z",
        updated_at: "2026-12-15T00:00:00Z",
      },
      {
        id: "rb_rem",
        org_id: ORG_ID,
        user_id: "usr_placeholder_removed",
        role: "guest",
        room_scope: [ROOM_ID],
        granted_by: USER_ID,
        status: "removed",
        created_at: "2026-12-15T00:00:00Z",
        updated_at: "2026-12-15T00:00:00Z",
      },
    ];
    let groups = [
      {
        id: "grp_ops",
        org_id: ORG_ID,
        name: "Ops Reviewers",
        slug: "ops-reviewers",
        description: "Approvers",
        member_user_ids: ["usr_placeholder_m1", "usr_placeholder_m2"],
        created_by: USER_ID,
        created_at: "2026-12-15T00:00:00Z",
        updated_at: "2026-12-15T00:00:00Z",
      },
    ];
    let transfers: Array<Record<string, unknown>> = [
      {
        id: "xfer_old",
        org_id: ORG_ID,
        from_user_id: USER_ID,
        to_user_id: "usr_placeholder_prev",
        status: "pending",
        expires_at: "2026-12-22T00:00:00Z",
        created_at: "2026-12-15T00:00:00Z",
      },
    ];
    let teamV2Fetches = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes(`/orgs/${ORG_ID}/rooms`)) {
        return makeJsonResponse({ items: [], next_cursor: null });
      }
      if (url.includes(`/orgs/${ORG_ID}/notifications`)) {
        return makeJsonResponse([]);
      }
      if (url.endsWith(`/orgs/${ORG_ID}/team/v2`) && method === "GET") {
        teamV2Fetches += 1;
        return makeJsonResponse({
          members,
          groups,
          pending_ownership_transfers: transfers,
        });
      }
      if (
        url.endsWith(`/orgs/${ORG_ID}/team/v2/groups/grp_ops/members/usr_placeholder_m1`) &&
        method === "DELETE"
      ) {
        groups = [
          {
            ...groups[0]!,
            member_user_ids: ["usr_placeholder_m2"],
          },
        ];
        return makeJsonResponse({
          ok: true,
          group_id: "grp_ops",
          user_id: "usr_placeholder_m1",
          removed: true,
        });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/team/v2/ownership-transfer`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        // Backend cancels prior pending transfer and keeps only the newly initiated pending transfer
        const nextTr = {
          id: "xfer_new",
          org_id: ORG_ID,
          from_user_id: USER_ID,
          to_user_id: String(body.to_user_id),
          status: "pending",
          expires_at: "2026-12-23T00:00:00Z",
          created_at: "2026-12-16T00:00:00Z",
        };
        transfers = [nextTr];
        return makeJsonResponse(
          {
            transfer_id: nextTr.id,
            transfer: nextTr,
            transfer_token: "placeholder_kmr_xfer_new",
          },
          201,
        );
      }
      if (
        url.endsWith(`/orgs/${ORG_ID}/team/v2/ownership-transfer/xfer_new/cancel`) &&
        method === "POST"
      ) {
        transfers = [];
        return makeJsonResponse({ transfer_id: "xfer_new", status: "cancelled" });
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/commercial?tab=rbac", fetchMock as unknown as typeof fetch);
    await flushUi();

    // Preserves suspended (warning badge) and removed (danger badge)
    const suspRow = findByTestId(host.container, "w7-binding-usr_placeholder_suspended");
    expect(suspRow.text()).toContain("suspended");
    expect(suspRow.all().some((n) => (n.attributes.class ?? "").includes("--k-warning"))).toBe(
      true,
    );

    const remRow = findByTestId(host.container, "w7-binding-usr_placeholder_removed");
    expect(remRow.text()).toContain("removed");
    expect(remRow.all().some((n) => (n.attributes.class ?? "").includes("--k-danger"))).toBe(true);

    // Remove group member
    await clickNode(
      host.container,
      findByTestId(host.container, "w7-remove-group-member-grp_ops-usr_placeholder_m1"),
    );
    await confirmPendingDialog(host.container);
    await flushUi();
    expect(findByTestId(host.container, "w7-group-grp_ops").text()).not.toContain(
      "usr_placeholder_m1",
    );
    expect(findByTestId(host.container, "w7-group-grp_ops").text()).toContain("usr_placeholder_m2");

    // Initiating a new transfer calls loadRbacTab so server-cancelled xfer_old disappears
    expect(findByTestId(host.container, "w7-transfer-xfer_old").text()).toContain(
      "usr_placeholder_prev",
    );
    const beforeInitiateFetches = teamV2Fetches;
    await setControlValue(host.container, "w7-transfer-to-user", "usr_placeholder_next2", "input");
    await submitFormByButtonTestId(host.container, "w7-initiate-transfer-btn");
    await flushUi();
    expect(teamV2Fetches).toBeGreaterThan(beforeInitiateFetches);
    expect(
      host.container.all().some((n) => n.attributes["data-testid"] === "w7-transfer-xfer_old"),
    ).toBe(false);
    expect(findByTestId(host.container, "w7-transfer-xfer_new").text()).toContain("pending");

    // Cancelling the pending transfer calls cancel endpoint and reloads RBAC snapshot
    const beforeCancelFetches = teamV2Fetches;
    await clickNode(host.container, findByTestId(host.container, "w7-cancel-transfer-xfer_new"));
    await confirmPendingDialog(host.container);
    await flushUi();
    expect(teamV2Fetches).toBeGreaterThan(beforeCancelFetches);
    expect(
      host.container.all().some((n) => n.attributes["data-testid"] === "w7-transfer-xfer_new"),
    ).toBe(false);
  });

  it("isolates DATA_RESIDENCY_ENABLED from enterprise suite, uses org-<id>/<region>/ R2 fallback, revokes SCIM tokens, pauses/deletes audit exports, and redeems referral codes", async () => {
    let residencyEnabled = false;
    const scimTokens = [
      {
        id: "scim_live_1",
        org_id: ORG_ID,
        name: "Azure AD SCIM",
        token_hint: "scim_****9999",
        status: "active",
        created_by: USER_ID,
        created_at: "2026-12-15T00:00:00Z",
      },
    ];
    let auditExports = [
      {
        id: "exp_live_1",
        org_id: ORG_ID,
        cadence: "daily",
        format: "jsonl",
        destination_ref: "r2://audit/main",
        status: "active",
        last_row_count: 12,
        created_at: "2026-12-15T00:00:00Z",
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes(`/orgs/${ORG_ID}/rooms`)) {
        return makeJsonResponse({ items: [], next_cursor: null });
      }
      if (url.includes(`/orgs/${ORG_ID}/notifications`)) {
        return makeJsonResponse([]);
      }
      if (url.endsWith(`/orgs/${ORG_ID}/enterprise/sso`)) {
        return makeJsonResponse({ sso: null });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/enterprise/scim/tokens`) && method === "GET") {
        return makeJsonResponse({ tokens: scimTokens });
      }
      if (
        url.endsWith(`/orgs/${ORG_ID}/enterprise/scim/tokens/scim_live_1`) &&
        method === "DELETE"
      ) {
        scimTokens[0] = { ...scimTokens[0]!, status: "revoked" };
        return makeJsonResponse({ ok: true, id: "scim_live_1", status: "revoked" });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/enterprise/audit-exports`) && method === "GET") {
        return makeJsonResponse({ schedules: auditExports });
      }
      if (
        url.endsWith(`/orgs/${ORG_ID}/enterprise/audit-exports/exp_live_1`) &&
        method === "PATCH"
      ) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { status: string };
        auditExports = [{ ...auditExports[0]!, status: body.status }];
        return makeJsonResponse({ schedule: auditExports[0] });
      }
      if (
        url.endsWith(`/orgs/${ORG_ID}/enterprise/audit-exports/exp_live_1`) &&
        method === "DELETE"
      ) {
        auditExports = [];
        return makeJsonResponse({ ok: true, id: "exp_live_1" });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/enterprise/residency`) && method === "GET") {
        if (!residencyEnabled) {
          return makeJsonResponse(
            { error: { code: "FEATURE_DISABLED", message: "Feature is disabled." } },
            404,
          );
        }
        // Return 500 so residency stays null (testing JSX fallback prefix!)
        return makeJsonResponse(
          { error: { code: "UPSTREAM_UNAVAILABLE", message: "Temporary residency lookup error." } },
          500,
        );
      }
      if (url.endsWith(`/orgs/${ORG_ID}/referrals`) && method === "GET") {
        return makeJsonResponse({ codes: [], attributions: [], referred_by: null });
      }
      if (url.endsWith(`/orgs/${ORG_ID}/referrals/attribute`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { code: string };
        return makeJsonResponse(
          {
            attribution: {
              id: "attr_redeemed_1",
              code: body.code,
              referred_org_id: ORG_ID,
              stage: "signed_up",
              reward_note: "",
              payout_status: "recorded_only",
              created_at: "2026-12-16T00:00:00Z",
              updated_at: "2026-12-16T00:00:00Z",
            },
          },
          201,
        );
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/commercial?tab=enterprise", fetchMock as unknown as typeof fetch);
    await flushUi();

    // DATA_RESIDENCY_ENABLED=0 disables ONLY the residency card while SSO, SCIM, Audit Exports, and Contact Sales remain active
    expect(findByTestId(host.container, "w7-residency-gated").text()).toContain(
      "Data residency is disabled",
    );
    expect(
      host.container.all().some((n) => n.attributes["data-testid"] === "w7-save-residency-btn"),
    ).toBe(false);
    expect(findByTestId(host.container, "w7-contact-sales-btn").text()).toContain("Contact Sales");

    // Revoke SCIM token
    await clickNode(host.container, findByTestId(host.container, "w7-revoke-scim-scim_live_1"));
    await confirmPendingDialog(host.container);
    await flushUi();
    expect(findByTestId(host.container, "w7-scim-row-scim_live_1").text()).toContain("revoked");
    expect(
      host.container
        .all()
        .some((n) => n.attributes["data-testid"] === "w7-revoke-scim-scim_live_1"),
    ).toBe(false);

    // Pause, resume, and delete scheduled audit export
    await clickNode(host.container, findByTestId(host.container, "w7-toggle-export-exp_live_1"));
    await flushUi();
    expect(findByTestId(host.container, "w7-audit-export-exp_live_1").text()).toContain("paused");
    expect(findByTestId(host.container, "w7-toggle-export-exp_live_1").text()).toContain("Resume");
    expect("disabled" in findByTestId(host.container, "w7-run-export-exp_live_1").attributes).toBe(
      true,
    );

    await clickNode(host.container, findByTestId(host.container, "w7-toggle-export-exp_live_1"));
    await flushUi();
    expect(findByTestId(host.container, "w7-audit-export-exp_live_1").text()).toContain("active");

    await clickNode(host.container, findByTestId(host.container, "w7-delete-export-exp_live_1"));
    await confirmPendingDialog(host.container);
    await flushUi();
    expect(
      host.container
        .all()
        .some((n) => n.attributes["data-testid"] === "w7-audit-export-exp_live_1"),
    ).toBe(false);

    // Verify R2 prefix fallback uses org-${ORG_ID}/auto/ when residency endpoint is enabled (non-404) but residency record is null
    residencyEnabled = true;
    const refreshBtn = host.container
      .all()
      .find((n) => n.attributes["aria-label"] === "Refresh commercial view")!;
    await clickNode(host.container, refreshBtn);
    await flushUi();
    expect(host.container.text()).toContain(`org-${ORG_ID}/auto/`);
    expect(host.container.text()).not.toContain(`orgs/${ORG_ID}/`);

    // Redeem referral code on Referrals tab
    await clickNode(host.container, findByTestId(host.container, "w7-tab-referrals"));
    await flushUi();
    await setControlValue(host.container, "w7-redeem-referral-code", "kmr-partner-01", "input");
    await submitFormByButtonTestId(host.container, "w7-redeem-referral-btn");
    await flushUi();
    expect(findByTestId(host.container, "w7-referred-by-banner").text()).toContain(
      "KMR-PARTNER-01",
    );
    expect(findByTestId(host.container, "w7-referred-by-banner").text()).toContain("signed_up");
  });
});
