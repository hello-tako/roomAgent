import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSession, saveSession } from "../api/session";
import { McpOAuthConsentPage } from "../console/McpOAuthConsentPage";
import { mountHost } from "./react-host";

const ui = vi.hoisted(() => ({ v7: false }));
vi.mock(import("../shared/constants"), async (original) => ({
  ...(await original()),
  get V7_UI() {
    return ui.v7;
  },
}));
const path = "/app/oauth/mcp/consent?client_id=placeholder-client&redirect_uri=placeholder-uri";
const agent = { id: "placeholder-id", display_name: "placeholder-agent" };
const page = (next_cursor: string | null = null) => Response.json({ items: [agent], next_cursor });
const employees = vi.fn<() => Response>();
let host: ReturnType<typeof mountHost>;
function Login() {
  return <p>{useLocation().search}</p>;
}
async function render() {
  await act(async () => {
    host.root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/app/oauth/mcp/consent" element={<McpOAuthConsentPage />} />
          <Route path="/app/login" element={<Login />} />
        </Routes>
      </MemoryRouter>,
    );
  });
  return host.container;
}

beforeEach(() => {
  host = mountHost();
  saveSession({
    orgId: "placeholder-org",
    token: "placeholder-session",
    expiresAt: "2099-01-01",
    workspaces: [],
    user: {
      id: "placeholder-user",
      display_name: "placeholder-name",
      email: "placeholder-email",
      provider: "github",
    },
  });
  employees.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.includes("/client-info?")
        ? Response.json({ client_name: "placeholder-client" })
        : employees(),
    ),
  );
});
afterEach(async () => {
  await act(() => host.root.unmount());
  clearSession();
  vi.unstubAllGlobals();
});

describe.each([false, true])("MCP consent with V7 %s", (v7) => {
  beforeEach(() => {
    ui.v7 = v7;
  });
  it("reads items through the final page and verifies the client once", async () => {
    employees.mockReturnValueOnce(page("placeholder-a/b")).mockReturnValueOnce(
      Response.json({
        items: [{ id: "placeholder-second", display_name: "placeholder-other" }],
        next_cursor: null,
      }),
    );
    const view = await render();
    expect(view.text()).toContain(agent.display_name);
    expect(view.text()).toContain("placeholder-other");
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenLastCalledWith(
      expect.stringContaining("after=placeholder-a%2Fb"),
      expect.anything(),
    );
    expect("disabled" in view.button("Allow").attributes).toBe(v7);
  });
  it("discards incomplete results, shows a retry, and restores single-agent approval", async () => {
    employees
      .mockReturnValueOnce(page("placeholder-next"))
      .mockReturnValueOnce(new Response(null, { status: 503 }))
      .mockReturnValueOnce(page());
    const view = await render();
    expect(view.text()).toContain("Could not load all AI employees");
    expect(view.text()).not.toContain(agent.display_name);
    expect(view.button("Allow").attributes).toHaveProperty("disabled");
    await view.click("Retry");
    expect(view.text()).toContain(agent.display_name);
    expect(view.button("Allow").attributes).not.toHaveProperty("disabled");
  });
  it("returns to sign-in with the original request on a later 401", async () => {
    employees
      .mockReturnValueOnce(page("placeholder-next"))
      .mockReturnValueOnce(new Response(null, { status: 401 }));
    const view = await render();
    expect(view.text()).toContain(`reason=expired&next=${encodeURIComponent(path)}`);
  });
  it("stops cyclic cursors", async () => {
    employees.mockImplementation(() => page("placeholder-loop"));
    expect((await render()).text()).toContain("Retry");
    expect(employees).toHaveBeenCalledTimes(2);
  });
  it("limits requests even for distinct cursors", async () => {
    let n = 0;
    employees.mockImplementation(() => page(`placeholder-${++n}`));
    expect((await render()).text()).toContain("Retry");
    expect(employees).toHaveBeenCalledTimes(20);
  });
  it("distinguishes malformed data from a genuinely empty directory", async () => {
    employees
      .mockReturnValueOnce(Response.json({ employees: [agent] }))
      .mockReturnValueOnce(Response.json({ items: [] }));
    const view = await render();
    await view.click("Retry");
    expect(view.text()).toContain("No AI employees found");
    expect(view.button("Allow").attributes).toHaveProperty("disabled");
  });
});
