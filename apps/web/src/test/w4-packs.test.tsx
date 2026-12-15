import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_PACKS } from "../../../../packs/index";
import { clearSession, saveSession } from "../api/session";
import type {
  CommerceProductRecord,
  IndustryPackSummary,
  PackInstallationRecord,
  PackStepRunRecord,
} from "../api/w4";
import { ConsoleLayout } from "../console/ConsoleLayout";
import W4PacksPage from "../console/W4PacksPage";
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

const ORG_ID = "org_placeholder_w4_01";
const ROOM_ID = "room_placeholder_w4_01";

const EIGHT_PACKS: IndustryPackSummary[] = BUILTIN_PACKS.map((p) => ({
  ...p,
  enabled: true,
  source: "builtin" as const,
  suggested_roles: p.suggested_roles.map((r) => ({ ...r })),
  tools: [...p.tools],
  approval_gates: p.approval_gates.map((g) => ({ ...g })),
  workflow_steps: p.workflow_steps.map((s) => ({ ...s })),
}));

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
    token: "placeholder-session-token",
    expiresAt: "2099-01-01T00:00:00Z",
    user: {
      id: "usr_placeholder_w4_01",
      display_name: "Placeholder Lead",
      email: "placeholder-lead@kumiro.example",
      provider: "github",
    },
    workspaces: [
      {
        id: ORG_ID,
        name: "Placeholder W4 Workspace",
        slug: "placeholder-w4-workspace",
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

function findButtonByTestId(container: Host, testId: string): Host {
  const btn = container
    .all()
    .find((node) => node.tagName === "button" && node.attributes["data-testid"] === testId);
  if (!btn) throw new Error(`Missing button with data-testid=${testId}`);
  return btn;
}

async function clickNode(container: Host, target: Host) {
  const click = new Event("click", { bubbles: true });
  Object.defineProperty(click, "target", { value: target });
  await act(async () => {
    container.dispatchEvent(click);
  });
}

function setTextareaById(container: Host, id: string, value: string) {
  const el = container
    .all()
    .find((node) => node.tagName === "textarea" && node.attributes.id === id);
  if (!el) throw new Error(`Missing textarea #${id}`);
  el.setAttribute("value", value);
  const event = new Event("input", { bubbles: true });
  Object.defineProperty(event, "target", { value: el });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

function submitFormContaining(container: Host, buttonText: string) {
  const button = container.button(buttonText);
  const form = container
    .all()
    .find((node) => node.tagName === "form" && node.all().includes(button));
  if (!form) throw new Error(`Missing form for ${buttonText}`);
  const event = new Event("submit", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: form });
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
                    <Route path="packs" element={<W4PacksPage />} />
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
    W4_PACKS_ENGINE_ENABLED: true,
    W4_GALLERY_ENABLED: true,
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

describe("W4 Packs Gallery & Operations UI", () => {
  it("renders all 8 built-in packs, installs a pack into a room, imports custom pack JSON, and runs & approves a gated Commerce step", async () => {
    let packsCatalog = [...EIGHT_PACKS];
    const installations: PackInstallationRecord[] = [];
    const stepRuns: PackStepRunRecord[] = [];
    const commerceProducts: CommerceProductRecord[] = [
      {
        id: "prod_01",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        sku: "SKU-404",
        title: "Matcha Ceremonial Tin",
        locale: "en",
        description: "First harvest Uji matcha",
        price_cents: 3800,
        currency: "USD",
        publish_channel: "shopify",
        publish_status: "pending_approval",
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
              name: "w4-launch-room",
              department_id: null,
              status: "active",
              created_at: "2026-12-16T00:00:00Z",
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);

      if (url.endsWith("/packs") && !url.includes("/rooms/")) {
        return makeJsonResponse({ ok: true, packs: packsCatalog });
      }
      if (url.endsWith("/packs/custom") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          manifest: IndustryPackSummary;
        };
        const created: IndustryPackSummary = {
          ...body.manifest,
          enabled: true,
          source: "custom_file",
          suggested_roles: body.manifest.suggested_roles ?? ["specialist"],
          tools: body.manifest.tools ?? ["room_post"],
          approval_gates: body.manifest.approval_gates ?? [],
        };
        packsCatalog = [created, ...packsCatalog];
        return makeJsonResponse({ ok: true, pack: created }, 201);
      }
      if (url.endsWith("/packs/commerce/install") && method === "POST") {
        const commerce = packsCatalog.find((p) => p.id === "commerce")!;
        const inst: PackInstallationRecord = {
          id: "inst_commerce_01",
          org_id: ORG_ID,
          room_id: ROOM_ID,
          pack_id: "commerce",
          pack_version: "1.0.0",
          pack_source: "builtin",
          manifest: {
            ...commerce,
            workflow_steps: commerce.workflow_steps ?? [],
          },
          installed_by: "usr_placeholder_w4_01",
          status: "active",
          installed_at: "2026-12-16T00:00:00Z",
          updated_at: "2026-12-16T00:00:00Z",
        };
        installations.push(inst);
        return makeJsonResponse({
          ok: true,
          installation: inst,
          room: { id: ROOM_ID, name: "w4-launch-room" },
        });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/packs`) && method === "GET") {
        return makeJsonResponse({ ok: true, installations, step_runs: stepRuns });
      }
      if (
        url.includes(`/rooms/${ROOM_ID}/packs/inst_commerce_01/steps/publish_product/run`) &&
        method === "POST"
      ) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { input?: unknown };
        expect(parsed.input).toBeDefined();
        const run: PackStepRunRecord = {
          id: "run_commerce_01",
          org_id: ORG_ID,
          room_id: ROOM_ID,
          installation_id: "inst_commerce_01",
          step_id: "publish_product",
          agent_id: "agent_merchandiser",
          status: "pending_approval",
          created_at: "2026-12-16T00:00:00Z",
          completed_at: null,
        };
        stepRuns.unshift(run);
        return makeJsonResponse({ ok: true, step_run: run });
      }
      if (
        url.includes(`/rooms/${ROOM_ID}/packs/steps/run_commerce_01/approve`) &&
        method === "POST"
      ) {
        const existing = stepRuns.find((r) => r.id === "run_commerce_01")!;
        existing.status = "completed";
        existing.completed_at = "2026-12-16T00:01:00Z";
        return makeJsonResponse({ ok: true, step_run: existing });
      }
      if (url.includes("/pack-ops/commerce/products") && method === "GET") {
        return makeJsonResponse({ ok: true, products: commerceProducts });
      }
      if (url.includes("/pack-ops/commerce/products/prod_01/approve") && method === "POST") {
        commerceProducts[0]!.publish_status = "approved";
        return makeJsonResponse({ ok: true, product: commerceProducts[0] });
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/packs", fetchMock as unknown as typeof fetch);
    await flushUi();

    // 1. All 8 packs rendered with real pack names + nav link visible
    const text = host.container.text();
    expect(text).toContain("Pack Gallery");
    for (const pack of BUILTIN_PACKS) {
      expect(text).toContain(pack.name);
    }

    // 2. Custom Pack JSON upload via drawer matching strict industryPackSchema
    await host.container.click("Import Custom Pack JSON");
    await flushUi();
    await setTextareaById(
      host.container,
      "w4-custom-pack-json",
      JSON.stringify({
        id: "legal-review",
        version: "1.0.0",
        name: "Legal Contract Pack",
        category: "legal",
        summary: "Clause extraction, redline analysis, and mandatory human sign-off.",
        room_template: {
          slug: "legal-contract-review",
          default_name: "Legal Contract Review",
          brief: "Inspect contract clauses and block signature without human counsel approval.",
          default_view: "custom",
        },
        suggested_roles: [
          {
            role_id: "paralegal",
            label: "Contract Analyst",
            instructions: "Flag indemnity and liability exceptions.",
            recommended_clients: ["claude-code"],
          },
        ],
        tools: ["clause_diff"],
        approval_gates: [
          {
            step_id: "sign_contract",
            action_kind: "publish_external",
            requires_human_approval: true,
          },
        ],
        workflow_steps: [
          {
            id: "sign_contract",
            title: "Scan & Sign Clauses",
            owner_role: "paralegal",
            output_kind: "redline",
            sample_output: "0 blocking liability exceptions.",
          },
        ],
        docs_md: "# Legal Contract Pack\nRequire human approval on contract execution.",
        starter_prompts: ["Audit vendor MSA indemnification and liability caps."],
      }),
    );
    await submitFormContaining(host.container, "Import Pack");
    await flushUi();
    expect(host.container.text()).toContain("Legal Contract Pack");

    // 3. Install Commerce Pack into room & verify real role/gate rendering
    await clickNode(host.container, findButtonByTestId(host.container, "install-pack-commerce"));
    await flushUi();
    expect(host.container.text()).toContain("Human Merchandiser Sign-Off to Publish SKUs");
    expect(host.container.text()).toContain("Mandatory Human Approval Gate");
    expect(host.container.text()).toContain("Matcha Ceremonial Tin");
    expect(host.container.text()).toContain("pending_approval");

    // 4. Run gated Commerce step -> pending_approval -> Approve -> completed
    await clickNode(
      host.container,
      findButtonByTestId(host.container, "run-step-commerce-publish_product"),
    );
    await flushUi();
    expect(host.container.text()).toContain("Approve");

    await clickNode(
      host.container,
      findButtonByTestId(host.container, "approve-run-run_commerce_01"),
    );
    await flushUi();
    expect(host.container.text()).toContain("completed");

    // Also approve the pending Commerce catalog item
    await host.container.click("Approve Catalog Item");
    await flushUi();
    expect(host.container.text()).toContain("approved");
  });

  it("hides /app/packs nav link when W4 flags are default-OFF", async () => {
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

    const navLinks = host.container
      .all()
      .filter((node) => node.tagName === "a" && node.attributes.href === "/app/packs");
    expect(navLinks).toHaveLength(0);
    expect(host.container.text()).not.toContain("Pack Gallery");
  });
});
