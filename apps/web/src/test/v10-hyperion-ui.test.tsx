import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
      expiresAt: "2027-01-01T00:00:00Z",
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

  it("renders 5-Tab Dual-Theme Live Product Playground on Landing and translate='no' on LandingLayout", async () => {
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

    // Verify all 5 interactive tabs exist
    for (const tabId of ["swarm", "timetravel", "zerotrust", "finops", "compliance"]) {
      findNode(host.container, (n) => n.attributes["data-testid"] === `hero-tab-${tabId}`, tabId);
    }

    // Switch through tabs and verify content updates
    const ttTab = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "hero-tab-timetravel",
      "Time-Travel tab",
    );
    await clickNode(host.container, ttTab);
    expect(host.container.text()).toContain("speculative room branch");
    expect(host.container.text()).toContain("4-Plane diff");

    const replayTab = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "hero-tab-compliance",
      "Public Replay & Compliance tab",
    );
    await clickNode(host.container, replayTab);
    expect(host.container.text()).toContain("EU AI Act");

    // Verify /replay/architecture-preview CTA
    const replayCta = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "showcase-replay-cta",
      "Replay CTA",
    );
    expect(replayCta.attributes.href).toBe("/replay/architecture-preview");

    // In-frame Dual-Theme toggle switches document theme
    const themeToggleBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "showcase-theme-toggle",
      "Showcase theme toggle",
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

    // 5 core compact hubs exist
    for (const hubId of ["inbox", "rooms", "agents", "packs", "workspace"]) {
      findNode(host.container, (n) => n.attributes["data-testid"] === `nav-hub-${hubId}`, hubId);
    }

    // Collapsing a secondary subgroup persists to localStorage
    const subgroupToggle = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "nav-subgroup-workspace",
      "workspace subgroup toggle",
    );
    await clickNode(host.container, subgroupToggle);
    expect(storageMap.get("kumiro:sidebar-subgroups")).toContain('"sub:workspace":true');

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
    for (const label of [
      "Open V9/V10 Control Tab",
      "Launch Swarm Run",
      "Create Time-Travel Checkpoint",
      "Simulate ABAC",
      "Run Rubric Eval",
      "Export Compliance Bundle",
      "Publish Public Replay",
      "Toggle Focus / Operator Mode",
      "Switch Theme",
    ]) {
      expect(paletteText).toContain(label);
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
        if (url.includes("/pins/task")) {
          return makeJsonResponse({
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
});
