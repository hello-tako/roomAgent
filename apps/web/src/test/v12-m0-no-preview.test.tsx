import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { RoomHyperionStage } from "../console/RoomHyperionStage";
import { V10ComplianceWatchdogTab } from "../console/V10ComplianceWatchdogTab";
import { V9ControlCenterPage } from "../console/V9ControlCenterPage";
import { ChangelogPage } from "../landing/SatellitePages";
import { RoomReplayPage } from "../replay/RoomReplayPage";
import { I18nProvider } from "../shared/i18n";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";
import { mountHost, type Host } from "./react-host";

vi.hoisted(() => {
  const doc = {
    oninput: null,
    title: "",
    createElement: () => ({ style: {} }),
    querySelector: () => null,
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const ORG_ID = "org_v12_no_preview";
const ROOM_ID = "room_v12_no_preview";
const WEB_SRC_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));

vi.mock("../console/ConsoleLayout", () => ({
  useConsole: () => ({
    orgId: ORG_ID,
    user: {
      id: "usr_v12_01",
      display_name: "Alex Rivera",
      email: "alex-demo@kumiro.example",
      provider: "github",
    },
    activeWorkspace: {
      id: ORG_ID,
      name: "Kumiro Studio",
      slug: "kumiro-studio",
      status: "active",
      role: "owner",
    },
    workspaces: [
      {
        id: ORG_ID,
        name: "Kumiro Studio",
        slug: "kumiro-studio",
        status: "active",
        role: "owner",
      },
    ],
    rooms: [
      {
        id: ROOM_ID,
        name: "release-control",
        department_id: null,
        status: "active",
        created_at: "2026-12-16T05:00:00.000Z",
      },
    ],
    refreshRooms: async () => {},
    switchWorkspace: () => {},
    openNewRoomModal: () => {},
  }),
}));

let host: ReturnType<typeof mountHost>;

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeDisabledResponse(): Response {
  return makeJsonResponse({ error: { code: "FEATURE_DISABLED", message: "Disabled" } }, 404);
}

async function flushUi(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function renderWrapped(node: ReactNode, initialEntries: string[] = ["/"]) {
  await act(async () => {
    host.root.render(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter key={initialEntries.join("|")} initialEntries={initialEntries}>
              {node}
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
  });
  await flushUi();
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

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

beforeEach(() => {
  host = mountHost();
  (document as unknown as { querySelector?: () => null }).querySelector = () => null;
  const store = new Map<string, string>();
  Object.assign(window, {
    setInterval: () => 1,
    clearInterval: () => {},
    localStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
    location: { search: "", href: "https://console.kumiro.example/app/rooms", assign: vi.fn() },
  });
  saveSession({
    orgId: ORG_ID,
    token: "placeholder-v12-token",
    expiresAt: "2099-01-01T00:00:00.000Z",
    workspaces: [
      {
        id: ORG_ID,
        name: "Kumiro Studio",
        slug: "kumiro-studio",
        status: "active",
        role: "owner",
      },
    ],
    user: {
      id: "usr_v12_01",
      display_name: "Alex Rivera",
      email: "alex-demo@kumiro.example",
      provider: "github",
    },
  });
});

afterEach(async () => {
  await act(async () => host.root.unmount());
  clearSession();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("T010: zero preview constants and honest disabled UI states", () => {
  it("has zero occurrences of V9/V10 preview constants, replay preview fixture, or fake 96/85 toast in apps/web/src", () => {
    const forbidden = [
      ["V9", "PREVIEW", ""].join("_"),
      ["V10", "PREVIEW", ""].join("_"),
      ["ARCHITECTURE", "PREVIEW", "REPLAY"].join("_"),
      ["passed ", "(96/85)"].join(""),
    ];

    const hits: string[] = [];
    for (const file of listFilesRecursive(WEB_SRC_DIR)) {
      const content = readFileSync(file, "utf8");
      const rel = relative(WEB_SRC_DIR, file);
      for (const token of forbidden) {
        if (content.includes(token)) {
          hits.push(`${rel}: ${token}`);
        }
      }
    }
    expect(hits).toEqual([]);

    const uiFiles = [
      "console/RoomHyperionStage.tsx",
      "console/V9ControlCenterPage.tsx",
      "console/V10ComplianceWatchdogTab.tsx",
      "replay/RoomReplayPage.tsx",
    ];
    const flagRe = /\b(?:V9|V10)_[A-Z0-9_]+_ENABLED\b/g;
    const flagHits: string[] = [];
    for (const rel of uiFiles) {
      const content = readFileSync(join(WEB_SRC_DIR, rel), "utf8");
      for (const match of content.matchAll(flagRe)) {
        flagHits.push(`${rel}: ${match[0]}`);
      }
    }
    expect(flagHits).toEqual([]);
  });

  it("renders honest unavailable state with back link in RoomReplayPage on 404 FEATURE_DISABLED", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => makeDisabledResponse()),
    );

    await renderWrapped(
      <Routes>
        <Route path="/replay/:slug" element={<RoomReplayPage />} />
      </Routes>,
      ["/replay/architecture-preview"],
    );

    const publicText = host.container.text();
    expect(publicText).toContain("This replay is not available yet");
    expect(publicText).toContain("Back to Kumiro");
    expect(publicText).not.toContain("Interactive Architecture Preview");
    expect(publicText).not.toContain("validateRedirect");

    await renderWrapped(
      <Routes>
        <Route path="/app/replays/:slug" element={<RoomReplayPage inConsole />} />
      </Routes>,
      ["/app/replays/architecture-preview"],
    );

    const consoleText = host.container.text();
    expect(consoleText).toContain("This replay is not available yet");
    expect(consoleText).toContain("Back to Rooms");
    expect(consoleText).not.toContain("validateRedirect");
  });

  it("shows empty disabled states in RoomHyperionStage across all modes and starts fountain draft empty", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => makeDisabledResponse()),
    );

    for (const mode of ["swarm", "timetravel", "kg", "live"] as const) {
      await renderWrapped(
        <RoomHyperionStage
          key={mode}
          mode={mode}
          orgId={ORG_ID}
          roomId={ROOM_ID}
          roomName="release-control"
          graph={{ nodes: [], edges: [] }}
        />,
      );
      const text = host.container.text();
      expect(text).toContain("not enabled for this workspace");
      expect(text).not.toMatch(/\b(?:V9|V10)_[A-Z0-9_]+_ENABLED\b/);
    }

    const fountainInput = findNode(
      host.container,
      (n) =>
        n.tagName === "textarea" && n.attributes["aria-label"] === "Fountain screenplay source",
      "fountain textarea",
    );
    expect(fountainInput.value).toBe("");
    findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "fountain-cues-empty",
      "fountain-cues-empty",
    );
    expect(host.container.text()).not.toContain("INT. CONTROL ROOM");
    expect(host.container.text()).not.toContain("Room Studio · 3-Pane Header");
    expect(host.container.text()).not.toContain("oauth-route.ts");

    for (const testId of ["run-rubric-eval-btn", "publish-public-replay-btn"]) {
      const btn = findNode(host.container, (n) => n.attributes["data-testid"] === testId, testId);
      expect("disabled" in btn.attributes).toBe(true);
    }

    // Even if pins succeeded (200) and /evals/run returns 404 FEATURE_DISABLED, never fabricate a score
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/figma/pins")) return makeJsonResponse({ pins: [] });
        return makeDisabledResponse();
      }),
    );
    await renderWrapped(
      <RoomHyperionStage
        key="live-eval-disabled"
        mode="live"
        orgId={ORG_ID}
        roomId={ROOM_ID}
        roomName="release-control"
        graph={{ nodes: [], edges: [] }}
      />,
    );
    const evalBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "run-rubric-eval-btn",
      "run-rubric-eval-btn",
    );
    await clickNode(host.container, evalBtn);
    await flushUi();
    expect(host.container.text()).toContain("Rubric evaluation is not enabled for this workspace");
    expect(host.container.text()).not.toContain("96/85");
    expect(
      host.container.all().some((n) => n.attributes["data-testid"] === "rubric-eval-result"),
    ).toBe(false);
  });

  it("shows empty disabled lists and disabled mutations in V10ComplianceWatchdogTab on 404 FEATURE_DISABLED", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => makeDisabledResponse()),
    );

    await renderWrapped(
      <V10ComplianceWatchdogTab
        orgId={ORG_ID}
        rooms={[
          {
            id: ROOM_ID,
            name: "release-control",
            department_id: null,
            status: "active",
            created_at: "2026-12-16T05:00:00.000Z",
          },
        ]}
        selectedRoomId={ROOM_ID}
        onSelectRoomId={() => {}}
      />,
    );

    const text = host.container.text();
    expect(text).toContain("Not enabled for this workspace");
    expect(text).toContain("0 sample(s)");
    expect(text).not.toContain("V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED");
    expect(text).not.toContain("Datadog Security OCSF");
    expect(text).not.toContain("Tarjan SCC detected");
    for (const testId of [
      "generate-compliance-bundle-btn",
      "add-siem-sink-btn",
      "run-chaos-drill-btn",
    ]) {
      const btn = findNode(host.container, (n) => n.attributes["data-testid"] === testId, testId);
      expect("disabled" in btn.attributes).toBe(true);
    }
  });

  it("shows honest disabled panels across all V9ControlCenterPage tabs without preview data or flag names", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => makeDisabledResponse()),
    );

    for (const tab of ["webauthn", "abac", "finops", "otel"] as const) {
      await renderWrapped(<V9ControlCenterPage key={tab} initialTab={tab} />);
      const text = host.container.text();
      expect(text).toContain("Not enabled for this workspace");
      expect(text).not.toMatch(/\bV9_[A-Z0-9_]+_ENABLED\b/);
      expect(text).not.toContain("Platform Touch ID");
      expect(text).not.toContain("Block unpinned MCP tool mutations");
      expect(text).not.toContain("Core Platform Engineering");
      expect(text).not.toContain("Zero-Trust Lease & Diff Safety");
      expect(text).not.toContain("Replay Studio");
    }
  });

  it("renders an honest empty ChangelogPage without fabricated releases", async () => {
    await renderWrapped(<ChangelogPage />);
    const text = host.container.text();
    expect(text).toContain("Release notes will appear here as features ship");
    expect(text).not.toContain("v2.4");
    expect(text).not.toContain("v2.3");
    expect(text).not.toContain("v2.2");
    expect(text).not.toContain("Dodo Payments");
    expect(text).not.toContain("December 2026");
  });
});
