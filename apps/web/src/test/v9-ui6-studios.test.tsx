import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { formatWebAuthnAlgorithm, requestWebAuthnRegisterOptions } from "../api/v9";
import { RoomPage } from "../console/RoomPage";
import { V9ControlCenterPage } from "../console/V9ControlCenterPage";
import { ROOM_MODE_STORAGE_KEY } from "../console/room-mode";
import { RoomReplayPage } from "../replay/RoomReplayPage";
import { I18nProvider } from "../shared/i18n";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";
import { mountHost, type Host } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const ORG_ID = "org_v9_ui6_test";
const ROOM_ID = "room_v9_ui6_test";

vi.mock("../console/ConsoleLayout", () => ({
  useConsole: () => ({
    orgId: ORG_ID,
    user: {
      id: "usr_v9_01",
      display_name: "Alex Rivera",
      email: "alex-demo@kumiro.example",
      provider: "github",
    },
    activeWorkspace: {
      id: ORG_ID,
      name: "Kumiro Core Studio",
      slug: "kumiro-core-studio",
      status: "active",
      role: "owner",
    },
    workspaces: [
      {
        id: ORG_ID,
        name: "Kumiro Core Studio",
        slug: "kumiro-core-studio",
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

vi.mock("../console/useRoomSocket", () => ({
  useRoomSocket: () => ({ status: "live", reconnectNow: () => {} }),
}));

let host: ReturnType<typeof mountHost>;

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flushUi() {
  for (let i = 0; i < 4; i += 1) {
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

async function keyDownOn(
  container: Host,
  node: Host,
  props: { key: string; code?: string; altKey?: boolean; shiftKey?: boolean; repeat?: boolean },
) {
  const ev = new Event("keydown", { bubbles: true, cancelable: true });
  Object.assign(ev, {
    key: props.key,
    code: props.code ?? props.key,
    altKey: Boolean(props.altKey),
    shiftKey: Boolean(props.shiftKey),
    ctrlKey: false,
    metaKey: false,
    repeat: Boolean(props.repeat),
  });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

beforeEach(() => {
  host = mountHost();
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
    token: "placeholder-v9-token",
    expiresAt: "2099-01-01T00:00:00.000Z",
    workspaces: [
      {
        id: ORG_ID,
        name: "Kumiro Core Studio",
        slug: "kumiro-core-studio",
        status: "active",
        role: "owner",
      },
    ],
    user: {
      id: "usr_v9_01",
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

describe("V9-UI-6 Pillar A: Room Composer /command, @agent picker & Focus/Operator Mode", () => {
  it("opens structured /command builder and @agent mention picker with keyboard navigation and toggles Focus/Operator Mode", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/bot-templates")) return makeJsonResponse({ templates: [] });
      if (url.includes("/playbooks")) return makeJsonResponse({ playbooks: [] });
      if (url.endsWith(`/rooms/${ROOM_ID}`)) {
        return makeJsonResponse({
          room: {
            id: ROOM_ID,
            name: "release-control",
            department_id: null,
            status: "active",
            created_at: "2026-12-16T05:00:00.000Z",
          },
          head_seq: 102,
          members: [
            {
              employee_id: "emp_claude",
              display_name: "Claude Code",
              status: "active",
              joined_at: "2026-12-16T05:00:00.000Z",
            },
            {
              employee_id: "emp_gemini",
              display_name: "Gemini Reviewer",
              status: "active",
              joined_at: "2026-12-16T05:00:00.000Z",
            },
          ],
          presence: [
            { employee_id: "emp_claude", state: "online", active_work_count: 1 },
            { employee_id: "emp_gemini", state: "online", active_work_count: 0 },
          ],
          task_counts: [],
          deliveries: [],
        });
      }
      if (url.includes("/events")) {
        return makeJsonResponse({
          head_seq: 102,
          events: [
            {
              event_id: "evt_101",
              seq: 101,
              type: "room.message",
              data: {
                actor_type: "human",
                actor_id: "usr_v9_01",
                actor_name: "Alex Rivera",
                body: "Verify PKCE redirect validation.",
                digest: "sha256:9f84c2e1aaaa",
                created_at: "2026-12-16T04:55:00.000Z",
              },
            },
            {
              event_id: "evt_102",
              seq: 102,
              type: "lease.acquired",
              data: {
                actor_type: "agent",
                actor_id: "emp_claude",
                actor_name: "Claude Code",
                body: "Acquired file lease",
                paths: ["apps/api/src/oauth-route.ts"],
                ttl_seconds: 900,
                created_at: "2026-12-16T04:56:00.000Z",
              },
            },
          ],
        });
      }
      if (url.includes("/tasks")) return makeJsonResponse({ items: [] });
      if (url.includes("/leases")) return makeJsonResponse({ leases: [] });
      if (url.includes("/memory")) return makeJsonResponse({ items: [] });
      if (url.includes("/employees")) return makeJsonResponse({ items: [] });
      if (url.includes("/elicitations")) return makeJsonResponse({ elicitations: [] });
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      host.root.render(
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <MemoryRouter initialEntries={[`/app/rooms/${ROOM_ID}`]}>
                <Routes>
                  <Route path="/app/rooms/:roomId" element={<RoomPage />} />
                </Routes>
              </MemoryRouter>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>,
      );
    });
    await flushUi();

    // Default Focus Mode hides seq # and SHA-256 digest chips
    expect(host.container.text()).toContain("Focus Mode");
    expect(host.container.text()).not.toContain("seq #101");
    expect(host.container.text()).not.toContain("sha256:9f84c2e1");

    // Toggle to Operator Mode via header toggle button -> persists kumiro:room-mode
    const modeBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "room-mode-toggle",
      "room-mode-toggle",
    );
    await clickNode(host.container, modeBtn);
    await flushUi();
    expect(window.localStorage.getItem(ROOM_MODE_STORAGE_KEY)).toBe("operator");
    expect(host.container.text()).toContain("OPERATOR");
    expect(host.container.text()).toContain("seq #101");
    expect(host.container.text()).toContain("sha256:9f84c2e1");
    expect(host.container.text()).toContain("apps/api/src/oauth-route.ts");

    // Alt+Shift+O toggles back to Focus Mode
    await act(async () => {
      const ev = new Event("keydown", { bubbles: true, cancelable: true });
      Object.assign(ev, {
        altKey: true,
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        code: "KeyO",
        key: "O",
      });
      Object.defineProperty(ev, "target", { value: { tagName: "DIV" } });
      window.dispatchEvent(ev);
    });
    await flushUi();
    expect(window.localStorage.getItem(ROOM_MODE_STORAGE_KEY)).toBe("focus");

    // Click >_ /command trigger -> shows all 7 structured slash commands
    const slashBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "composer-slash-trigger",
      "composer-slash-trigger",
    );
    await clickNode(host.container, slashBtn);
    await flushUi();

    const slashPopover = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "slash-command-popover",
      "slash-command-popover",
    );
    for (const cmd of [
      "/assign",
      "/handoff",
      "/plan",
      "/doc",
      "/remember",
      "/budget",
      "/worktree",
    ]) {
      expect(slashPopover.text()).toContain(cmd);
    }

    // ArrowDown -> Tab inserts /handoff @ template into textarea
    const composer = findNode(
      host.container,
      (n) => n.tagName === "textarea" && n.attributes["aria-label"] === "Room message composer",
      "composer textarea",
    );
    await keyDownOn(host.container, composer, { key: "ArrowDown" });
    await keyDownOn(host.container, composer, { key: "Tab" });
    await flushUi();
    expect(composer.value).toBe("/handoff @");

    // Typing @ opens @agent Mention Picker automatically with role & presence
    const mentionPopover = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "agent-mention-popover",
      "agent-mention-popover",
    );
    expect(mentionPopover.text()).toContain("Claude Code");
    expect(mentionPopover.text()).toContain("Gemini Reviewer");
    await keyDownOn(host.container, composer, { key: "Enter" });
    await flushUi();
    expect(composer.value).toBe("/handoff @Claude-Code ");
  });
});

describe("V9-UI-6 Pillar B: Zero-Trust Control Center (Passkeys, ABAC Simulator, FinOps/KMS, OTel Flamegraph)", () => {
  it("wires live REST endpoints across all 4 tabs and degrades gracefully on 404 FEATURE_DISABLED", async () => {
    const calls: Array<{ method: string; path: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({ method, path: u.pathname });

      if (u.pathname.endsWith("/security/webauthn/credentials") && method === "GET") {
        return makeJsonResponse({
          credentials: [
            {
              id: "cred_live_01",
              label: "YubiKey 5C Nano",
              credential_id_b64url: "kmr_cred_live_01",
              algorithm: "ES256",
              transports: ["usb"],
              sign_count: 8,
              created_at: "2026-12-10T00:00:00Z",
              last_used_at: null,
              status: "active",
            },
          ],
        });
      }
      if (
        u.pathname.endsWith("/security/webauthn/credentials/cred_live_01") &&
        method === "DELETE"
      ) {
        return makeJsonResponse({ ok: true });
      }
      if (u.pathname.endsWith("/security/webauthn/policy")) {
        return makeJsonResponse({
          policy: {
            require_for_merge: true,
            require_for_risky_approval: true,
            require_for_critical_spend_cents: 7500,
          },
        });
      }
      if (u.pathname.endsWith("/policies") && method === "GET") {
        return makeJsonResponse({
          policies: [
            {
              id: "pol_live_1",
              name: "Forbid unpinned remote MCP tools",
              tier: "org",
              effect: "FORBID",
              enforcement_mode: "ENFORCE",
              action_pattern: "mcp.tools.call",
              resource_pattern: "connector/*",
              condition_summary: "pin.verified == false",
            },
          ],
          sandbox: {
            max_data_classification: "restricted",
            allowed_mcp_tools: ["room_post", "lease_acquire"],
            allowed_repo_path_globs: ["apps/web/**"],
            egress_domain_allowlist: ["api.github.com"],
            max_spend_microcents_per_turn: 30_000_000,
          },
        });
      }
      if (u.pathname.endsWith("/policies/sandbox") && method === "PUT") {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        return makeJsonResponse({ sandbox: body });
      }
      if (u.pathname.endsWith("/policies/simulate") && method === "POST") {
        return makeJsonResponse({
          sample_size: 10_000,
          evaluated_events: 10_000,
          allow_to_deny: 215,
          deny_to_allow: 9,
          escalate_hitl_count: 410,
          unchanged_count: 9_366,
          duration_ms: 62,
          top_affected_actions: [{ action: "mcp.tools.call", delta: "allow_to_deny", count: 142 }],
        });
      }
      if (u.pathname.endsWith("/finops/summary")) {
        return makeJsonResponse({
          period_ym: "2026-12",
          total_spent_microcents: 3_100_000_000,
          total_budget_microcents: 4_000_000_000,
          downgrade_threshold_warn_pct: 70,
          downgrade_threshold_hard_pct: 90,
          departments: [
            {
              department_id: "dept_eng",
              department_name: "Core Engineering",
              budget_microcents: 4_000_000_000,
              spent_microcents: 3_100_000_000,
              utilization_pct: 77.5,
              active_model_tier: "downgraded_70",
            },
          ],
          circuit_breakers: [
            {
              trip_id: "trip_live_99",
              agent_name: "Codex Builder",
              room_name: "release-control",
              trigger_kind: "six_turn_loop",
              ewma_ratio: 3.2,
              loop_turns: 6,
              status: "tripped",
              tripped_at: "2026-12-16T04:00:00Z",
            },
          ],
          kms: {
            key_id: "dek_live_v2",
            envelope_prefix: "enc:v2:",
            key_version: 2,
            rotation_interval_days: 90,
            last_rotated_at: "2026-11-01T00:00:00Z",
            next_rotation_due_at: "2027-01-30T00:00:00Z",
            wrapped_records_count: 912,
          },
        });
      }
      if (u.pathname.endsWith("/finops/circuit-breaker/trip_live_99/reset") && method === "POST") {
        return makeJsonResponse({ trip_id: "trip_live_99", status: "reset" });
      }
      if (u.pathname.endsWith("/security/kms/rotate") && method === "POST") {
        return makeJsonResponse({
          kms: {
            key_id: "dek_live_v3",
            envelope_prefix: "enc:v2:",
            key_version: 3,
            rotation_interval_days: 90,
            last_rotated_at: "2026-12-16T05:00:00Z",
            next_rotation_due_at: "2027-03-16T05:00:00Z",
            wrapped_records_count: 912,
          },
        });
      }
      if (u.pathname.endsWith("/traces")) {
        return makeJsonResponse({
          traces: [{ trace_id: "trc_v9_preview_01" }],
        });
      }
      if (u.pathname.includes("/traces/") && u.pathname.endsWith("/flamegraph")) {
        return makeJsonResponse({
          trace_id: "trc_v9_preview_01",
          room_id: ROOM_ID,
          total_duration_ms: 920,
          spans: [
            {
              span_id: "sp_live_1",
              parent_span_id: null,
              depth: 0,
              name: "gen_ai.room.turn.live",
              operation: "orchestrate",
              model: "gemini-4",
              start_offset_ms: 0,
              duration_ms: 920,
              input_tokens: 3200,
              output_tokens: 740,
              cost_microcents: 950_000,
              status: "ok",
            },
          ],
        });
      }
      if (u.pathname.endsWith("/evals")) {
        return makeJsonResponse({
          evals: [
            {
              id: "ev_live_1",
              rubric_name: "Production Policy Rubric",
              score: 94,
              threshold: 85,
              passed: true,
              judge_model: "rubric-judge-v2",
              target_ref: "pr#502",
              evaluated_at: "2026-12-16T05:00:00Z",
              rationale: "Verified passing checks.",
            },
          ],
        });
      }
      if (u.pathname.endsWith("/mcp/routers")) {
        return makeJsonResponse({
          routers: [
            {
              id: "rtr_live_1",
              name: "Linear Agent SDK Router",
              endpoint_url: "https://mcp.linear.app/v1",
              oauth_flow: "OAuth 2.1 PKCE",
              pinned_schema_sha256: "sha256:abc12345",
              tool_count: 9,
              status: "active",
            },
          ],
        });
      }
      if (u.pathname.endsWith("/figma/pins")) {
        return makeJsonResponse({
          pins: [
            {
              id: "pin_live_1",
              frame_name: "Hero Token Grid",
              figma_node_id: "901:12",
              x_pct: 42,
              y_pct: 48,
              comment: "Verified dark mode contrast.",
              assignee_agent: "Claude Code",
              linear_issue_key: "KMR-301",
              status: "resolved",
            },
          ],
        });
      }
      return makeJsonResponse({ error: { code: "FEATURE_DISABLED", message: "Disabled" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    await act(async () => {
      host.root.render(
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <MemoryRouter>
                <V9ControlCenterPage />
              </MemoryRouter>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>,
      );
    });
    await flushUi();

    // Tab 1: Passkey visible & revocable
    expect(host.container.text()).toContain("YubiKey 5C Nano");
    const revokeBtn = findNode(
      host.container,
      (n) => n.attributes["aria-label"] === "Revoke passkey YubiKey 5C Nano",
      "revoke passkey button",
    );
    await clickNode(host.container, revokeBtn);
    await flushUi();
    expect(calls.some((c) => c.method === "DELETE" && c.path.endsWith("/cred_live_01"))).toBe(true);

    // Tab 2: ABAC Simulator
    await clickNode(
      host.container,
      findNode(host.container, (n) => n.attributes["data-testid"] === "v9-tab-abac", "abac tab"),
    );
    await flushUi();
    expect(host.container.text()).toContain("Forbid unpinned remote MCP tools");
    await clickNode(
      host.container,
      findNode(
        host.container,
        (n) => n.attributes["data-testid"] === "abac-simulate-btn",
        "simulate btn",
      ),
    );
    await flushUi();
    expect(host.container.text()).toContain("allow_to_deny");
    expect(host.container.text()).toContain("215");
    expect(host.container.text()).toContain("410");
    expect(host.container.text()).toContain("mcp.tools.call");

    // Edit comma-separated Sandbox draft without dropping trailing comma and save via PUT /policies/sandbox
    const mcpToolsInput = findNode(
      host.container,
      (n) => n.tagName === "input" && n.attributes["aria-label"] === "Allowed MCP tools",
      "allowed mcp tools input",
    );
    await inputValue(host.container, mcpToolsInput, "room_post, lease_acquire, ");
    expect(mcpToolsInput.value).toBe("room_post, lease_acquire, ");
    await clickNode(
      host.container,
      findNode(
        host.container,
        (n) => n.attributes["data-testid"] === "save-sandbox-btn",
        "save sandbox btn",
      ),
    );
    await flushUi();
    expect(calls.some((c) => c.method === "PUT" && c.path.endsWith("/policies/sandbox"))).toBe(
      true,
    );

    // Tab 3: FinOps, Circuit-Breaker Reset & KMS Rotation
    await clickNode(
      host.container,
      findNode(
        host.container,
        (n) => n.attributes["data-testid"] === "v9-tab-finops",
        "finops tab",
      ),
    );
    await flushUi();
    expect(host.container.text()).toContain("Core Engineering");
    expect(host.container.text()).toContain("70% Economy Tier");
    const resetBtn = host.container.button("Reset Breaker");
    await clickNode(host.container, resetBtn);
    await flushUi();
    expect(
      calls.some(
        (c) => c.method === "POST" && c.path.endsWith("/finops/circuit-breaker/trip_live_99/reset"),
      ),
    ).toBe(true);
    const kmsBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "kms-rotate-btn",
      "kms rotate button",
    );
    await clickNode(host.container, kmsBtn);
    await flushUi();
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/security/kms/rotate"))).toBe(
      true,
    );
    expect(host.container.text()).toContain("v3 (dek_live_v3)");

    // Tab 4: OTel Flamegraph, Rubric Evals & Figma Spatial Pins
    await clickNode(
      host.container,
      findNode(host.container, (n) => n.attributes["data-testid"] === "v9-tab-otel", "otel tab"),
    );
    await flushUi();
    await flushUi();
    expect(host.container.text()).toContain("gen_ai.room.turn.live");
    expect(host.container.text()).toContain("Production Policy Rubric");
    expect(host.container.text()).toContain("Linear Agent SDK Router");
    expect(host.container.text()).toContain("Hero Token Grid");
    expect(host.container.text()).toContain("KMR-301");
  });

  it("renders an honest disabled state without preview data or internal flag names on 404 FEATURE_DISABLED", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        makeJsonResponse({ error: { code: "FEATURE_DISABLED", message: "Flag off" } }, 404),
      ),
    );

    await act(async () => {
      host.root.render(
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <MemoryRouter>
                <V9ControlCenterPage />
              </MemoryRouter>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>,
      );
    });
    await flushUi();

    const text = host.container.text();
    expect(text).toContain("Not enabled for this workspace");
    expect(text).not.toContain("Feature Flag Preview");
    expect(text).not.toContain("V9_WEBAUTHN_STEPUP_ENABLED");
    expect(text).not.toContain("Platform Touch ID");
    expect(text).not.toContain("404 FEATURE_DISABLED");
  });

  it("maps COSE WebAuthn algorithms, parses snake_case N3 register options, and surfaces non-404 errors without preview data", async () => {
    expect(formatWebAuthnAlgorithm(-8)).toBe("Ed25519");
    expect(formatWebAuthnAlgorithm(-7)).toBe("ES256");
    expect(formatWebAuthnAlgorithm(-257)).toBe("RS256");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("/security/webauthn/register/options")) {
          return makeJsonResponse({
            challenge_id: "chg_01",
            challenge_b64url: "YWJjMTIz",
            rp_id: "kumiro.example",
            rp_name: "Kumiro",
            user_id: "usr_01",
            user_name: "alex-demo@kumiro.example",
            user_display_name: "Alex Rivera",
          });
        }
        return makeJsonResponse(
          { error: { code: "INTERNAL_ERROR", message: "Upstream 500" } },
          500,
        );
      }),
    );

    const opts = await requestWebAuthnRegisterOptions(ORG_ID, "YubiKey 5C");
    expect(opts.challenge_id).toBe("chg_01");
    expect(opts.challenge).toBe("YWJjMTIz");
    expect(opts.rp.id).toBe("kumiro.example");
    expect(opts.user.displayName).toBe("Alex Rivera");

    await act(async () => {
      host.root.render(
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <MemoryRouter>
                <V9ControlCenterPage />
              </MemoryRouter>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>,
      );
    });
    await flushUi();

    expect(host.container.text()).toContain("Upstream 500");
    expect(host.container.text()).not.toContain("MacBook Pro Touch ID");
  });
});

const SAMPLE_BACKEND_REPLAY = {
  slug: "pkce-hardening-live",
  title: "Multi-Agent OAuth PKCE Hardening",
  subtitle: "DLP-scrubbed replay verified from room ledger.",
  pack_id: "dev-release-pack",
  pack_name: "Software Release Control Pack",
  dlp_scrubbed: true,
  merkle_root_sha256: "sha256:9f84c2e17b04a703",
  verified_at: "2026-12-16T05:00:00.000Z",
  steps: [
    {
      seq: 101,
      event_id: "rep_evt_101",
      kind: "agent",
      actor_name: "Claude Code",
      actor_role: "Coding Lead",
      timestamp: "00:04",
      summary: "Acquired atomic path lease on OAuth redirect validator",
      body: "Claimed exclusive write lease before inspecting redirect checks.",
      sha256: "sha256:41a9c0e2",
    },
    {
      seq: 102,
      event_id: "rep_evt_102",
      kind: "diff",
      actor_name: "Claude Code",
      actor_role: "Coding Lead",
      timestamp: "00:18",
      summary: "Synthesized strict URL hostname check patch",
      body: "Replaced prefix match with parsed URL host equality.",
      sha256: "sha256:7b21f8d0",
      diff: [
        "--- a/apps/api/src/oauth-route.ts",
        "+++ b/apps/api/src/oauth-route.ts",
        "@@ -84,1 +84,2 @@ export function validateRedirect(uri: string) {",
        "-  return uri.startsWith('http://127.0.0.1');",
        "+  return new URL(uri).hostname === '127.0.0.1';",
      ].join("\n"),
    },
    {
      seq: 103,
      event_id: "rep_evt_103",
      kind: "agent",
      actor_name: "Codex Builder",
      actor_role: "Builder",
      timestamp: "00:36",
      summary: "Ran test assertions in worktree",
      body: "Recorded verification receipt.",
      sha256: "sha256:c04e91b5",
    },
    {
      seq: 104,
      event_id: "rep_evt_104",
      kind: "approval",
      actor_name: "Gemini Reviewer",
      actor_role: "Reviewer",
      timestamp: "00:52",
      summary: "Approved merge gate",
      body: "Human operator signed approval.",
      sha256: "sha256:9f84c2e1",
      approval_status: "approved",
    },
  ],
};

describe("V9-UI-6 Pillar C: Public Room Replay & 1-Click Fork Pack", () => {
  it("loads a backend replay payload cleanly, filters timeline steps, and executes 1-Click Fork Pack to Workspace", async () => {
    const forkCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith("/v1/public/replays/pkce-hardening-live")) {
          return makeJsonResponse(SAMPLE_BACKEND_REPLAY);
        }
        if (u.pathname.endsWith("/replays/pkce-hardening-live/fork") && init?.method === "POST") {
          forkCalls.push(u.pathname);
          return makeJsonResponse({
            ok: true,
            room_id: "room_forked_99",
            room_name: "fork-pkce-release",
            pack_id: "dev-release-pack",
            forked_from_slug: "pkce-hardening-live",
          });
        }
        return makeJsonResponse({}, 404);
      }),
    );

    await act(async () => {
      host.root.render(
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <MemoryRouter initialEntries={["/replay/pkce-hardening-live"]}>
                <Routes>
                  <Route path="/replay/:slug" element={<RoomReplayPage />} />
                </Routes>
              </MemoryRouter>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>,
      );
    });
    await flushUi();

    expect(host.container.text()).toContain("Multi-Agent OAuth PKCE Hardening");
    expect(host.container.text()).toContain("DLP Scrubbed & SHA-256 Verified");
    expect(host.container.text()).toContain("1-Click Fork Pack to Workspace");

    // Filter to Diff only
    const diffBtn = host.container.button("Diff");
    await clickNode(host.container, diffBtn);
    await flushUi();
    expect(host.container.text()).toContain("validateRedirect");
    expect(host.container.text()).toContain("Step 1 / 1");

    // Trigger 1-Click Fork Pack
    const forkBtn = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "fork-pack-btn",
      "fork-pack-btn",
    );
    await clickNode(host.container, forkBtn);
    await flushUi();
    expect(forkCalls).toHaveLength(1);
    expect(host.container.text()).toContain("#fork-pkce-release");
  });

  it("renders honest unavailable state for unknown public replay slugs without fabricating data", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => makeJsonResponse({ error: { code: "NOT_FOUND" } }, 404)),
    );

    await act(async () => {
      host.root.render(
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <MemoryRouter initialEntries={["/replay/unknown-private-slug"]}>
                <Routes>
                  <Route path="/replay/:slug" element={<RoomReplayPage />} />
                </Routes>
              </MemoryRouter>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>,
      );
    });
    await flushUi();

    expect(host.container.text()).toContain("This replay is not available yet");
    expect(host.container.text()).toContain("Back to Kumiro");
    expect(host.container.text()).not.toContain("validateRedirect");
  });

  it("uses inputValue helper to update replay scrubber cleanly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => makeJsonResponse(SAMPLE_BACKEND_REPLAY)),
    );

    await act(async () => {
      host.root.render(
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <MemoryRouter initialEntries={["/replay/pkce-hardening-live"]}>
                <Routes>
                  <Route path="/replay/:slug" element={<RoomReplayPage />} />
                </Routes>
              </MemoryRouter>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>,
      );
    });
    await flushUi();

    const range = findNode(
      host.container,
      (n) => n.tagName === "input" && n.attributes["aria-label"] === "Timeline step scrubber",
      "scrubber range",
    );
    await inputValue(host.container, range, "0");
    expect(host.container.text()).toContain("Step 1 / 4");
  });

  it("omits nested <main> when embedded in Console and reflects dlp_scrubbed=false honestly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        makeJsonResponse({
          slug: "unscrubbed-live-check",
          title: "Live Replay Check",
          summary: "Live replay summary",
          room_name: "release-control",
          pack_id: "dev-pack",
          pack_name: "Engineering Pack",
          dlp_scrubbed: false,
          sha256_digest: "sha256:001122334455",
          steps: [
            {
              id: "st_1",
              seq: 1,
              timestamp: "2026-12-16T05:00:00Z",
              kind: "agent",
              actor_name: "Claude Code",
              actor_role: "Agent",
              title: "Checked lint",
              body: "All clean.",
            },
          ],
        }),
      ),
    );

    await act(async () => {
      host.root.render(
        <ThemeProvider>
          <I18nProvider>
            <ToastProvider>
              <MemoryRouter initialEntries={["/app/replays/unscrubbed-live-check"]}>
                <Routes>
                  <Route path="/app/replays/:slug" element={<RoomReplayPage inConsole />} />
                </Routes>
              </MemoryRouter>
            </ToastProvider>
          </I18nProvider>
        </ThemeProvider>,
      );
    });
    await flushUi();

    expect(host.container.all().some((n) => n.tagName === "main")).toBe(false);
    expect(host.container.text()).toContain("Unscrubbed Replay · SHA-256 Digest");
    expect(host.container.text()).toContain("sha256:001122334455");
    expect(host.container.text()).not.toContain("DLP Scrubbed & SHA-256 Verified");
  });
});
