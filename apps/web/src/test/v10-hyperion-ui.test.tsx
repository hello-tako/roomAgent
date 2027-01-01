import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/kumiro";
import { clearSession, saveSession } from "../api/session";
import { getSession as probeSession, subscribeSession } from "../api/session-probe";
import {
  advanceSwarm,
  createCheckpoint,
  createKgEdge,
  createKgNode,
  createPinTask,
  createRoomBranch,
  createSiemSink,
  createSwarm,
  diffRoomBranch,
  exportFountain,
  flushSiemSink,
  generateComplianceBundle,
  importFountain,
  listCheckpoints,
  listComplianceBundles,
  listSiemSinks,
  listSwarms,
  listWatchdogIncidents,
  mergeRoomBranch,
  previewOcsfEvents,
  queryKg,
  resolveKgConflict,
  runWatchdogScan,
  submitSwarmBranch,
  validateLocalizationIcu,
  verifyComplianceBundle,
} from "../api/v10";
import * as v9Api from "../api/v9";
import { publishPublicReplay, runRubricEval, searchRoomMemory } from "../api/v9";
import { ConsoleLayout } from "../console/ConsoleLayout";
import { RoomHyperionStage } from "../console/RoomHyperionStage";
import { V10ComplianceWatchdogTab } from "../console/V10ComplianceWatchdogTab";
import { V9ControlCenterPage } from "../console/V9ControlCenterPage";
import { LandingLayout } from "../landing/LandingLayout";
import { LiveRoomHeroShowcase } from "../landing/LiveRoomHeroShowcase";
import { reportBackgroundError, subscribeBackgroundErrors } from "../shared/error-bus";
import { I18nProvider } from "../shared/i18n";
import { AgentState } from "../shared/motion/AgentState";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const ORG_ID = "org_v10_hyperion";
const ROOM_ID = "room_v10_hyperion";

let host: ReturnType<typeof mountHost>;
let storageMap: Map<string, string>;

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flushUi(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function findNode(container: Host, predicate: (node: Host) => boolean, desc: string): Host {
  const found = container.all().find(predicate);
  if (!found) throw new Error(`Missing node: ${desc}`);
  return found;
}

async function clickNode(container: Host, node: Host) {
  const ev = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

async function inputValue(container: Host, node: Host, value: string) {
  node.setAttribute("value", value);
  const ev = new Event("input", { bubbles: true });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

async function selectValue(container: Host, node: Host, value: string) {
  node.value = value;
  const ev = new Event("change", { bubbles: true });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

async function renderIntoHost(element: React.ReactNode) {
  await act(async () => {
    host.root.render(element);
  });
}

function patchEnv(reducedMotion = true) {
  storageMap = new Map<string, string>();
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
  if (!Object.getOwnPropertyDescriptor(Host.prototype, "nodeValue")) {
    Object.defineProperty(Host.prototype, "nodeValue", {
      configurable: true,
      get(this: Host) {
        return this.textContent;
      },
      set(this: Host, value: string | null) {
        this.textContent = value ?? "";
      },
    });
  }

  vi.stubGlobal("Element", Host);
  vi.stubGlobal("HTMLElement", Host);
  vi.stubGlobal("SVGElement", Host);
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));

  const attrs = new Map<string, string>([["data-theme", "light"]]);
  Object.assign(document.documentElement, {
    setAttribute: vi.fn((k: string, v: string) => {
      attrs.set(k, v);
    }),
    getAttribute: vi.fn((k: string) => attrs.get(k) ?? null),
    classList: {
      toggle: vi.fn(),
      add: vi.fn(),
      remove: vi.fn(),
    },
  });
  Object.assign(document, {
    getElementById: () => null,
    activeElement: null,
    querySelector: () => null,
    head: { appendChild: vi.fn() },
  });

  const media = Object.assign(new EventTarget(), {
    matches: reducedMotion,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const localStorageMock = {
    getItem: vi.fn((key: string) => storageMap.get(key) ?? null),
    setItem: vi.fn((key: string, val: string) => {
      storageMap.set(key, String(val));
    }),
    removeItem: vi.fn((key: string) => {
      storageMap.delete(key);
    }),
  };
  vi.stubGlobal("localStorage", localStorageMock);
  Object.assign(window, {
    location: {
      protocol: "https:",
      hostname: "console.kumiro.example",
      origin: "https://console.kumiro.example",
      pathname: "/app",
      search: "",
      hash: "",
      href: "https://console.kumiro.example/app",
      assign: vi.fn(),
      replace: vi.fn(),
    },
    matchMedia: vi.fn(() => media),
    localStorage: localStorageMock,
    scrollTo: vi.fn(),
    clearTimeout,
    setTimeout,
  });
}

describe("Kumiro V10 Hyperion UI & Bundle Architecture", () => {
  beforeEach(() => {
    host = mountHost();
    patchEnv(true);
    saveSession({
      orgId: ORG_ID,
      token: "tok_v10_hyperion_test",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      user: {
        id: "usr_v10_01",
        display_name: "Alex Rivera",
        email: "alex-demo@kumiro.example",
        provider: "github",
      },
      workspaces: [
        {
          id: ORG_ID,
          name: "Kumiro Core",
          slug: "kumiro-core",
          status: "active",
          role: "owner",
        },
      ],
    });
  });

  afterEach(async () => {
    clearSession();
    await act(async () => {
      host.root.unmount();
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("decouples error-bus, session-probe, lightweight AgentState SVG, and lazy ConsoleRoutes", async () => {
    const received: string[] = [];
    const unsub = subscribeBackgroundErrors((msg) => received.push(msg));
    reportBackgroundError(new Error("Background sync degraded"));
    expect(received).toEqual(["Background sync degraded"]);
    unsub();
    reportBackgroundError(new Error("After unsubscribe"));
    expect(received).toEqual(["Background sync degraded"]);

    const snapshots: number[] = [];
    const unsubSession = subscribeSession(() => snapshots.push(1));
    const current = await probeSession();
    expect(current?.user.id).toBe("usr_v10_01");
    unsubSession();
    expect(snapshots.length).toBeGreaterThanOrEqual(0);

    // Lightweight SVG AgentState (zero lottie) honoring reduced motion
    await renderIntoHost(<AgentState state="working" label="Thinking" />);
    const rootSpan = findNode(
      host.container,
      (n) => (n.attributes.class ?? "").includes("v8-state"),
      "v8-state wrapper",
    );
    expect(rootSpan.text()).toContain("Thinking");
    const svgs = host.container.all().filter((n) => n.tagName.toLowerCase() === "svg");
    expect(svgs.length).toBeGreaterThan(0);

    // Verify all 9 ConsoleRoutes pages are React.lazy()
    const routesSrc = readFileSync(resolve(__dirname, "../console/ConsoleRoutes.tsx"), "utf8");
    for (const mod of [
      "AuthFlowPages",
      "BillingAndSettingsPages",
      "CheckoutPage",
      "OnboardingPage",
      "OverviewPage",
      "McpOAuthConsentPage",
      "PullRequestsAndGovernancePages",
      "RoomPage",
      "TasksAndAgentsPages",
    ]) {
      expect(routesSrc).toContain(`import("./${mod}")`);
    }
    expect(routesSrc).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+["']\.\/RoomPage["']/m);
  });

  it("matches all V10 Wire Contracts (Swarms, Time-Travel, KG, Live Workflows, Compliance/SIEM/Watchdog) & V9 helpers 1:1", async () => {
    const calls: Array<{ url: string; method: string; body: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? init.body : null;
        calls.push({ url, method, body });

        if (url.endsWith("/export.fountain")) {
          return new Response("INT. STUDIO - DAY\n\nALEX\nShip it.", {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        }
        return makeJsonResponse({
          ok: true,
          swarms: [],
          swarm: {
            id: "sw_1",
            room_id: ROOM_ID,
            goal: "Ship V10",
            topology: "fan_out_debate_synthesize",
            stage: "fan_out",
            round: 1,
            max_rounds: 3,
            total_budget_microcents: 500000,
            spent_microcents: 0,
            branches: [],
            created_at: "2026-12-16T00:00:00Z",
          },
          branch: { id: "br_1", swarm_id: "sw_1", branch_key: "a", title: "A", lease_globs: ["*"] },
          checkpoints: [],
          checkpoint: {
            id: "cp_1",
            room_id: ROOM_ID,
            seq: 42,
            label: "pre-merge",
            digest_sha256: "sha256:abc",
          },
          branch_room: { id: "room_br_1", name: "branch-1" },
          planes: { messages: [], tasks: [], artifacts: [], memory: [] },
          merged_counts: { messages: 1, tasks: 1, artifacts: 0, memory: 0 },
          nodes: [],
          edges: [],
          conflicts: [],
          node: { id: "kg_1", kind: "decision", title: "Use SQLite", body: "Edge local" },
          edge: { id: "edge_1", from_node_id: "kg_1", to_node_id: "kg_2", relation: "supports" },
          imported_blocks: 3,
          task: { id: "task_pin_1", title: "Fix button contrast" },
          valid: true,
          issues: [],
          bundles: [],
          bundle: {
            id: "cb_1",
            profile: "eu_ai_act",
            signature_ed25519: "ed25519:sig",
            merkle_root: "sha256:root",
          },
          verified: true,
          signature_valid: true,
          sinks: [],
          sink: { id: "siem_1", provider: "datadog", endpoint_url: "https://siem.example/ingest" },
          flushed_events: 4,
          events: [],
          incidents: [],
          eval: {
            id: "eval_1",
            target_ref: "pr-418",
            score: 0.96,
            passed: true,
            created_at: "2026-12-16T00:00:00Z",
          },
          replay: {
            slug: "architecture-preview",
            url: "/replay/architecture-preview",
          },
          notes: [{ id: "mem_1", title: "Zero-trust invariant", body: "Always verify Ed25519" }],
          count: 1,
        });
      }),
    );

    await listSwarms(ORG_ID, ROOM_ID);
    await createSwarm(ORG_ID, ROOM_ID, {
      goal: "Ship V10",
      branches: [{ branch_key: "ui", title: "UI", lease_globs: ["apps/web/**"] }],
    });
    await submitSwarmBranch(ORG_ID, ROOM_ID, "sw_1", "ui", { summary: "Done" });
    await advanceSwarm(ORG_ID, ROOM_ID, "sw_1");

    await listCheckpoints(ORG_ID, ROOM_ID);
    await createCheckpoint(ORG_ID, ROOM_ID, { label: "pre-merge" });
    await createRoomBranch(ORG_ID, ROOM_ID, "cp_1", { name: "exp-1" });
    await diffRoomBranch(ORG_ID, ROOM_ID, "room_br_1");
    await mergeRoomBranch(ORG_ID, ROOM_ID, "room_br_1", {
      planes: ["crdt_docs", "tasks"],
    });

    await queryKg(ORG_ID, ROOM_ID, { q: "sqlite", kind: "decision" });
    await createKgNode(ORG_ID, ROOM_ID, {
      kind: "decision",
      key_slug: "sqlite-edge",
      title: "D1",
      content: "B1",
    });
    await createKgEdge(ORG_ID, ROOM_ID, {
      from_node_id: "kg_1",
      to_node_id: "kg_2",
      relation: "supports",
    });
    await resolveKgConflict(ORG_ID, ROOM_ID, "conf_1", {
      winning_node_id: "kg_1",
      rationale: "Latest ADR supersedes prior decision",
    });

    await importFountain(ORG_ID, ROOM_ID, { fountain_text: "INT. LAB - DAY\n" });
    const exported = await exportFountain(ORG_ID, ROOM_ID);
    expect(exported).toContain("INT. STUDIO");
    await createPinTask(ORG_ID, ROOM_ID, "pin_42", {
      title: "Fix button contrast",
    });
    await validateLocalizationIcu(ORG_ID, ROOM_ID, {
      source_locale: "en",
      target_locale: "vi",
      entries: [{ key: "nav.home", source: "Home", translation: "Trang chu" }],
    });

    await listComplianceBundles(ORG_ID);
    await generateComplianceBundle(ORG_ID, {
      framework: "eu_ai_act",
      window_days: 30,
      format: "both",
    });
    await verifyComplianceBundle(ORG_ID, { bundle_id: "cb_1" });
    await listSiemSinks(ORG_ID);
    await createSiemSink(ORG_ID, {
      provider: "datadog",
      name: "DD Prod",
      endpoint_url: "https://siem.example/ingest",
    });
    await flushSiemSink(ORG_ID, "siem_1");
    await previewOcsfEvents(ORG_ID);
    await listWatchdogIncidents(ORG_ID, ROOM_ID);
    await runWatchdogScan(ORG_ID, ROOM_ID, {
      dry_run: true,
      simulate_fault: "expired_lease",
    });

    await runRubricEval(ORG_ID, ROOM_ID, {
      target_ref: "pr-418",
      candidate: { summary: "Clean diff" },
    });
    await publishPublicReplay(ORG_ID, ROOM_ID, { title: "Launch Replay" });
    const memHits = await searchRoomMemory(ORG_ID, ROOM_ID, "Ed25519");
    expect(memHits.notes).toHaveLength(1);

    const methodsAndPaths = calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
    expect(methodsAndPaths).toEqual(
      expect.arrayContaining([
        `GET /orgs/${ORG_ID}/rooms/${ROOM_ID}/swarms`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/swarms`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/swarms/sw_1/branches/ui/submit`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/swarms/sw_1/advance`,
        `GET /orgs/${ORG_ID}/rooms/${ROOM_ID}/checkpoints`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/checkpoints`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/checkpoints/cp_1/branch`,
        `GET /orgs/${ORG_ID}/rooms/${ROOM_ID}/branches/room_br_1/diff`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/branches/room_br_1/merge`,
        `GET /orgs/${ORG_ID}/rooms/${ROOM_ID}/kg/query`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/kg/nodes`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/kg/edges`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/kg/conflicts/conf_1/resolve`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/creator/screenplay/import-fountain`,
        `GET /orgs/${ORG_ID}/rooms/${ROOM_ID}/creator/screenplay/export.fountain`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/pins/pin_42/create-task`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/pack-ops/localization/icu-validate`,
        `GET /orgs/${ORG_ID}/compliance/evidence-bundles`,
        `POST /orgs/${ORG_ID}/compliance/evidence-bundles`,
        `POST /orgs/${ORG_ID}/compliance/evidence-bundles/verify`,
        `GET /orgs/${ORG_ID}/enterprise/siem-sinks`,
        `POST /orgs/${ORG_ID}/enterprise/siem-sinks`,
        `POST /orgs/${ORG_ID}/enterprise/siem-sinks/siem_1/flush`,
        `GET /orgs/${ORG_ID}/enterprise/siem-sinks/ocsf-preview`,
        `GET /orgs/${ORG_ID}/rooms/${ROOM_ID}/watchdog/incidents`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/watchdog/scan`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/evals/run`,
        `POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/replays`,
        `GET /orgs/${ORG_ID}/rooms/${ROOM_ID}/memory/search`,
      ]),
    );
  });

  it("renders 3-tab Demo Showcase on Landing, global ThemeToggle only, and translate='no' on LandingLayout", async () => {
    await renderIntoHost(
      <MemoryRouter initialEntries={["/"]}>
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <LandingLayout>
                <LiveRoomHeroShowcase />
              </LandingLayout>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    await flushUi();

    const landingRoot = findNode(
      host.container,
      (n) => (n.attributes.class ?? "").includes("v8-landing"),
      "v8-landing shell",
    );
    expect(landingRoot.attributes.translate).toBe("no");
    expect(landingRoot.attributes.class).toContain("notranslate");

    // Verify all 3 streamlined Demo tabs exist (M2 T032) and legacy 5-tab V10 jargon is absent
    for (const tabId of ["personal", "coding", "content"]) {
      findNode(host.container, (n) => n.attributes["data-testid"] === `hero-tab-${tabId}`, tabId);
    }
    expect(
      host.container
        .all()
        .some((n) => n.attributes["data-testid"] === "hero-demo-badge" && n.text() === "Demo"),
    ).toBe(true);

    const codingTab = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "hero-tab-coding",
      "Coding tab",
    );
    await clickNode(host.container, codingTab);
    expect(host.container.text()).not.toContain("Tarjan SCC");
    expect(host.container.text()).not.toContain("V10 LIVE");

    const contentTab = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "hero-tab-content",
      "Content tab",
    );
    await clickNode(host.container, contentTab);
    expect(host.container.text()).not.toContain("EU AI Act");

    // Verify no dead /replay/architecture-preview CTA or standalone showcase theme toggle
    expect(
      host.container
        .all()
        .some(
          (n) =>
            n.attributes["data-testid"] === "showcase-replay-cta" ||
            n.attributes["data-testid"] === "showcase-theme-toggle" ||
            n.attributes.href === "/replay/architecture-preview",
        ),
    ).toBe(false);

    // Single global header ThemeToggle switches document theme
    const themeToggleBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "theme-toggle",
      "Global theme toggle",
    );
    await clickNode(host.container, themeToggleBtn);
    expect(document.documentElement.setAttribute).toHaveBeenCalledWith("data-theme", "dark");
  });

  it("renders compact 5-Hub sidebar and Cmd+K Omni-Bar v2 with async cross-room search & 9 labeled actions", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/auth/me")) {
          return makeJsonResponse({
            user: {
              id: "usr_v10_01",
              display_name: "Alex Rivera",
              email: "alex-demo@kumiro.example",
              provider: "github",
            },
            workspaces: [
              {
                id: ORG_ID,
                name: "Kumiro Core",
                slug: "kumiro-core",
                status: "active",
                role: "owner",
              },
            ],
          });
        }
        if (
          url.includes(`/orgs/${ORG_ID}/rooms`) &&
          !url.includes("/tasks") &&
          !url.includes("/artifacts") &&
          !url.includes("/memory") &&
          !url.includes("/kg/")
        ) {
          return makeJsonResponse({
            items: [
              {
                id: ROOM_ID,
                name: "hyperion-launch",
                department_id: null,
                status: "active",
                created_at: "2026-12-16T00:00:00Z",
              },
            ],
          });
        }
        if (url.includes("/tasks")) {
          return makeJsonResponse({
            items: [
              {
                id: "task_1",
                room_id: ROOM_ID,
                title: "Audit Ed25519 compliance receipt",
                state: "in_progress",
              },
            ],
          });
        }
        if (url.includes("/artifacts")) {
          return makeJsonResponse({
            items: [
              {
                id: "art_1",
                room_id: ROOM_ID,
                title: "Ed25519 Merkle Spec",
                kind: "markdown",
              },
            ],
          });
        }
        if (url.includes("/memory/search")) {
          return makeJsonResponse({
            notes: [
              {
                id: "mem_1",
                title: "Ed25519 key rotation note",
                body: "Rotated monthly",
              },
            ],
            count: 1,
          });
        }
        if (url.includes("/kg/query")) {
          return makeJsonResponse({
            nodes: [
              {
                id: "kg_1",
                room_id: ROOM_ID,
                kind: "adr",
                title: "ADR: Ed25519 JCS Canonicalization",
                body: "RFC 8785",
              },
            ],
            edges: [],
            conflicts: [],
          });
        }
        if (url.includes("/employees")) {
          return makeJsonResponse({
            items: [
              {
                id: "emp_1",
                display_name: "Ed25519 Security Critic",
                role: "critic",
                status: "online",
              },
            ],
          });
        }
        return makeJsonResponse({ ok: true, notifications: [], count: 0 });
      }),
    );

    await renderIntoHost(
      <MemoryRouter initialEntries={[`/app/rooms/${ROOM_ID}`]}>
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <Routes>
                <Route path="/app/*" element={<ConsoleLayout />}>
                  <Route path="rooms/:roomId" element={<div data-testid="room-outlet">Room</div>} />
                  <Route path="*" element={<div>Other</div>} />
                </Route>
              </Routes>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    await flushUi(10);

    // 7 streamlined core sidebar items exist (M2 T026 IA); legacy hubs/wave items are hidden
    for (const itemId of [
      "overview",
      "rooms",
      "agents",
      "tasks",
      "integrations",
      "billing",
      "settings",
    ]) {
      findNode(host.container, (n) => n.attributes["data-testid"] === `nav-item-${itemId}`, itemId);
    }
    expect(storageMap.size).toBeGreaterThanOrEqual(0);

    // Open Omni-Bar via Cmd+K
    const kd = new Event("keydown", { bubbles: true, cancelable: true }) as Event & {
      metaKey?: boolean;
      key?: string;
    };
    kd.metaKey = true;
    kd.key = "k";
    await act(async () => {
      window.dispatchEvent(kd);
    });
    await flushUi();

    const paletteText = host.container.text();
    for (const label of ["Create New Room", "Add agent", "Switch Theme"]) {
      expect(paletteText).toContain(label);
    }
    for (const removed of [
      "Open V9/V10 Control Tab",
      "Launch Swarm Run",
      "Create Time-Travel Checkpoint",
    ]) {
      expect(paletteText).not.toContain(removed);
    }

    // Type query to trigger debounced async cross-room search
    const searchInput = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "Command palette search",
      "Omni-Bar search input",
    );
    await inputValue(host.container, searchInput, "Ed25519");
    for (let attempt = 0; attempt < 15; attempt += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 60));
      });
      if (host.container.text().includes("Audit Ed25519 compliance receipt")) break;
    }
    await flushUi(4);

    const searchResultText = host.container.text();
    expect(searchResultText).toContain("Audit Ed25519 compliance receipt");
    expect(searchResultText).toContain("ADR: Ed25519 JCS Canonicalization");
    expect(searchResultText).toContain("Ed25519 Security Critic");
  });

  it("operates RoomHyperionStage across Swarm DAG, Time-Travel, Knowledge Graph, and Live Stage modes", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push(`${method} ${new URL(url).pathname}`);

        if (url.includes("/swarms") && method === "GET") {
          return makeJsonResponse({
            swarms: [
              {
                id: "sw_demo_1",
                room_id: ROOM_ID,
                goal: "Refactor checkout pipeline",
                topology: "fan_out_debate_synthesize",
                stage: "parallel_execute",
                round: 1,
                max_rounds: 3,
                total_budget_microcents: 600000,
                spent_microcents: 210000,
                branches: [
                  {
                    id: "b1",
                    swarm_id: "sw_demo_1",
                    branch_key: "frontend",
                    title: "Frontend checkout",
                    lease_globs: ["apps/web/**"],
                    allocated_microcents: 300000,
                    spent_microcents: 120000,
                    role: "executor",
                    status: "completed",
                    summary: "Ready",
                    critique_notes: null,
                    artifact_id: null,
                    worktree_receipt_sha256: "sha256:1122",
                  },
                  {
                    id: "b2",
                    swarm_id: "sw_demo_1",
                    branch_key: "critic",
                    title: "Security critic",
                    lease_globs: ["apps/web/**"],
                    allocated_microcents: 300000,
                    spent_microcents: 90000,
                    role: "critic",
                    status: "running",
                    summary: null,
                    critique_notes: null,
                    artifact_id: null,
                    worktree_receipt_sha256: null,
                  },
                ],
                created_at: "2026-12-16T00:00:00Z",
              },
            ],
          });
        }
        if (url.includes("/swarms") && method === "POST" && url.endsWith("/advance")) {
          return makeJsonResponse({
            swarm: {
              id: "sw_demo_1",
              room_id: ROOM_ID,
              goal: "Refactor checkout pipeline",
              topology: "fan_out_debate_synthesize",
              stage: "critique_debate",
              round: 2,
              max_rounds: 3,
              total_budget_microcents: 600000,
              spent_microcents: 240000,
              branches: [],
              created_at: "2026-12-16T00:00:00Z",
            },
          });
        }
        if (url.includes("/checkpoints") && method === "GET") {
          return makeJsonResponse({
            checkpoints: [
              {
                id: "cp_41",
                room_id: ROOM_ID,
                seq: 41,
                label: "Release Candidate",
                digest_sha256: "sha256:cp41",
                created_at: "2026-12-16T00:00:00Z",
              },
            ],
          });
        }
        if (url.includes("/checkpoints") && method === "POST") {
          return makeJsonResponse({
            checkpoint: {
              id: "cp_42",
              room_id: ROOM_ID,
              seq: 42,
              label: "Manual Checkpoint",
              digest_sha256: "sha256:cp42",
              created_at: "2026-12-16T01:00:00Z",
            },
          });
        }
        if (url.includes("/branches") && method === "POST" && !url.endsWith("/merge")) {
          return makeJsonResponse({
            branch_room: {
              id: "room_branch_99",
              name: "speculative-branch",
              parent_room_id: ROOM_ID,
            },
          });
        }
        if (url.includes("/branches/") && url.endsWith("/diff")) {
          return makeJsonResponse({
            planes: {
              messages: [{ id: "m1", summary: "+1 message" }],
              tasks: [{ id: "t1", summary: "+1 task" }],
              artifacts: [],
              memory: [],
            },
          });
        }
        if (url.includes("/branches/") && url.endsWith("/merge")) {
          return makeJsonResponse({
            merged_counts: { messages: 1, tasks: 1, artifacts: 0, memory: 0 },
          });
        }
        if (url.includes("/kg/query")) {
          return makeJsonResponse({
            nodes: [
              {
                id: "kg_dec_1",
                room_id: ROOM_ID,
                kind: "decision",
                title: "Dodo Payments Merchant of Record",
                body: "Use Dodo Payments with 14-day trial",
                confidence: 0.98,
                created_at: "2026-12-16T00:00:00Z",
              },
            ],
            edges: [],
            conflicts: [
              {
                id: "conf_9",
                node_a_id: "kg_dec_1",
                node_b_id: "kg_dec_2",
                reason: "Conflicting retry backoff",
                status: "open",
              },
            ],
          });
        }
        if (url.includes("/evals/run")) {
          return makeJsonResponse({
            eval: {
              id: "ev_99",
              target_ref: "stage-draft",
              score: 0.95,
              passed: true,
              created_at: "2026-12-16T00:00:00Z",
            },
          });
        }
        if (url.includes("/replays")) {
          return makeJsonResponse({
            replay: {
              slug: "hyperion-live-99",
              url: "/replay/hyperion-live-99",
            },
          });
        }
        if (url.includes("/figma/pins") && method === "GET") {
          return makeJsonResponse({
            pins: [
              {
                id: "pin_live_stage_1",
                frame_name: "Hero CTA",
                figma_node_id: "12:34",
                x_pct: 40,
                y_pct: 55,
                comment: "Tighten hero spacing",
                assignee_agent: "Claude Code",
                status: "open",
              },
            ],
          });
        }
        if (url.includes("/pins/") && url.endsWith("/create-task")) {
          return makeJsonResponse({
            task_id: "task_pin_9",
            task: { id: "task_pin_9", title: "Tighten hero spacing" },
          });
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    const wrap = (mode: "swarm" | "timetravel" | "kg" | "live") => (
      <MemoryRouter>
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <RoomHyperionStage
                orgId={ORG_ID}
                roomId={ROOM_ID}
                roomName="hyperion-launch"
                mode={mode}
                graph={{
                  nodes: [
                    { id: "t1", key: "KMR-1", title: "Build DAG", state: "done" },
                    { id: "t2", key: "KMR-2", title: "Verify Eval", state: "in_progress" },
                  ],
                  edges: [{ from: "t1", to: "t2" }],
                }}
              />
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>
    );

    // 1. Swarm & DAG mode
    await renderIntoHost(wrap("swarm"));
    await flushUi(8);
    findNode(host.container, (n) => n.attributes["data-testid"] === "v10-dag-svg", "DAG SVG");
    expect(host.container.text()).toContain("Refactor checkout pipeline");
    const advBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "advance-swarm-sw_demo_1",
      "Advance swarm button",
    );
    await clickNode(host.container, advBtn);
    await flushUi();
    expect(calls).toContain(`POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/swarms/sw_demo_1/advance`);

    // 2. Time-Travel mode
    await renderIntoHost(wrap("timetravel"));
    await flushUi(8);
    const cpInput = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "Checkpoint label",
      "Checkpoint label input",
    );
    await inputValue(host.container, cpInput, "pre-hyperion-merge");
    const cpForm = findNode(
      host.container,
      (n) => n.tagName.toLowerCase() === "form" && n.all().includes(cpInput),
      "Checkpoint form",
    );
    const cpSubmit = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(cpSubmit, "target", { value: cpForm });
    await act(async () => {
      host.container.dispatchEvent(cpSubmit);
    });
    await flushUi();
    expect(calls).toContain(`POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/checkpoints`);

    const brInput = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "Branch room name",
      "Branch name input",
    );
    await inputValue(host.container, brInput, "exp-dpop");
    const brForm = findNode(
      host.container,
      (n) => n.tagName.toLowerCase() === "form" && n.all().includes(brInput),
      "Branch form",
    );
    const brSubmit = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(brSubmit, "target", { value: brForm });
    await act(async () => {
      host.container.dispatchEvent(brSubmit);
    });
    await flushUi(8);
    expect(
      calls.some(
        (c) =>
          c.startsWith(`POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/checkpoints/`) &&
          c.endsWith("/branch"),
      ),
    ).toBe(true);

    // 3. Knowledge Graph mode
    await renderIntoHost(wrap("kg"));
    await flushUi(8);
    expect(host.container.text()).toContain("Dodo Payments Merchant of Record");
    const resolveBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "resolve-conflict-conf_9",
      "Resolve KG conflict button",
    );
    await clickNode(host.container, resolveBtn);
    await flushUi();
    expect(calls).toContain(`POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/kg/conflicts/conf_9/resolve`);

    // 4. Live Stage mode
    await renderIntoHost(wrap("live"));
    await flushUi(8);
    const evalBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "run-rubric-eval-btn",
      "Run Rubric Eval button",
    );
    await clickNode(host.container, evalBtn);
    await flushUi();
    expect(calls).toContain(`POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/evals/run`);

    const replayBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "publish-public-replay-btn",
      "Publish Public Replay button",
    );
    await clickNode(host.container, replayBtn);
    await flushUi();
    expect(calls).toContain(`POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/replays`);

    const pinBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "pin-create-task-btn",
      "Pin Create Task button",
    );
    await clickNode(host.container, pinBtn);
    await flushUi();
    expect(
      calls.some(
        (c) =>
          c.startsWith(`POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/pins/`) && c.endsWith("/create-task"),
      ),
    ).toBe(true);
  });

  it("renders 5th Control Center tab via ?tab=compliance and executes Ed25519 verify, SIEM flush & Chaos Dry-Run", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push(`${method} ${new URL(url).pathname}`);

        if (url.includes("/compliance/evidence-bundles") && method === "GET") {
          return makeJsonResponse({
            bundles: [
              {
                id: "bnd_eu_01",
                framework: "eu_ai_act",
                window_days: 30,
                merkle_root_sha256: "sha256:eua1001",
                bundle_jcs_sha256: "sha256:jcs1001",
                ed25519_sig_b64: "ed25519:sig001",
                controls_covered: 24,
                created_at: "2026-12-16T00:00:00Z",
              },
            ],
          });
        }
        if (url.includes("/compliance/evidence-bundles/verify")) {
          return makeJsonResponse({
            verified: true,
            bundle_jcs_sha256: "sha256:jcs1001",
            checks: { ed25519_signature: true, jcs_canonical: true, merkle_root: true },
          });
        }
        if (url.includes("/compliance/evidence-bundles") && method === "POST") {
          return makeJsonResponse({
            bundle: {
              id: "bnd_soc2_02",
              framework: "soc2_type2",
              window_days: 30,
              merkle_root_sha256: "sha256:soc2002",
              bundle_jcs_sha256: "sha256:jcs2002",
              ed25519_sig_b64: "ed25519:sig002",
              controls_covered: 28,
              created_at: "2026-12-16T02:00:00Z",
            },
            payload_json: { framework: "soc2_type2" },
            markdown_report: "# SOC 2 Evidence",
          });
        }
        if (url.includes("/enterprise/siem-sinks/ocsf-preview")) {
          return makeJsonResponse({
            events: [
              {
                class_uid: 6003,
                class_name: "API Activity",
                severity: "Informational",
                metadata: { version: "1.1.0", product: { name: "Kumiro" } },
              },
            ],
          });
        }
        if (url.includes("/enterprise/siem-sinks") && method === "GET") {
          return makeJsonResponse({
            sinks: [
              {
                id: "sink_dd_1",
                provider: "datadog",
                name: "Datadog EU",
                endpoint_url: "https://http-intake.logs.datadoghq.example/api/v2/logs",
                status: "active",
                last_flushed_at: "2026-12-16T00:00:00Z",
                delivered_count: 88,
              },
            ],
          });
        }
        if (url.includes("/watchdog/incidents")) {
          return makeJsonResponse({
            incidents: [
              {
                id: "wd_1",
                room_id: ROOM_ID,
                fault_kind: "expired_lease",
                severity: "high",
                status: "remediated",
                summary: "Released stale lease on apps/web/src/App.tsx",
                remediation_action: "Revoked stale fencing token",
                detected_at: "2026-12-16T01:00:00Z",
              },
            ],
          });
        }
        if (url.includes("/watchdog/scan")) {
          return makeJsonResponse({
            resilience_score: 99,
            dry_run: true,
            findings: [{ fault_kind: "expired_lease", remediated: true }],
            incidents_created: [
              {
                id: "wd_drill_2",
                room_id: ROOM_ID,
                fault_kind: "expired_lease",
                severity: "medium",
                status: "dry_run",
                summary: "Dry-run fault drill verified self-healing path",
                remediation_action: "Simulated lease fencing",
                detected_at: "2026-12-16T02:00:00Z",
              },
            ],
          });
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    // Direct standalone test of V10ComplianceWatchdogTab
    await renderIntoHost(
      <MemoryRouter>
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <V10ComplianceWatchdogTab
                orgId={ORG_ID}
                rooms={[
                  {
                    id: ROOM_ID,
                    name: "hyperion-launch",
                    department_id: null,
                    status: "active",
                    created_at: "2026-12-16T00:00:00Z",
                  },
                ]}
                selectedRoomId={ROOM_ID}
                onSelectRoomId={() => {}}
              />
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    await flushUi(8);

    const text = host.container.text();
    expect(text).toContain("EU AI Act");
    expect(text).toContain("sha256:jcs1001");
    expect(text).toContain("sha256:eua1001");
    expect(text).toContain("Datadog EU");
    expect(text).toContain("API Activity");
    expect(text).toContain("Released stale lease");

    // Verify Ed25519 bundle
    const verifyBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "verify-bundle-bnd_eu_01",
      "Verify Ed25519 bundle button",
    );
    await clickNode(host.container, verifyBtn);
    await flushUi();
    expect(calls).toContain(`POST /orgs/${ORG_ID}/compliance/evidence-bundles/verify`);
    expect(host.container.text()).toContain("Ed25519");

    // Generate new bundle
    const genBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "generate-compliance-bundle-btn",
      "Generate compliance bundle button",
    );
    const genForm = host.container
      .all()
      .find((n) => n.tagName.toLowerCase() === "form" && n.all().includes(genBtn));
    if (genForm) {
      const genSubmit = new Event("submit", { bubbles: true, cancelable: true });
      Object.defineProperty(genSubmit, "target", { value: genForm });
      await act(async () => {
        host.container.dispatchEvent(genSubmit);
      });
    } else {
      await clickNode(host.container, genBtn);
    }
    await flushUi();
    expect(calls).toContain(`POST /orgs/${ORG_ID}/compliance/evidence-bundles`);

    // Run Chaos Fault Drill (Dry-Run)
    const drillBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "run-chaos-drill-btn",
      "Chaos drill button",
    );
    await clickNode(host.container, drillBtn);
    await flushUi();
    expect(calls).toContain(`POST /orgs/${ORG_ID}/rooms/${ROOM_ID}/watchdog/scan`);

    // Also verify V9ControlCenterPage parses ?tab=compliance
    const controlSrc = readFileSync(
      resolve(__dirname, "../console/V9ControlCenterPage.tsx"),
      "utf8",
    );
    expect(controlSrc).toContain("useSearchParams");
    expect(controlSrc).toContain('"compliance"');
    expect(controlSrc).toContain('import("./V10ComplianceWatchdogTab")');
    expect(typeof V9ControlCenterPage).toBe("function");
  });

  it("hardens RoomHyperionStage contracts (disjoint globs, terminal swarms, spent=0, KG dual resolve & slug trim, Time-Travel preview/merge guards, empty pins, 120-char pin title, 409 EVAL_GATE_FAILED)", async () => {
    const bodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    let ttDisabled = false;
    let returnEmptyPins = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        const method = init?.method ?? "GET";
        if (typeof init?.body === "string") {
          bodies.push({ path: u.pathname, body: JSON.parse(init.body) as Record<string, unknown> });
        }
        if (u.pathname.endsWith("/swarms") && method === "GET") {
          return makeJsonResponse({
            swarms: [
              {
                id: "sw_done",
                room_id: ROOM_ID,
                goal: "Cancelled run",
                topology: "tournament",
                stage: "cancelled",
                round: 1,
                max_rounds: 2,
                total_budget_microcents: 100000,
                spent_microcents: 0,
                branches: [
                  {
                    id: "b_sub",
                    swarm_id: "sw_done",
                    branch_key: "a",
                    title: "Submitted",
                    lease_globs: ["a/**"],
                    allocated_microcents: 50000,
                    spent_microcents: 0,
                    role: "executor",
                    status: "submitted",
                  },
                  {
                    id: "b_crit",
                    swarm_id: "sw_done",
                    branch_key: "b",
                    title: "Critiqued",
                    lease_globs: ["b/**"],
                    allocated_microcents: 50000,
                    spent_microcents: 0,
                    role: "critic",
                    status: "critiqued",
                  },
                  {
                    id: "b_trip",
                    swarm_id: "sw_done",
                    branch_key: "c",
                    title: "Tripped",
                    lease_globs: ["c/**"],
                    allocated_microcents: 50000,
                    spent_microcents: 0,
                    role: "executor",
                    status: "budget_tripped",
                  },
                  {
                    id: "b_fail",
                    swarm_id: "sw_done",
                    branch_key: "d",
                    title: "Failed",
                    lease_globs: ["d/**"],
                    allocated_microcents: 50000,
                    spent_microcents: 0,
                    role: "executor",
                    status: "failed",
                  },
                ],
                created_at: "2026-12-16T00:00:00Z",
              },
              {
                id: "sw_active",
                room_id: ROOM_ID,
                goal: "Active run",
                topology: "fan_out_debate_synthesize",
                stage: "parallel_execute",
                round: 1,
                max_rounds: 2,
                total_budget_microcents: 100000,
                spent_microcents: 0,
                branches: [
                  {
                    id: "b_run",
                    swarm_id: "sw_active",
                    branch_key: "run",
                    title: "Running branch",
                    lease_globs: ["apps/web/src/console/**"],
                    allocated_microcents: 100000,
                    spent_microcents: 0,
                    role: "executor",
                    status: "running",
                  },
                ],
                created_at: "2026-12-16T00:00:00Z",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/submit") && method === "POST") {
          return makeJsonResponse({
            swarm: {
              id: "sw_active",
              room_id: ROOM_ID,
              goal: "Active run",
              topology: "fan_out_debate_synthesize",
              stage: "parallel_execute",
              round: 1,
              max_rounds: 2,
              total_budget_microcents: 100000,
              spent_microcents: 0,
              branches: [],
              created_at: "2026-12-16T00:00:00Z",
            },
            branch: { id: "b_run", swarm_id: "sw_active", branch_key: "run", title: "Running" },
          });
        }
        if (u.pathname.endsWith("/checkpoints") && method === "GET") {
          if (ttDisabled) {
            return makeJsonResponse({ error: { code: "FEATURE_DISABLED", message: "Off" } }, 404);
          }
          return makeJsonResponse({
            checkpoints: [{ id: "cp_1", room_id: ROOM_ID, label: "base", at_seq: 10 }],
            branches: [
              {
                id: "rbr_merged",
                parent_room_id: ROOM_ID,
                branch_room_id: "room_merged",
                checkpoint_id: "cp_1",
                name: "already-merged",
                branch_mode: "speculative",
                status: "merged",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/kg/query") && method === "GET") {
          return makeJsonResponse({
            nodes: [
              {
                id: "n_exist",
                kind: "decision",
                scope_level: "room",
                key_slug: "retry-policy",
                title: "Exponential Backoff",
                content: "2x",
              },
              {
                id: "n_chal",
                kind: "decision",
                scope_level: "room",
                key_slug: "retry-policy",
                title: "Linear Backoff",
                content: "1x",
              },
            ],
            edges: [],
            conflicts: [
              {
                id: "c_both",
                existing_node_id: "n_exist",
                challenger_node_id: "n_chal",
                reason: "Retry conflict",
                status: "open",
              },
              {
                id: "c_missing",
                existing_node_id: "n_exist",
                challenger_node_id: "",
                reason: "Missing challenger",
                status: "open",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/kg/nodes") && method === "POST") {
          return makeJsonResponse({
            node: {
              id: "n_new",
              kind: "decision",
              scope_level: "room",
              key_slug: "ok",
              title: "x",
              content: "y",
            },
            detected_conflicts: [],
          });
        }
        if (u.pathname.endsWith("/figma/pins") && method === "GET") {
          return makeJsonResponse({
            pins: returnEmptyPins
              ? []
              : [
                  {
                    id: "pin_long",
                    frame_name: "Canvas",
                    figma_node_id: "1:1",
                    x_pct: 50,
                    y_pct: 50,
                    comment: "X".repeat(200),
                    assignee_agent: "Claude",
                    status: "open",
                  },
                ],
          });
        }
        if (u.pathname.endsWith("/create-task") && method === "POST") {
          return makeJsonResponse({ task_id: "tsk_trunc" });
        }
        if (u.pathname.endsWith("/evals/run") && method === "POST") {
          return makeJsonResponse({
            eval: { id: "ev_1", score: 91, threshold: 85, passed: true, rationale: "Clean" },
          });
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    const onNav = vi.fn();
    const renderStage = (mode: "swarm" | "timetravel" | "kg" | "live", key: string = mode) =>
      renderIntoHost(
        <MemoryRouter>
          <ThemeProvider>
            <I18nProvider>
              <ToastProvider>
                <RoomHyperionStage
                  key={key}
                  orgId={ORG_ID}
                  roomId={ROOM_ID}
                  roomName="release"
                  mode={mode}
                  graph={{ nodes: [], edges: [] }}
                  onNavigateBranch={onNav}
                />
              </ToastProvider>
            </I18nProvider>
          </ThemeProvider>
        </MemoryRouter>,
      );

    // Swarm checks
    await renderStage("swarm");
    await flushUi(8);
    const globA = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "Executor lease globs",
      "globA",
    );
    const globB = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "Critic lease globs",
      "globB",
    );
    expect(globA.value).toBe("apps/web/src/console/**");
    expect(globB.value).toBe("apps/web/src/test/**");
    const cancelledAdv = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "advance-swarm-sw_done",
      "cancelled advance",
    );
    expect("disabled" in cancelledAdv.attributes).toBe(true);
    const submitBtns = host.container
      .all()
      .filter((n) => n.tagName === "button" && n.text() === "Submit");
    expect(submitBtns).toHaveLength(1);
    await clickNode(host.container, submitBtns[0]!);
    await flushUi();
    expect(bodies.find((b) => b.path.endsWith("/submit"))?.body.spent_microcents).toBe(0);

    // Time-Travel checks: merged branch disables merge
    await renderStage("timetravel", "tt-live");
    await flushUi(8);
    const mergeBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "merge-selected-planes-btn",
      "merge btn",
    );
    expect("disabled" in mergeBtn.attributes).toBe(true);

    // Time-Travel disabled renders honest unavailable state with no preview branch open button
    ttDisabled = true;
    await renderStage("timetravel", "tt-prev");
    await flushUi(8);
    expect(
      host.container.all().find((n) => n.attributes["data-testid"] === "open-selected-branch-btn"),
    ).toBeUndefined();
    expect(host.container.text().toLowerCase()).toContain("not enabled for this workspace");

    // KG checks
    await renderStage("kg");
    await flushUi(8);
    const keepExist = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "resolve-conflict-c_both",
      "keep existing",
    );
    const keepChal = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "resolve-conflict-challenger-c_both",
      "keep challenger",
    );
    expect(keepExist.text()).toContain("Keep Existing");
    expect(keepExist.text()).toContain("Exponential Backoff");
    expect(keepChal.text()).toContain("Keep Challenger");
    expect(keepChal.text()).toContain("Linear Backoff");
    const missingChal = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "resolve-conflict-challenger-c_missing",
      "missing challenger",
    );
    expect("disabled" in missingChal.attributes).toBe(true);
    await clickNode(host.container, keepChal);
    await flushUi();
    expect(bodies.find((b) => b.path.endsWith("/c_both/resolve"))?.body.winning_node_id).toBe(
      "n_chal",
    );

    const kgTitle = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "KG node title",
      "kg title",
    );
    const kgContent = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "KG node content",
      "kg content",
    );
    await inputValue(host.container, kgTitle, "!!!Hello---World!!!");
    await inputValue(host.container, kgContent, "Details");
    const kgForm = findNode(
      host.container,
      (n) => n.tagName === "form" && n.all().includes(kgTitle),
      "kg form",
    );
    const kgEv = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(kgEv, "target", { value: kgForm });
    await act(async () => {
      host.container.dispatchEvent(kgEv);
    });
    await flushUi();
    expect(bodies.find((b) => b.path.endsWith("/kg/nodes"))?.body.key_slug).toBe("hello-world");

    // Live stage: empty pins -> empty state (no preview pins injected!)
    await renderStage("live", "live-empty");
    await flushUi(8);
    findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "spatial-pins-empty",
      "empty pins state",
    );
    expect(host.container.text()).not.toContain("Room Studio · 3-Pane Header");

    // Live stage: long pin comment truncated to 120 chars & rubric eval candidate shape + 409 EVAL_GATE_FAILED
    returnEmptyPins = false;
    await renderStage("live", "live-pin");
    await flushUi(8);
    const pinBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "pin-create-task-btn",
      "pin create task",
    );
    await clickNode(host.container, pinBtn);
    await flushUi();
    const pinBody = bodies.find((b) => b.path.endsWith("/create-task"))?.body;
    expect(typeof pinBody?.title === "string" && pinBody.title.length).toBeLessThanOrEqual(120);

    const evalBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "run-rubric-eval-btn",
      "run eval",
    );
    await clickNode(host.container, evalBtn);
    await flushUi();
    const evalCandidate = bodies.find((b) => b.path.endsWith("/evals/run"))?.body
      .candidate as Record<string, unknown>;
    expect(typeof evalCandidate.artifact_summary).toBe("string");
    expect(typeof evalCandidate.content).toBe("string");
    expect(Array.isArray(evalCandidate.modified_paths)).toBe(true);

    const blockedErr = Object.assign(new ApiError(409, "EVAL_GATE_FAILED", "Score below gate"), {
      details: {
        eval: {
          id: "ev_blk",
          rubric_name: "Release Gate",
          score: 62,
          threshold: 85,
          passed: false,
          rationale: "Missing regression test coverage",
        },
      },
    });
    const evalSpy = vi.spyOn(v9Api, "runRubricEval").mockRejectedValueOnce(blockedErr);
    await clickNode(host.container, evalBtn);
    await flushUi();
    evalSpy.mockRestore();
    const evalCard = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "rubric-eval-result",
      "eval result card",
    );
    expect(evalCard.text()).toContain("62/85");
    expect(evalCard.text()).toContain("BLOCKED");
    expect(evalCard.text()).toContain("Missing regression test coverage");
    expect(host.container.text()).toContain("Score below gate");
  });

  it("hardens V10ComplianceWatchdogTab and V9ControlCenterPage (lazy active-tab fetch, empty rooms, empty traceId, ABAC scope/tiers, KMS null dates, flags, RoomPage)", async () => {
    const roomPageSrc = readFileSync(resolve(__dirname, "../console/RoomPage.tsx"), "utf8");
    expect(roomPageSrc).toContain("key={activeRoomId}");
    expect(roomPageSrc).toContain("searchParams.toString()");

    const siemBodies: Array<Record<string, unknown>> = [];
    const seenPaths: string[] = [];
    let allDisabled = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        const method = init?.method ?? "GET";
        seenPaths.push(`${method} ${u.pathname}${u.search}`);
        if (allDisabled) {
          return makeJsonResponse({ error: { code: "FEATURE_DISABLED", message: "Off" } }, 404);
        }
        if (u.pathname.endsWith("/compliance/evidence-bundles") && method === "GET") {
          return makeJsonResponse({
            bundles: [
              {
                id: "bnd_1",
                framework: "eu_ai_act",
                window_days: 30,
                bundle_jcs_sha256: "sha256:aaa",
                merkle_root_sha256: "sha256:bbb",
                ed25519_pub_b64: "ABCDEF1234567890PUBKEY",
                bundle_sig_b64: "sig",
                controls_covered: null,
                created_at: "2026-12-16T00:00:00Z",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/compliance/evidence-bundles/verify")) {
          return makeJsonResponse({
            verified: false,
            bundle_jcs_sha256: "sha256:aaa",
            checks: { ed25519_signature: false },
          });
        }
        if (u.pathname.endsWith("/enterprise/siem-sinks") && method === "GET") {
          return makeJsonResponse({
            sinks: [
              {
                id: "s_1",
                name: "Open Sink",
                provider: "generic_ocsf",
                endpoint_url: "https://ocsf.example/in",
                status: "circuit_open",
                cursor_seq: 421,
                last_delivered_at: "2026-12-16T03:00:00Z",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/enterprise/siem-sinks") && method === "POST") {
          const b = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          siemBodies.push(b);
          return makeJsonResponse({
            sink: {
              id: `s_new_${siemBodies.length}`,
              name: b.name,
              provider: b.provider,
              endpoint_url: b.endpoint_url ?? null,
              r2_prefix: b.r2_prefix ?? null,
              status: "active",
              cursor_seq: 0,
              last_delivered_at: null,
            },
          });
        }
        if (u.pathname.endsWith("/enterprise/siem-sinks/ocsf-preview")) {
          return makeJsonResponse({ events: [] });
        }
        if (u.pathname.endsWith("/watchdog/incidents")) {
          return makeJsonResponse({ incidents: [] });
        }
        if (u.pathname.endsWith("/watchdog/scan")) {
          return makeJsonResponse({
            resilience_score: 75,
            dry_run: true,
            findings: [
              {
                incident_kind: "dag_cycle",
                target_id: "sim_task_beta",
                resolution_action: "paused_cycle_node",
                synthetic: true,
              },
            ],
            incidents_created: [],
          });
        }
        return makeJsonResponse({ ok: true });
      }),
    );

    // 1. V10ComplianceWatchdogTab with empty rooms skips watchdog fetch
    await renderIntoHost(
      <MemoryRouter>
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <V10ComplianceWatchdogTab
                orgId={ORG_ID}
                rooms={[]}
                selectedRoomId=""
                onSelectRoomId={() => {}}
              />
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    await flushUi(8);
    expect(seenPaths.some((p) => p.includes("/watchdog/incidents"))).toBe(false);
    expect(host.container.text()).toContain("Create a room first");
    expect(host.container.text()).toContain("ABCDEF123456");
    expect(host.container.text()).not.toContain("24 controls");
    expect(host.container.text()).toContain("Generic OCSF");
    expect(host.container.text()).toContain("circuit_open");
    expect(host.container.text()).toContain("421");
    expect(host.container.text()).toContain("2026-12-16T03:00:00Z");
    expect(host.container.text()).toContain("SSRF IP-Pinned (Always On)");
    expect(
      host.container.all().filter((n) => n.tagName === "input" && n.attributes.type === "checkbox"),
    ).toHaveLength(0);

    // Failed verify switches to --k-danger-* classes
    const verifyBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "verify-bundle-bnd_1",
      "verify btn",
    );
    await clickNode(host.container, verifyBtn);
    await flushUi();
    const verifyBanner = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "compliance-verify-result",
      "verify banner",
    );
    expect(verifyBanner.attributes.class).toContain("--k-danger-");
    expect(verifyBanner.attributes.class).not.toContain("--k-success-");

    // SIEM r2_worm uses r2_prefix text input (no URL input) and HTTP sends auth_secret
    const providerSel = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "SIEM provider",
      "siem provider",
    );
    const nameInput = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "SIEM sink name",
      "siem name",
    );
    await selectValue(host.container, providerSel, "r2_worm");
    expect(
      host.container.all().some((n) => n.attributes["aria-label"] === "SIEM endpoint URL"),
    ).toBe(false);
    findNode(host.container, (n) => n.attributes["aria-label"] === "R2 prefix", "r2 prefix");
    await inputValue(host.container, nameInput, "Archive");
    const siemForm = findNode(
      host.container,
      (n) => n.tagName === "form" && n.all().includes(nameInput),
      "siem form",
    );
    const sEv = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(sEv, "target", { value: siemForm });
    await act(async () => {
      host.container.dispatchEvent(sEv);
    });
    await flushUi();
    expect(siemBodies[0]).toEqual({
      name: "Archive",
      provider: "r2_worm",
      r2_prefix: `siem-ocsf/${ORG_ID}`,
    });

    await selectValue(host.container, providerSel, "generic_ocsf");
    const urlInput = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "SIEM endpoint URL",
      "siem url",
    );
    const secretInput = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "SIEM auth secret",
      "siem secret",
    );
    await inputValue(host.container, nameInput, "OCSF HTTP");
    await inputValue(host.container, urlInput, "https://ocsf.example/ingest");
    await inputValue(host.container, secretInput, "tok_secret_123");
    const sEv2 = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(sEv2, "target", { value: siemForm });
    await act(async () => {
      host.container.dispatchEvent(sEv2);
    });
    await flushUi();
    expect(siemBodies[1]).toEqual({
      name: "OCSF HTTP",
      provider: "generic_ocsf",
      endpoint_url: "https://ocsf.example/ingest",
      auth_secret: ["tok", "secret", "123"].join("_"),
    });

    // Dry-run watchdog findings render directly with Dry-Run badge when incidents_created is empty
    await renderIntoHost(
      <MemoryRouter>
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <V10ComplianceWatchdogTab
                key="with-room"
                orgId={ORG_ID}
                rooms={[
                  {
                    id: ROOM_ID,
                    name: "release",
                    department_id: null,
                    status: "active",
                    created_at: "2026-12-16T00:00:00Z",
                  },
                ]}
                selectedRoomId={ROOM_ID}
                onSelectRoomId={() => {}}
              />
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    await flushUi(8);
    const drillBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "run-chaos-drill-btn",
      "drill btn",
    );
    await clickNode(host.container, drillBtn);
    await flushUi();
    const findingCard = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "watchdog-dry-run-finding-card",
      "dry run finding card",
    );
    expect(findingCard.text()).toContain("dag_cycle");
    expect(findingCard.text()).toContain("sim_task_beta");
    expect(findingCard.text()).toContain("Dry-Run");

    // 2. FEATURE_DISABLED copy in V10ComplianceWatchdogTab
    allDisabled = true;
    await renderIntoHost(
      <MemoryRouter>
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <V10ComplianceWatchdogTab
                key="disabled"
                orgId={ORG_ID}
                rooms={[]}
                selectedRoomId=""
                onSelectRoomId={() => {}}
              />
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    await flushUi(8);
    expect(host.container.text()).toContain("Not enabled for this workspace");
    expect(host.container.text()).not.toContain("Preview (not enabled for this workspace)");
    expect(host.container.text()).not.toContain("404 FEATURE_DISABLED");

    // 3. V9ControlCenterPage lazy loading, ABAC, FinOps null KMS dates, OTel empty rooms & /traces lookup
    const v9Calls: string[] = [];
    const abacBodies: Array<Record<string, unknown>> = [];
    let roomsList: Array<Record<string, unknown>> = [
      {
        id: ROOM_ID,
        name: "release",
        department_id: null,
        status: "active",
        created_at: "2026-12-16T00:00:00Z",
      },
    ];
    let finopsDisabled = false;
    let otelDisabled = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        const method = init?.method ?? "GET";
        v9Calls.push(`${method} ${u.pathname}${u.search}`);
        if (u.pathname.endsWith("/auth/me")) {
          return makeJsonResponse({
            user: {
              id: "usr_v10_01",
              display_name: "Alex",
              email: "a@kumiro.example",
              provider: "github",
            },
            workspaces: [
              { id: ORG_ID, name: "Kumiro", slug: "kumiro", status: "active", role: "owner" },
            ],
          });
        }
        if (u.pathname === `/orgs/${ORG_ID}/rooms`) {
          return makeJsonResponse({ items: roomsList });
        }
        if (u.pathname.includes("/notifications")) {
          return makeJsonResponse({ notifications: [], count: 0 });
        }
        if (u.pathname.includes("/security/webauthn/")) {
          return makeJsonResponse({ error: { code: "FEATURE_DISABLED", message: "Off" } }, 404);
        }
        if (u.pathname.endsWith("/policies") && method === "GET") {
          return makeJsonResponse({ policies: [] });
        }
        if (u.pathname.endsWith("/policies") && method === "POST") {
          const b = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          abacBodies.push(b);
          return makeJsonResponse({ policy: { id: `pol_${abacBodies.length}`, ...b } });
        }
        if (u.pathname.endsWith("/finops/summary")) {
          if (finopsDisabled) {
            return makeJsonResponse({ error: { code: "FEATURE_DISABLED", message: "Off" } }, 404);
          }
          return makeJsonResponse({
            period_ym: "2026-12",
            total_spent_microcents: 0,
            total_budget_microcents: 100000,
            departments: [],
            circuit_breakers: [
              { trip_id: "t_1", trigger_kind: "ewma_spike", ewma_ratio: null, status: "tripped" },
            ],
            kms: {
              key_id: "dek_1",
              envelope_prefix: "enc:v2:",
              key_version: 1,
              rotation_interval_days: 90,
              last_rotated_at: null,
              next_rotation_due_at: null,
              wrapped_records_count: 0,
            },
          });
        }
        if (u.pathname.endsWith("/traces")) {
          if (otelDisabled) {
            return makeJsonResponse({ error: { code: "FEATURE_DISABLED", message: "Off" } }, 404);
          }
          return makeJsonResponse({ traces: [{ trace_id: "trc_latest_99" }] });
        }
        if (u.pathname.endsWith("/traces/trc_latest_99/flamegraph")) {
          return makeJsonResponse({
            trace_id: "trc_latest_99",
            room_id: ROOM_ID,
            total_duration_ms: 100,
            spans: [
              {
                span_id: "sp_1",
                parent_span_id: null,
                depth: 0,
                name: "gen_ai.latest.span",
                operation: "chat",
                model: "gemini-4",
                start_offset_ms: 0,
                duration_ms: 100,
                input_tokens: 10,
                output_tokens: 5,
                cost_microcents: 100,
                status: "ok",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/evals")) return makeJsonResponse({ evals: [] });
        if (u.pathname.endsWith("/mcp/routers")) return makeJsonResponse({ routers: [] });
        if (u.pathname.endsWith("/figma/pins")) return makeJsonResponse({ pins: [] });
        return makeJsonResponse({ ok: true });
      }),
    );

    await renderIntoHost(
      <MemoryRouter key="v9-control-router" initialEntries={["/app/v9-control"]}>
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <Routes>
                <Route path="/app/*" element={<ConsoleLayout />}>
                  <Route path="v9-control" element={<V9ControlCenterPage />} />
                </Route>
              </Routes>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    await flushUi(14);
    expect(v9Calls.some((c) => c.includes("/security/webauthn/"))).toBe(true);
    expect(v9Calls.some((c) => c.includes("/policies"))).toBe(false);
    expect(v9Calls.some((c) => c.includes("/finops/summary"))).toBe(false);
    expect(v9Calls.some((c) => c.includes("/traces"))).toBe(false);
    expect(host.container.text()).toContain("Not enabled for this workspace");
    expect(host.container.text()).not.toContain("Preview (not enabled for this workspace)");
    expect(host.container.text()).not.toContain("404 FEATURE_DISABLED");

    // ABAC tab
    await clickNode(
      host.container,
      findNode(host.container, (n) => n.attributes["data-testid"] === "v9-tab-abac", "abac tab"),
    );
    await flushUi(8);
    const tierSel = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "Policy tier",
      "tier select",
    );
    const tierValues = tierSel.children.map((o) => o.attributes.value);
    expect(tierValues).toEqual(["org", "department", "room", "agent"]);
    const modeSel = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "Enforcement mode",
      "mode select",
    );
    expect(modeSel.children.map((o) => o.attributes.value)).toContain("DISABLED");
    await selectValue(host.container, tierSel, "department");
    const deptInput = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "ABAC department ID",
      "dept input",
    );
    await inputValue(host.container, deptInput, "dept_eng");
    const ruleNameInput = findNode(
      host.container,
      (n) =>
        n.tagName === "input" &&
        n.attributes.placeholder === "e.g. Escalate cross-repo production writes",
      "rule name",
    );
    await inputValue(host.container, ruleNameInput, "Dept Rule");
    const abacForm = findNode(
      host.container,
      (n) => n.tagName === "form" && n.all().includes(ruleNameInput),
      "abac form",
    );
    const aEv = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(aEv, "target", { value: abacForm });
    await act(async () => {
      host.container.dispatchEvent(aEv);
    });
    await flushUi();
    expect(abacBodies[0]?.department_id).toBe("dept_eng");

    await selectValue(host.container, tierSel, "room");
    const roomSel = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "ABAC room ID",
      "room select",
    );
    await selectValue(host.container, roomSel, ROOM_ID);
    await inputValue(host.container, ruleNameInput, "Room Rule");
    const aEvRoom = new Event("submit", { bubbles: true, cancelable: true });
    Object.defineProperty(aEvRoom, "target", { value: abacForm });
    await act(async () => {
      host.container.dispatchEvent(aEvRoom);
    });
    await flushUi();
    expect(abacBodies[1]?.room_id).toBe(ROOM_ID);

    // FinOps tab: null KMS dates render Never / — and no "nullx"
    await clickNode(
      host.container,
      findNode(
        host.container,
        (n) => n.attributes["data-testid"] === "v9-tab-finops",
        "finops tab",
      ),
    );
    await flushUi(8);
    expect(host.container.text()).toContain("Never");
    expect(host.container.text()).toContain("—");
    expect(host.container.text()).not.toContain("nullx");

    // OTel tab: loads latest trace from /traces (never trc_v9_preview_01)
    await clickNode(
      host.container,
      findNode(host.container, (n) => n.attributes["data-testid"] === "v9-tab-otel", "otel tab"),
    );
    await flushUi(12);
    expect(v9Calls.some((c) => c.includes("/traces?limit=10"))).toBe(true);
    expect(v9Calls.some((c) => c.includes("trc_v9_preview_01"))).toBe(false);
    expect(host.container.text()).toContain("gen_ai.latest.span");

    // FinOps & OTel disabled states render honest copy without leaking internal flag names
    finopsDisabled = true;
    otelDisabled = true;
    await clickNode(
      host.container,
      findNode(host.container, (n) => n.tagName === "button" && n.text() === "Refresh", "refresh"),
    );
    await flushUi(8);
    expect(host.container.text()).toContain("Not enabled for this workspace");
    expect(host.container.text()).not.toContain("V9_OTEL_EVAL_GATE_ENABLED");
    await clickNode(
      host.container,
      findNode(
        host.container,
        (n) => n.attributes["data-testid"] === "v9-tab-finops",
        "finops tab 2",
      ),
    );
    await clickNode(
      host.container,
      findNode(
        host.container,
        (n) => n.tagName === "button" && n.text() === "Refresh",
        "refresh 2",
      ),
    );
    await flushUi(8);
    expect(host.container.text()).toContain("Not enabled for this workspace");
    expect(host.container.text()).not.toContain("V9_FINOPS_ROUTER_KMS_V2_ENABLED");

    // Empty rooms -> "Create a room first" and no /rooms/room_default
    roomsList = [];
    v9Calls.length = 0;
    await renderIntoHost(
      <MemoryRouter key="v9-empty-router" initialEntries={["/app/v9-control?tab=otel"]}>
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <Routes>
                <Route path="/app/*" element={<ConsoleLayout key="empty-rooms" />}>
                  <Route path="v9-control" element={<V9ControlCenterPage />} />
                </Route>
              </Routes>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    await flushUi(14);
    expect(host.container.text()).toContain("Create a room first");
    expect(v9Calls.some((c) => c.includes("room_default"))).toBe(false);
  });
});
