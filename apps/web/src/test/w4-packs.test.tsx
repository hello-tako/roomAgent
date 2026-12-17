import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_PACKS } from "../../../../packs/index";
import { ApiError } from "../api/kumiro";
import { clearSession, saveSession } from "../api/session";
import {
  isW4FeatureDisabledError,
  type AgencyClientRecord,
  type CommerceProductRecord,
  type CreatorAssetRecord,
  type CreatorStoryboardRecord,
  type EducationRubricRecord,
  type EducationSubmissionRecord,
  type IndustryPackSummary,
  type PackInstallationRecord,
  type PackStepRunRecord,
  type SupportTicketRecord,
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

function setInputByAriaLabel(container: Host, ariaLabel: string, value: string) {
  const input = container
    .all()
    .find((node) => node.tagName === "input" && node.attributes["aria-label"] === ariaLabel);
  if (!input) throw new Error(`Missing input[aria-label="${ariaLabel}"]`);
  input.setAttribute("value", value);
  const event = new Event("input", { bubbles: true });
  Object.defineProperty(event, "target", { value: input });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

function changeSelectById(container: Host, id: string, value: string) {
  const select = container
    .all()
    .find((node) => node.tagName === "select" && node.attributes.id === id);
  if (!select) throw new Error(`Missing select#${id}`);
  select.value = value;
  const event = new Event("change", { bubbles: true });
  Object.defineProperty(event, "target", { value: select });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

function changeSelectByAriaLabel(container: Host, ariaLabel: string, value: string) {
  const select = container
    .all()
    .find((node) => node.tagName === "select" && node.attributes["aria-label"] === ariaLabel);
  if (!select) throw new Error(`Missing select[aria-label="${ariaLabel}"]`);
  select.value = value;
  const event = new Event("change", { bubbles: true });
  Object.defineProperty(event, "target", { value: select });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

function dispatchKeyDown(target: EventTarget, targetNode: Host | null, key: string) {
  const event = new Event("keydown", { bubbles: true, cancelable: true });
  Object.assign(event, { key });
  if (targetNode) {
    Object.defineProperty(event, "target", { value: targetNode });
  }
  return act(async () => {
    target.dispatchEvent(event);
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

    // 1. All 8 packs rendered on direct /app/packs route (Pack Gallery stays hidden from the 7-item default sidebar per M2 T026)
    const text = host.container.text();
    expect(
      host.container.all().filter((n) => n.tagName === "a" && n.attributes.href === "/app/packs"),
    ).toHaveLength(0);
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

  it("keeps '__new__' room selection without snapping back, omits room_id/room_name on install, refreshes rooms, and tightens isW4FeatureDisabledError", async () => {
    expect(isW4FeatureDisabledError(new ApiError(404, "FEATURE_DISABLED", "Disabled"))).toBe(true);
    expect(isW4FeatureDisabledError(new ApiError(404, "NOT_FOUND", "Missing"))).toBe(false);
    expect(isW4FeatureDisabledError(new ApiError(403, "FORBIDDEN", "Denied"))).toBe(false);

    const NEW_ROOM_ID = "room_placeholder_created_02";
    let roomsList = [
      {
        id: ROOM_ID,
        name: "existing-room",
        department_id: null,
        status: "active",
        created_at: "2026-12-16T00:00:00Z",
      },
    ];
    let roomsFetchCount = 0;
    const capturedInstallBodies: Array<{ packId: string; body: Record<string, unknown> }> = [];
    const loadedWorkspaceRooms: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        roomsFetchCount += 1;
        return makeJsonResponse({ items: roomsList, next_cursor: null });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      if (url.endsWith("/packs") && !url.includes("/rooms/")) {
        return makeJsonResponse({ ok: true, packs: EIGHT_PACKS });
      }
      if (url.endsWith("/packs/commerce/install") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedInstallBodies.push({ packId: "commerce", body });
        const commercePack = EIGHT_PACKS.find((p) => p.id === "commerce")!;
        return makeJsonResponse({
          ok: true,
          installation: {
            id: "inst_commerce_existing_01",
            org_id: ORG_ID,
            room_id: ROOM_ID,
            pack_id: "commerce",
            pack_version: "1.0.0",
            pack_source: "builtin",
            manifest: commercePack,
            installed_by: "usr_placeholder_w4_01",
            status: "active",
            installed_at: "2026-12-16T00:01:00Z",
            updated_at: "2026-12-16T00:01:00Z",
          },
          room: { id: ROOM_ID, name: "existing-room" },
        });
      }
      if (url.endsWith("/packs/dev/install") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedInstallBodies.push({ packId: "dev", body });
        const newRoom = {
          id: NEW_ROOM_ID,
          name: "Engineering Delivery Room",
          department_id: null,
          status: "active",
          created_at: "2026-12-16T00:02:00Z",
        };
        roomsList = [...roomsList, newRoom];
        const devPack = EIGHT_PACKS.find((p) => p.id === "dev")!;
        return makeJsonResponse({
          ok: true,
          installation: {
            id: "inst_dev_new_01",
            org_id: ORG_ID,
            room_id: NEW_ROOM_ID,
            pack_id: "dev",
            pack_version: "1.0.0",
            pack_source: "builtin",
            manifest: devPack,
            installed_by: "usr_placeholder_w4_01",
            status: "active",
            installed_at: "2026-12-16T00:02:00Z",
            updated_at: "2026-12-16T00:02:00Z",
          },
          room: { id: NEW_ROOM_ID, name: newRoom.name },
        });
      }
      const roomPacksMatch = /\/rooms\/([^/]+)\/packs$/.exec(url);
      if (roomPacksMatch && method === "GET") {
        loadedWorkspaceRooms.push(roomPacksMatch[1]!);
        return makeJsonResponse({ ok: true, installations: [], step_runs: [] });
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/packs", fetchMock as unknown as typeof fetch);
    await flushUi();

    // Option uses "__new__" instead of ""
    const roomSelect = host.container
      .all()
      .find((node) => node.tagName === "select" && node.attributes.id === "w4-room-select")!;
    const optionValues = roomSelect.options.map((opt) => opt.value);
    expect(optionValues).toContain("__new__");
    expect(optionValues).toContain(ROOM_ID);
    expect(optionValues).not.toContain("");

    // 1. Initial load defaults to availableRooms[0].id (ROOM_ID) for 1-click install
    await clickNode(host.container, findButtonByTestId(host.container, "install-pack-commerce"));
    await flushUi();
    expect(capturedInstallBodies[0]).toEqual({
      packId: "commerce",
      body: { room_id: ROOM_ID },
    });

    // 2. Switch back to Gallery, select "New room on install" ("__new__"), and trigger re-renders
    await host.container.click("Template Gallery");
    await flushUi();
    await changeSelectById(host.container, "w4-room-select", "__new__");
    await flushUi();

    const hasCustomRoomNameInput = () =>
      host.container
        .all()
        .some(
          (node) =>
            node.tagName === "input" && node.attributes["aria-label"] === "Custom room name",
        );
    expect(hasCustomRoomNameInput()).toBe(true);

    // Re-render via category filter must NOT snap selection back to ROOM_ID
    await host.container.click("Engineering");
    await flushUi();
    expect(hasCustomRoomNameInput()).toBe(true);

    // 3. Installing while "__new__" is selected omits room_id & room_name, calls refreshRooms, and selects NEW_ROOM_ID
    const roomsFetchesBeforeInstall = roomsFetchCount;
    await clickNode(host.container, findButtonByTestId(host.container, "install-pack-dev"));
    await flushUi();

    expect(capturedInstallBodies[1]).toEqual({
      packId: "dev",
      body: {},
    });
    expect(roomsFetchCount).toBeGreaterThan(roomsFetchesBeforeInstall);
    expect(hasCustomRoomNameInput()).toBe(false);
    expect(loadedWorkspaceRooms).toContain(NEW_ROOM_ID);
    expect(host.container.text()).toContain("#Engineering Delivery Room");
  });

  it("handles Creator storyboard transitions, max+1 scene_no, Asset License Ledger, Commerce SKU deduplication, and SRT/CSV Blob downloads", async () => {
    const storyboards: CreatorStoryboardRecord[] = [
      {
        id: "csb_01",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        title: "Cold Open",
        scene_no: 5,
        speaker: "Host",
        dialogue: "Welcome back.",
        visual_note: "",
        duration_sec: 6,
        status: "draft",
        created_at: "2026-12-16T00:00:00Z",
        updated_at: "2026-12-16T00:00:00Z",
      },
    ];
    const assets: CreatorAssetRecord[] = [];
    const products: CommerceProductRecord[] = [
      {
        id: "cpr_existing_01",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        sku: "SKU-100",
        title: "Starter Kit v1",
        locale: "en",
        description: "Initial copy",
        price_cents: 2900,
        currency: "USD",
        publish_channel: "shopify",
        publish_status: "draft",
        created_at: "2026-12-16T00:00:00Z",
        updated_at: "2026-12-16T00:00:00Z",
      },
    ];
    const transitionsCalled: string[] = [];
    let createdSceneNo: number | null = null;

    const createObjectUrlSpy = vi.fn(() => "blob:placeholder-w4-download");
    const revokeObjectUrlSpy = vi.fn();
    Object.assign(URL, {
      createObjectURL: createObjectUrlSpy,
      revokeObjectURL: revokeObjectUrlSpy,
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ID,
              name: "creator-room",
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
        return makeJsonResponse({ ok: true, packs: EIGHT_PACKS });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/packs`) && method === "GET") {
        return makeJsonResponse({ ok: true, installations: [], step_runs: [] });
      }
      if (url.endsWith("/pack-ops/creator/storyboards") && method === "GET") {
        return makeJsonResponse({ ok: true, storyboards });
      }
      if (url.endsWith("/pack-ops/creator/storyboards") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          title: string;
          scene_no: number;
          speaker: string;
          dialogue: string;
        };
        createdSceneNo = body.scene_no;
        const created: CreatorStoryboardRecord = {
          id: "csb_02",
          org_id: ORG_ID,
          room_id: ROOM_ID,
          title: body.title,
          scene_no: body.scene_no,
          speaker: body.speaker,
          dialogue: body.dialogue,
          visual_note: "",
          duration_sec: 8,
          status: "draft",
          created_at: "2026-12-16T00:01:00Z",
          updated_at: "2026-12-16T00:01:00Z",
        };
        return makeJsonResponse({ ok: true, storyboard: created }, 201);
      }
      if (url.includes("/pack-ops/creator/storyboards/csb_01/transition") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          to_status: CreatorStoryboardRecord["status"];
        };
        transitionsCalled.push(body.to_status);
        storyboards[0] = { ...storyboards[0]!, status: body.to_status };
        return makeJsonResponse({ ok: true, storyboard: storyboards[0] });
      }
      if (url.endsWith("/pack-ops/creator/storyboards/export.srt") && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "text/plain; charset=utf-8" },
          text: async () => "1\n00:00:00,000 --> 00:00:06,000\nHost: Welcome back.\n",
        } as unknown as Response;
      }
      if (url.endsWith("/pack-ops/creator/assets") && method === "GET") {
        return makeJsonResponse({ ok: true, assets });
      }
      if (url.endsWith("/pack-ops/creator/assets") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          asset_type: CreatorAssetRecord["asset_type"];
          title: string;
          license_name: string;
          license_url?: string;
          asset_uri: string;
        };
        const created: CreatorAssetRecord = {
          id: "cas_01",
          org_id: ORG_ID,
          room_id: ROOM_ID,
          asset_type: body.asset_type,
          title: body.title,
          license_name: body.license_name,
          license_url: body.license_url ?? null,
          asset_uri: body.asset_uri,
          created_by: "usr_placeholder_w4_01",
          created_at: "2026-12-16T00:02:00Z",
        };
        assets.unshift(created);
        return makeJsonResponse({ ok: true, asset: created }, 201);
      }
      if (url.endsWith("/pack-ops/commerce/products") && method === "GET") {
        return makeJsonResponse({ ok: true, products });
      }
      if (url.endsWith("/pack-ops/commerce/products") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          sku: string;
          title: string;
          price_cents: number;
        };
        // Backend ON CONFLICT upsert returns the EXISTING id for SKU-100
        const upserted: CommerceProductRecord = {
          ...products[0]!,
          sku: body.sku,
          title: body.title,
          price_cents: body.price_cents,
          updated_at: "2026-12-16T00:03:00Z",
        };
        products[0] = upserted;
        return makeJsonResponse({ ok: true, product: upserted }, 201);
      }
      if (url.endsWith("/pack-ops/commerce/products/export.csv") && method === "GET") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "text/csv; charset=utf-8" },
          text: async () => "SKU,Product Name,Price\nSKU-100,Starter Kit v2,35.00\n",
        } as unknown as Response;
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/packs", fetchMock as unknown as typeof fetch);
    await flushUi();

    // Switch to Active Room Workspace -> Creator Storyboard tab
    await host.container.click("Active Room Pack Workspace");
    await flushUi();

    expect(host.container.text()).toContain("Scene 5: Cold Open");

    // Transition csb_01: draft -> fact_checked -> approved -> exported
    await host.container.click("Mark Fact-Checked");
    await flushUi();
    expect(host.container.text()).toContain("fact_checked");

    await host.container.click("Approve Scene");
    await flushUi();
    expect(host.container.text()).toContain("approved");

    await host.container.click("Mark Exported");
    await flushUi();
    expect(host.container.text()).toContain("exported");
    expect(transitionsCalled).toEqual(["fact_checked", "approved", "exported"]);

    // Add new scene -> scene_no must be max(5) + 1 = 6 (NOT length + 1 = 2)
    await setInputByAriaLabel(host.container, "Scene title", "Demo Walkthrough");
    await submitFormContaining(host.container, "Add Scene");
    await flushUi();
    expect(createdSceneNo).toBe(6);
    expect(host.container.text()).toContain("Scene 6: Demo Walkthrough");

    // Register Asset License Ledger entry
    await changeSelectByAriaLabel(host.container, "Asset type", "font");
    await setInputByAriaLabel(host.container, "Asset title", "Inter Variable");
    await setInputByAriaLabel(host.container, "License name", "SIL OFL 1.1");
    await setInputByAriaLabel(host.container, "License URL", "https://scripts.sil.org/OFL");
    await setInputByAriaLabel(host.container, "Asset URI", "r2://assets/inter.woff2");
    await submitFormContaining(host.container, "Register Asset");
    await flushUi();
    expect(host.container.text()).toContain("Inter Variable");
    expect(host.container.text()).toContain("SIL OFL 1.1");
    expect(host.container.text()).toContain("r2://assets/inter.woff2");

    // Export SRT triggers Blob download + inline preview
    await host.container.click("Export SRT");
    await flushUi();
    expect(host.container.text()).toContain("00:00:00,000 --> 00:00:06,000");
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);

    // Switch to Commerce Catalog tab and upsert existing SKU-100 -> deduplicates by id
    await host.container.click("Commerce Catalog");
    await flushUi();
    expect(host.container.text()).toContain("Starter Kit v1");

    await setInputByAriaLabel(host.container, "Product SKU", "SKU-100");
    await setInputByAriaLabel(host.container, "Product title", "Starter Kit v2");
    await setInputByAriaLabel(host.container, "Price in cents", "3500");
    await submitFormContaining(host.container, "Add Product");
    await flushUi();

    expect(host.container.text()).toContain("Starter Kit v2");
    expect(host.container.text()).not.toContain("Starter Kit v1");
    const skuMatches = host.container.text().match(/SKU-100 ·/g) ?? [];
    expect(skuMatches).toHaveLength(1);

    // Export CSV triggers Blob download + inline preview
    await host.container.click("Export CSV");
    await flushUi();
    expect(host.container.text()).toContain("SKU,Product Name,Price");
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(2);
  });

  it("passes inline draft reply as final_reply on Support Approve Reply, handles rejected tickets via Save Revised Draft, and renders SLA Breached badge", async () => {
    const tickets: SupportTicketRecord[] = [
      {
        id: "stkt_pending_01",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        channel: "slack",
        requester_ref: "cust-1",
        subject: "Checkout webhook timeout",
        draft_reply: "Initial auto-draft",
        final_reply: null,
        approval_status: "pending",
        sla_due_at: "2026-12-15T23:00:00Z",
        sla_breached: 1,
        created_at: "2026-12-15T20:00:00Z",
        updated_at: "2026-12-15T20:00:00Z",
      },
      {
        id: "stkt_rejected_02",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        channel: "email",
        requester_ref: "cust-2",
        subject: "Invoice tax VAT ID",
        draft_reply: "Old rejected draft",
        final_reply: null,
        approval_status: "rejected",
        sla_due_at: "2026-12-17T12:00:00Z",
        sla_breached: 0,
        created_at: "2026-12-16T00:00:00Z",
        updated_at: "2026-12-16T00:00:00Z",
      },
    ];
    let capturedApproveBody: Record<string, unknown> | null = null;
    let capturedRevisedDraftBody: Record<string, unknown> | null = null;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ID,
              name: "support-room",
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
        return makeJsonResponse({ ok: true, packs: EIGHT_PACKS });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/packs`) && method === "GET") {
        return makeJsonResponse({ ok: true, installations: [], step_runs: [] });
      }
      if (url.endsWith("/pack-ops/support/tickets") && method === "GET") {
        return makeJsonResponse({ ok: true, tickets });
      }
      if (url.includes("/pack-ops/support/tickets/stkt_pending_01/approve") && method === "POST") {
        capturedApproveBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        tickets[0] = {
          ...tickets[0]!,
          approval_status: "approved",
          final_reply: String(capturedApproveBody.final_reply ?? ""),
        };
        return makeJsonResponse({ ok: true, ticket: tickets[0] });
      }
      if (url.includes("/pack-ops/support/tickets/stkt_rejected_02/draft") && method === "POST") {
        capturedRevisedDraftBody = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        tickets[1] = {
          ...tickets[1]!,
          draft_reply: String(capturedRevisedDraftBody.draft_reply ?? ""),
          approval_status: "pending",
        };
        return makeJsonResponse({ ok: true, ticket: tickets[1] });
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/packs", fetchMock as unknown as typeof fetch);
    await flushUi();

    await host.container.click("Active Room Pack Workspace");
    await flushUi();
    await host.container.click("Support SLA Inbox");
    await flushUi();

    // SLA Breached badge rendered for breached ticket (and only once since 2nd ticket has sla_breached: 0)
    const breachedBadges = host.container
      .all()
      .filter((node) => node.tagName === "span" && node.text() === "SLA Breached");
    expect(breachedBadges).toHaveLength(1);

    // Rejected ticket shows "Save Revised Draft" and NO second "Approve Reply" button
    const approveButtonsBefore = host.container
      .all()
      .filter((node) => node.tagName === "button" && node.text() === "Approve Reply");
    expect(approveButtonsBefore).toHaveLength(1);
    expect(host.container.text()).toContain("Save Revised Draft");

    // Edit inline reply on pending ticket and click "Approve Reply" directly without clicking "Save Draft"
    await setInputByAriaLabel(
      host.container,
      "Draft reply for Checkout webhook timeout",
      "Resolved: webhook timeout raised to 30s and retried.",
    );
    await host.container.click("Approve Reply");
    await flushUi();

    expect(capturedApproveBody).toEqual({
      final_reply: "Resolved: webhook timeout raised to 30s and retried.",
    });

    // Revise draft on rejected ticket -> calls /draft and transitions back to pending with Approve Reply enabled
    await setInputByAriaLabel(
      host.container,
      "Draft reply for Invoice tax VAT ID",
      "Updated VAT invoice attached for your accounting team.",
    );
    await host.container.click("Save Revised Draft");
    await flushUi();

    expect(capturedRevisedDraftBody).toEqual({
      draft_reply: "Updated VAT invoice attached for your accounting team.",
    });
    const approveButtonsAfter = host.container
      .all()
      .filter((node) => node.tagName === "button" && node.text() === "Approve Reply");
    expect(approveButtonsAfter).toHaveLength(1);
  });

  it("renders Education rubrics list and bounds draft_score to rubric max_score (50-point rubric never sends 88)", async () => {
    const rubrics: EducationRubricRecord[] = [
      {
        id: "erub_50pt",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        title: "Midterm Short Quiz",
        max_score: 50,
        criteria: [
          { name: "Concept Accuracy", points: 25 },
          { name: "Worked Steps", points: 25 },
        ],
        created_by: "usr_placeholder_w4_01",
        created_at: "2026-12-16T00:00:00Z",
      },
      {
        id: "erub_100pt",
        org_id: ORG_ID,
        room_id: ROOM_ID,
        title: "Final Project Essay",
        max_score: 100,
        criteria: [
          { name: "Thesis", points: 50 },
          { name: "Citations", points: 50 },
        ],
        created_by: "usr_placeholder_w4_01",
        created_at: "2026-12-16T00:00:00Z",
      },
    ];
    const submissions: EducationSubmissionRecord[] = [];
    const capturedSubmissions: Array<{ rubric_id: string; draft_score?: number }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        return makeJsonResponse({
          items: [
            {
              id: ROOM_ID,
              name: "edu-room",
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
        return makeJsonResponse({ ok: true, packs: EIGHT_PACKS });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/packs`) && method === "GET") {
        return makeJsonResponse({ ok: true, installations: [], step_runs: [] });
      }
      if (url.endsWith("/pack-ops/education/rubrics") && method === "GET") {
        return makeJsonResponse({ ok: true, rubrics });
      }
      if (url.endsWith("/pack-ops/education/submissions") && method === "GET") {
        return makeJsonResponse({ ok: true, submissions });
      }
      if (url.endsWith("/pack-ops/education/submissions") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          rubric_id: string;
          learner_ref: string;
          submission_text: string;
          draft_score?: number;
        };
        capturedSubmissions.push(body);
        const created: EducationSubmissionRecord = {
          id: `esub_0${capturedSubmissions.length}`,
          org_id: ORG_ID,
          room_id: ROOM_ID,
          rubric_id: body.rubric_id,
          learner_ref: body.learner_ref,
          submission_text: body.submission_text,
          draft_score: body.draft_score ?? null,
          draft_feedback: "Well-structured argument; awaiting instructor review.",
          review_status: "draft_graded",
          created_at: "2026-12-16T00:02:00Z",
        };
        return makeJsonResponse({ ok: true, submission: created }, 201);
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/packs", fetchMock as unknown as typeof fetch);
    await flushUi();

    await host.container.click("Active Room Pack Workspace");
    await flushUi();
    await host.container.click("Education Rubric");
    await flushUi();

    // Renders rubric title, max_score, and criteria count
    expect(host.container.text()).toContain("Midterm Short Quiz");
    expect(host.container.text()).toContain("Max score: 50 · 2 criteria");

    // Submit without touching score input -> defaults to 44 (Math.round(50 * 0.88)), NOT 88!
    await setInputByAriaLabel(host.container, "Submission excerpt", "Derivative proof steps.");
    await submitFormContaining(host.container, "Submit for Draft Grade");
    await flushUi();

    expect(capturedSubmissions).toHaveLength(1);
    expect(capturedSubmissions[0]?.rubric_id).toBe("erub_50pt");
    expect(capturedSubmissions[0]?.draft_score).not.toBe(88);
    expect(capturedSubmissions[0]?.draft_score).toBeLessThanOrEqual(50);
    expect(capturedSubmissions[0]?.draft_score).toBe(44);

    // Switch to 100-pt rubric, enter 92, then switch back to 50-pt rubric -> score clamps to 50
    await changeSelectByAriaLabel(host.container, "Select rubric", "erub_100pt");
    await flushUi();
    await setInputByAriaLabel(host.container, "Draft score", "92");
    await changeSelectByAriaLabel(host.container, "Select rubric", "erub_50pt");
    await flushUi();
    await setInputByAriaLabel(host.container, "Submission excerpt", "Second attempt.");
    await submitFormContaining(host.container, "Submit for Draft Grade");
    await flushUi();

    expect(capturedSubmissions).toHaveLength(2);
    expect(capturedSubmissions[1]?.rubric_id).toBe("erub_50pt");
    expect(capturedSubmissions[1]?.draft_score).toBe(50);
  });

  it("omits blank client_slug for CJK/1-char Agency client names and refreshes rooms, closes Custom Pack modal on Escape, and wires tablist arrow keys", async () => {
    let roomsList = [
      {
        id: ROOM_ID,
        name: "agency-hub",
        department_id: null,
        status: "active",
        created_at: "2026-12-16T00:00:00Z",
      },
    ];
    let roomsFetchCount = 0;
    const capturedClientPayloads: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url.includes("/rooms?") || url.endsWith("/rooms")) {
        roomsFetchCount += 1;
        return makeJsonResponse({ items: roomsList, next_cursor: null });
      }
      if (url.includes("/notifications")) return makeJsonResponse([]);
      if (url.endsWith("/packs") && !url.includes("/rooms/")) {
        return makeJsonResponse({ ok: true, packs: EIGHT_PACKS });
      }
      if (url.endsWith(`/rooms/${ROOM_ID}/packs`) && method === "GET") {
        return makeJsonResponse({ ok: true, installations: [], step_runs: [] });
      }
      if (url.endsWith("/pack-ops/agency/clients") && method === "GET") {
        return makeJsonResponse({ ok: true, clients: [] });
      }
      if (url.endsWith("/pack-ops/agency/clients") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedClientPayloads.push(body);
        const createdRoomId = `room_placeholder_client_${capturedClientPayloads.length}`;
        const clientName = String(body.client_name ?? "");
        const createdRoom = {
          id: createdRoomId,
          name: `Client: ${clientName}`,
          department_id: null,
          status: "active",
          created_at: "2026-12-16T00:03:00Z",
        };
        roomsList = [...roomsList, createdRoom];
        const client: AgencyClientRecord = {
          id: `agcl_0${capturedClientPayloads.length}`,
          org_id: ORG_ID,
          hub_room_id: ROOM_ID,
          client_name: clientName,
          client_slug: `client-auto-0${capturedClientPayloads.length}`,
          workspace_room_id: createdRoomId,
          status: "active",
          created_at: "2026-12-16T00:03:00Z",
          updated_at: "2026-12-16T00:03:00Z",
        };
        return makeJsonResponse({ ok: true, client, workspace_room: createdRoom }, 201);
      }
      return makeJsonResponse({ ok: true });
    });

    await renderInConsole("/app/packs", fetchMock as unknown as typeof fetch);
    await flushUi();

    // 1. Custom Pack modal opens and closes cleanly on Escape
    await host.container.click("Import Custom Pack JSON");
    await flushUi();
    expect(host.container.all().some((n) => n.attributes.role === "dialog")).toBe(true);

    await dispatchKeyDown(window, null, "Escape");
    await flushUi();
    expect(host.container.all().some((n) => n.attributes.role === "dialog")).toBe(false);

    // 2. Category filter pills keep plain <button> semantics (NOT role="tab")
    const commerceFilterBtn = host.container.button("Commerce");
    expect(commerceFilterBtn.attributes.role).toBeUndefined();

    // 3. Primary tablist ARIA wiring + ArrowRight keyboard navigation to workspace tab
    const galleryTab = host.container.all().find((n) => n.attributes.id === "w4-tab-gallery")!;
    expect(galleryTab.attributes.role).toBe("tab");
    expect(galleryTab.attributes["aria-controls"]).toBe("w4-tabpanel-gallery");
    expect(galleryTab.attributes.tabindex).toBe("0");

    await dispatchKeyDown(host.container, galleryTab, "ArrowRight");
    await flushUi();

    const workspacePanel = host.container
      .all()
      .find((n) => n.attributes.id === "w4-tabpanel-workspace");
    expect(workspacePanel?.attributes.role).toBe("tabpanel");

    // 4. Domain tablist ARIA wiring + switch to Agency Clients
    await host.container.click("Agency Clients");
    await flushUi();
    const agencyPanel = host.container
      .all()
      .find((n) => n.attributes.id === "w4-domain-tabpanel-agency");
    expect(agencyPanel?.attributes.role).toBe("tabpanel");

    // 5. Create CJK client ("東京スタジオ") and 1-char client ("A") with blank slug -> omits client_slug and refreshes rooms
    const roomsBefore = roomsFetchCount;
    await setInputByAriaLabel(host.container, "Client name", "東京スタジオ");
    await submitFormContaining(host.container, "Create Client Room");
    await flushUi();

    await setInputByAriaLabel(host.container, "Client name", "A");
    await submitFormContaining(host.container, "Create Client Room");
    await flushUi();

    expect(capturedClientPayloads).toEqual([{ client_name: "東京スタジオ" }, { client_name: "A" }]);
    expect("client_slug" in capturedClientPayloads[0]!).toBe(false);
    expect("client_slug" in capturedClientPayloads[1]!).toBe(false);
    expect(roomsFetchCount).toBeGreaterThanOrEqual(roomsBefore + 2);
    expect(host.container.text()).toContain("#Client: 東京スタジオ");
  });
});
