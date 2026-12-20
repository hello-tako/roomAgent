import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, getStoredSession, saveSession } from "../api/session";
import { McpDeviceApprovePage } from "../console/McpOAuthConsentPage";
import { escapeTomlString, RoomPage } from "../console/RoomPage";
import { AgentsPage } from "../console/TasksAndAgentsPages";
import { AGENT_BRANDS, formatMcpJoinInstruction, LEGACY_MCP_URL } from "../shared/agent-logos";
import { MCP_URL } from "../shared/constants";
import { I18nProvider } from "../shared/i18n";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";
import { mountHost, type Host } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const ORG_ID = "org_v11_prod_ux_test";
const ROOM_ID = "room_v11_prod_ux_test";

vi.mock("../console/ConsoleLayout", () => ({
  useConsole: () => ({
    orgId: ORG_ID,
    user: {
      id: "usr_v11_01",
      display_name: "Demo Operator",
      email: "operator-demo@kumiro.example",
      provider: "github",
    },
    activeWorkspace: {
      id: ORG_ID,
      name: "Kumiro Prod UX",
      slug: "kumiro-prod-ux",
      status: "active",
      role: "owner",
    },
    workspaces: [
      {
        id: ORG_ID,
        name: "Kumiro Prod UX",
        slug: "kumiro-prod-ux",
        status: "active",
        role: "owner",
      },
    ],
    rooms: [
      {
        id: ROOM_ID,
        name: "ops-room",
        department_id: null,
        status: "active",
        created_at: "2026-12-17T00:00:00.000Z",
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

async function flushUi(ticks = 10) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function findNode(container: Host, predicate: (node: Host) => boolean, desc: string): Host {
  const found = container.all().find(predicate);
  if (!found) throw new Error(`Missing node: ${desc} in:\n${container.text()}`);
  return found;
}

async function clickNode(container: Host, node: Host) {
  if ("disabled" in node.attributes) {
    throw new Error(`Cannot click disabled node: ${node.text()}`);
  }
  const ev = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

async function changeSelect(container: Host, select: Host, value: string) {
  select.setAttribute("value", value);
  for (const child of select.children) {
    child.selected = child.attributes.value === value;
  }
  const ev = new Event("change", { bubbles: true });
  Object.defineProperty(ev, "target", { value: select });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

function setupBrowserGlobals() {
  const store = new Map<string, string>();
  Object.assign(window, {
    innerWidth: 1280,
    setInterval: () => 1,
    clearInterval: () => {},
    clearTimeout: () => {},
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
  const origCreateTextNode = document.createTextNode.bind(document);
  Object.assign(document, {
    cookie: "",
    createTextNode: (text: string) => {
      const node = origCreateTextNode(text);
      Object.defineProperty(node, "nodeValue", {
        configurable: true,
        get() {
          return node.textContent;
        },
        set(val: unknown) {
          node.textContent = val == null ? "" : String(val);
        },
      });
      return node;
    },
  });
  saveSession({
    orgId: ORG_ID,
    token: "placeholder-v11-session",
    expiresAt: "2099-01-01T00:00:00.000Z",
    workspaces: [
      {
        id: ORG_ID,
        name: "Kumiro Prod UX",
        slug: "kumiro-prod-ux",
        status: "active",
        role: "owner",
      },
    ],
    user: {
      id: "usr_v11_01",
      display_name: "Demo Operator",
      email: "operator-demo@kumiro.example",
      provider: "github",
    },
  });
}

async function renderRoomPage() {
  await act(async () => {
    host.root.render(
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={[`/app/rooms/${ROOM_ID}`]}>
              <Routes>
                <Route path="/app/rooms/:roomId" element={<RoomPage />} />
                <Route path="/app/agents" element={<div>Agents Route</div>} />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
  });
  await flushUi();
}

beforeEach(() => {
  host = mountHost();
  setupBrowserGlobals();
});

afterEach(async () => {
  await act(async () => host.root.unmount());
  clearSession();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("V11-W1-D: RoomPage Connect Modal production UX", () => {
  it("opens UniversalConnectAgentModal from + Add agent without legacy gateway jargon and escapes TOML strings", async () => {
    expect(escapeTomlString('a\\b"c\nd\re\tf')).toBe('a\\\\b\\"c\\nd\\re\\tf');

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/rooms/${ROOM_ID}`)) {
        return makeJsonResponse({
          room: {
            id: ROOM_ID,
            name: "ops-room",
            department_id: null,
            status: "active",
            created_at: "2026-12-17T00:00:00.000Z",
          },
          head_seq: 0,
          members: [
            {
              employee_id: "emp_claude_01",
              display_name: "Claude Code",
              status: "active",
              joined_at: "2026-12-17T00:00:00.000Z",
            },
          ],
          presence: [{ employee_id: "emp_claude_01", state: "offline", active_work_count: 0 }],
          task_counts: [],
          deliveries: [],
        });
      }
      if (url.includes("/messages"))
        return makeJsonResponse({ head_seq: 0, events: [], has_more: false });
      if (url.includes("/events")) return makeJsonResponse({ head_seq: 0, events: [] });
      if (url.includes("/tasks")) return makeJsonResponse({ items: [] });
      if (url.includes("/leases")) return makeJsonResponse({ leases: [] });
      if (url.includes("/memory")) return makeJsonResponse({ notes: [] });
      if (url.includes("/elicitations")) return makeJsonResponse({ elicitations: [] });
      if (url.includes("/employees")) return makeJsonResponse({ items: [], next_cursor: null });
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    await renderRoomPage();

    expect(host.container.text()).not.toContain("launch a playbook above");
    expect(host.container.text()).not.toContain("V7 Gateway");

    const addAgentBtn = findNode(
      host.container,
      (n) => n.tagName === "button" && n.attributes["data-testid"] === "header-add-agent-btn",
      "Add agent button",
    );
    await clickNode(host.container, addAgentBtn);
    await flushUi();

    const modal = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "connect-agent-modal",
      "UniversalConnectAgentModal",
    );
    expect(modal.text()).not.toContain("V7 Gateway");
    expect(
      findNode(
        modal,
        (n) => n.attributes["data-testid"] === "connect-agent-tablist",
        "connect-agent-tablist",
      ),
    ).toBeDefined();
  });
});

describe("V11-W1-D: agent-logos JSON snippet validity", () => {
  it("outputs strict schema-valid JSON without inline comments or $comment for Cursor, Windsurf, and Copilot", () => {
    for (const id of ["cursor", "windsurf", "copilot"] as const) {
      const brand = AGENT_BRANDS[id];
      const snippet = brand.mcpSnippet("JOIN-777");
      expect(snippet, `${id} must not start with // or #`).not.toMatch(/^\s*(?:\/\/|#)/m);
      const parsed = JSON.parse(snippet) as Record<string, unknown>;
      expect(parsed).toBeTypeOf("object");
      expect(parsed).not.toHaveProperty("$comment");
      expect(snippet).not.toContain("$comment");
      expect(snippet).toContain(MCP_URL);

      const pure = JSON.parse(brand.mcpSnippetConfig("JOIN-777")) as Record<string, unknown>;
      expect(pure).not.toHaveProperty("$comment");
      expect(parsed).toEqual(pure);
      if (id === "copilot") {
        expect(parsed).toEqual({ servers: { kumiro: { type: "http", url: LEGACY_MCP_URL } } });
      } else if (id === "windsurf") {
        expect(parsed).toEqual({ mcpServers: { kumiro: { serverUrl: LEGACY_MCP_URL } } });
      } else {
        expect(parsed).toEqual({ mcpServers: { kumiro: { url: LEGACY_MCP_URL } } });
      }
    }
    expect(formatMcpJoinInstruction("JOIN-777")).toBe(
      "Connect to my Kumiro room using one-time join code JOIN-777.",
    );
  });
});

describe("V11-W1-D: AgentsPage drawer avatar status honesty", () => {
  it("shows offline for suspended and 0-session employees, online only with active session/presence, and tripped when tripped", async () => {
    const employeeList = [
      {
        id: "emp_suspended",
        display_name: "Claude Suspended",
        status: "suspended",
        created_at: "2026-12-17T00:00:00.000Z",
        online: true,
      },
      {
        id: "emp_idle_zero",
        display_name: "Cursor Zero",
        status: "active",
        created_at: "2026-12-17T00:00:00.000Z",
        online: false,
      },
      {
        id: "emp_active_live",
        display_name: "Gemini Live",
        status: "active",
        created_at: "2026-12-17T00:00:00.000Z",
        online: false,
      },
      {
        id: "emp_tripped",
        display_name: "Codex Tripped",
        status: "tripped",
        created_at: "2026-12-17T00:00:00.000Z",
        online: false,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/emp_active_live/sessions")) {
          return makeJsonResponse({
            sessions: [
              {
                id: "ses_live_01",
                issued_at: "2026-12-17T00:00:00.000Z",
                expires_at: "2099-01-01T00:00:00.000Z",
              },
            ],
          });
        }
        if (url.endsWith("/sessions")) {
          return makeJsonResponse({ sessions: [] });
        }
        for (const emp of employeeList) {
          if (url.endsWith(`/employees/${emp.id}`)) {
            return makeJsonResponse({
              id: emp.id,
              display_name: emp.display_name,
              status: emp.status,
              created_at: emp.created_at,
              roles: [],
              permissions: ["room.read"],
            });
          }
        }
        if (url.includes("/employees")) {
          return makeJsonResponse({ items: employeeList, next_cursor: null });
        }
        return makeJsonResponse({});
      }),
    );

    await act(async () => {
      host.root.render(
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={["/app/agents"]}>
              <AgentsPage />
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>,
      );
    });
    await flushUi();

    const openAndReadDrawerStatus = async (name: string) => {
      const btn = findNode(
        host.container,
        (n) => n.tagName === "button" && n.text().includes(name),
        `card button ${name}`,
      );
      await clickNode(host.container, btn);
      await flushUi();
      const drawer = findNode(
        host.container,
        (n) => n.attributes["data-testid"] === "agent-detail-drawer",
        "agent-detail-drawer",
      );
      const dot = findNode(
        drawer,
        (n) => n.tagName === "span" && typeof n.attributes.title === "string",
        `drawer status dot for ${name}`,
      );
      return dot.attributes.title;
    };

    expect(await openAndReadDrawerStatus("Claude Suspended")).toBe("offline");
    expect(await openAndReadDrawerStatus("Cursor Zero")).toBe("offline");
    expect(await openAndReadDrawerStatus("Gemini Live")).toBe("online");
    expect(await openAndReadDrawerStatus("Codex Tripped")).toBe("tripped");
  });
});

describe("V11-W1-D: McpDeviceApprovePage (/app/device)", () => {
  it.each([
    ["info", "TOTP_REQUIRED"],
    ["approve", "TOTP_REQUIRED"],
    ["info", "SESSION_INVALID"],
    ["approve", "SESSION_INVALID"],
  ])("handles device %s returning %s at the OAuth response root", async (endpoint, code) => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(`/oauth/mcp/device/${endpoint}`))
        return makeJsonResponse({ error: "access_denied", code }, 401);
      if (url.includes("/device/info"))
        return makeJsonResponse({ client_id: "cli_test", scopes: [] });
      return makeJsonResponse({ items: [{ id: "emp_1", display_name: "Muse", status: "active" }] });
    });
    await act(async () =>
      host.root.render(
        <MemoryRouter initialEntries={["/app/device?user_code=abcd-1234"]}>
          <Routes>
            <Route path="/app/device" element={<McpDeviceApprovePage />} />
            <Route path="/app/auth/totp" element={<div>Verify</div>} />
            <Route path="/app/login" element={<div>Login</div>} />
          </Routes>
        </MemoryRouter>,
      ),
    );
    await flushUi();
    if (endpoint === "approve") {
      await clickNode(host.container, host.container.button("Allow"));
      await flushUi();
    }
    if (code === "TOTP_REQUIRED") {
      expect(host.container.text()).toContain("Verify");
      expect(getStoredSession()?.totpRequired).toBe(true);
    } else {
      expect(host.container.text()).toContain("Login");
      expect(getStoredSession()).toBeNull();
    }
  });

  it("fetches /oauth/mcp/device/info, displays client/scopes/target room, submits room_id with credentials + CSRF, and supports manual fallback", async () => {
    document.cookie = "__Host-kumiro_csrf=placeholder-csrf-123";
    const infoCalls: Array<{ url: string; init?: RequestInit }> = [];
    const approveCalls: Array<{ url: string; init?: RequestInit }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/oauth/mcp/device/info")) {
          infoCalls.push({ url, init });
          return makeJsonResponse({
            client_id: "cli_kumiro_01",
            client_name: "Kumiro CLI",
            scopes: ["room.read", "room.message.send"],
            target_room_id: "room_target_99",
            target_room_name: "launch-war-room",
            expires_at: "2099-01-01T00:10:00.000Z",
          });
        }
        if (url.includes("/employees")) {
          return makeJsonResponse({
            items: [
              {
                id: "emp_00000000000000000000000000000001",
                display_name: "Claude Builder",
                status: "active",
                created_at: "2026-12-17T00:00:00.000Z",
                online: false,
              },
              {
                id: "emp_00000000000000000000000000000002",
                display_name: "Gemini Reviewer",
                status: "active",
                created_at: "2026-12-17T00:00:00.000Z",
                online: true,
              },
            ],
            next_cursor: null,
          });
        }
        if (url.endsWith("/oauth/mcp/device/approve")) {
          approveCalls.push({ url, init });
          return makeJsonResponse({ ok: true, status: "approved" });
        }
        return makeJsonResponse({});
      }),
    );

    await act(async () => {
      host.root.render(
        <MemoryRouter initialEntries={["/app/device?user_code=abcd-1234"]}>
          <Routes>
            <Route path="/app/device" element={<McpDeviceApprovePage />} />
            <Route path="/app/login" element={<div>Login</div>} />
          </Routes>
        </MemoryRouter>,
      );
    });
    await flushUi();

    expect(infoCalls).toHaveLength(1);
    expect(infoCalls[0]!.url).toContain("user_code=ABCD-1234");
    expect(infoCalls[0]!.url).toContain(`org_id=${ORG_ID}`);
    expect(infoCalls[0]!.init?.credentials).toBe("include");
    expect((infoCalls[0]!.init?.headers as Record<string, string>).authorization).toBe(
      "Bearer placeholder-v11-session",
    );

    const infoCard = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "device-info-card",
      "device-info-card",
    );
    expect(infoCard.text()).toContain("Kumiro CLI");
    expect(infoCard.text()).toContain("room.read");
    expect(infoCard.text()).toContain("room.message.send");
    const targetRoomBox = findNode(
      infoCard,
      (n) => n.attributes["data-testid"] === "device-target-room-callout",
      "device-target-room-callout",
    );
    expect(targetRoomBox.text()).toContain("Target room:");
    expect(targetRoomBox.text()).toContain("launch-war-room");

    const select = findNode(
      host.container,
      (n) => n.tagName === "select" && n.attributes["aria-label"] === "AI Employee",
      "AI Employee select",
    );
    expect(select.text()).toContain("Claude Builder (emp_00000000000000000000000000000001)");
    expect(select.text()).toContain("Gemini Reviewer (emp_00000000000000000000000000000002)");
    expect(select.text()).toContain("Enter ID manually");

    await changeSelect(host.container, select, "emp_00000000000000000000000000000001");
    await flushUi();
    await clickNode(host.container, host.container.button("Allow"));
    await flushUi();

    expect(approveCalls).toHaveLength(1);
    const call = approveCalls[0]!;
    expect(call.init?.credentials).toBe("include");
    const headers = call.init?.headers as Record<string, string>;
    expect(headers["x-csrf-token"]).toBe("placeholder-csrf-123");
    expect(headers.authorization).toBe("Bearer placeholder-v11-session");
    expect(JSON.parse(String(call.init?.body))).toEqual({
      user_code: "ABCD-1234",
      org_id: ORG_ID,
      employee_id: "emp_00000000000000000000000000000001",
      decision: "approve",
      room_id: "room_target_99",
    });
    expect(host.container.text()).toContain("Device authorized.");

    // Switching to "Enter ID manually" reveals the manual emp_... input.
    await changeSelect(host.container, select, "__manual__");
    await flushUi();
    const manualInput = findNode(
      host.container,
      (n) => n.tagName === "input" && n.attributes.placeholder === "emp_...",
      "manual Employee ID input",
    );
    expect(manualInput).toBeDefined();
  });

  it("does not flash manual input while loading, shows empty-org hint when 0 employees, and reports HTTP status on non-JSON errors", async () => {
    let resolveEmployees: ((res: Response) => void) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/employees")) {
          return new Promise<Response>((resolve) => {
            resolveEmployees = resolve;
          });
        }
        if (url.includes("/oauth/mcp/device/info")) {
          return new Response("<html>Bad Gateway</html>", {
            status: 502,
            headers: { "content-type": "text/html" },
          });
        }
        if (url.endsWith("/oauth/mcp/device/approve")) {
          return new Response("Service Unavailable", {
            status: 503,
            headers: { "content-type": "text/plain" },
          });
        }
        return makeJsonResponse({});
      }),
    );

    await act(async () => {
      host.root.render(
        <MemoryRouter initialEntries={["/app/device?user_code=WXYZ-5678"]}>
          <McpDeviceApprovePage />
        </MemoryRouter>,
      );
    });
    await flushUi(3);

    // While loading employees, manual Employee ID input must NOT flash.
    expect(host.container.text()).toContain("Loading AI employees");
    expect(
      host.container
        .all()
        .some((n) => n.tagName === "input" && n.attributes.placeholder === "emp_..."),
    ).toBe(false);

    // Non-JSON 502 from /device/info displays HTTP status rather than "Network error".
    const infoErr = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "device-info-error",
      "device-info-error",
    );
    expect(infoErr.text()).toContain("502");
    expect(infoErr.text()).not.toContain("Network error");

    // Resolve with 0 employees -> clear hint + link to /app/agents + manual fallback.
    resolveEmployees!(makeJsonResponse({ items: [], next_cursor: null }));
    await flushUi();
    expect(host.container.all().some((n) => n.tagName === "select")).toBe(false);
    const hint = findNode(
      host.container,
      (n) => n.attributes["data-testid"] === "device-no-employees-hint",
      "device-no-employees-hint",
    );
    expect(hint.text()).toContain("No AI employees found");
    expect(findNode(hint, (n) => n.tagName === "a", "Create an agent link").attributes.href).toBe(
      "/app/agents",
    );
    expect(
      host.container
        .all()
        .some((n) => n.tagName === "input" && n.attributes.placeholder === "emp_..."),
    ).toBe(true);

    // Non-JSON 503 on deny displays HTTP status rather than "Network error".
    await clickNode(host.container, host.container.button("Deny"));
    await flushUi();
    const alerts = host.container.all().filter((n) => n.attributes.role === "alert");
    expect(alerts.some((a) => a.text().includes("503"))).toBe(true);
    expect(alerts.some((a) => a.text().includes("Network error"))).toBe(false);
  });

  it("keeps Allow disabled until /oauth/mcp/device/info completes", async () => {
    let resolveInfo: ((res: Response) => void) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/oauth/mcp/device/info")) {
          return new Promise<Response>((resolve) => {
            resolveInfo = resolve;
          });
        }
        if (url.includes("/employees")) {
          return makeJsonResponse({
            items: [
              {
                id: "emp_00000000000000000000000000000001",
                display_name: "Claude Builder",
                status: "active",
                created_at: "2026-12-17T00:00:00Z",
                online: true,
              },
            ],
            next_cursor: null,
          });
        }
        return makeJsonResponse({});
      }),
    );

    await act(async () => {
      host.root.render(
        <MemoryRouter initialEntries={["/app/device?user_code=HOLD-9999"]}>
          <McpDeviceApprovePage />
        </MemoryRouter>,
      );
    });
    await flushUi(4);

    expect(host.container.button("Allow").attributes).toHaveProperty("disabled");

    resolveInfo!(
      makeJsonResponse({
        client_id: "cli_kumiro_01",
        client_name: "Kumiro CLI",
        scopes: ["room.read"],
        target_room_id: "room_target_99",
        target_room_name: "launch-war-room",
        expires_at: "2099-01-01T00:10:00.000Z",
      }),
    );
    await flushUi();

    expect(host.container.button("Allow").attributes).not.toHaveProperty("disabled");
  });
});
