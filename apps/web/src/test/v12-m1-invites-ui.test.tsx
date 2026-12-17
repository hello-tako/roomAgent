import { act, type ReactElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscribeUpgradeRequired, type UpgradePromptDetail } from "../api/errors";
import { ApiError, requestJson } from "../api/kumiro";
import {
  clearAuthHandoff,
  clearSession,
  LEGAL_PRIVACY_VERSION,
  LEGAL_TERMS_VERSION,
  readAuthHandoff,
  saveAuthHandoff,
  saveSession,
} from "../api/session";
import { AuthCallbackPage } from "../console/AuthFlowPages";
import { InviteAcceptPage } from "../console/InviteAcceptPage";
import { TeamTab } from "../console/billing/TeamTab";
import { I18nProvider } from "../shared/i18n";
import { ThemeProvider } from "../shared/theme";
import { ToastProvider } from "../shared/ui";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const ORG_ID = "org_0123456789abcdef0123456789abcdef";
const SAMPLE_INVITE_TOKEN = `kmr_inv_${"a".repeat(48)}`;

let host: ReturnType<typeof mountHost>;

function findByTestId(root: Host, testId: string): Host {
  const node = root.all().find((n) => n.attributes["data-testid"] === testId);
  if (!node) throw new Error(`Missing data-testid="${testId}" in ${root.text()}`);
  return node;
}

function maybeByTestId(root: Host, testId: string): Host | undefined {
  return root.all().find((n) => n.attributes["data-testid"] === testId);
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function renderEl(element: ReactElement): Promise<void> {
  await act(async () => {
    host.root.render(element);
  });
  await flushMicrotasks();
}

async function clickNode(root: Host, target: Host): Promise<void> {
  const event = new Event("click", { bubbles: true });
  Object.defineProperty(event, "target", { value: target });
  await act(async () => {
    root.dispatchEvent(event);
  });
  await flushMicrotasks();
}

async function setInputValue(root: Host, input: Host, value: string): Promise<void> {
  input.setAttribute("value", value);
  const event = new Event("input", { bubbles: true });
  Object.defineProperty(event, "target", { value: input });
  await act(async () => {
    root.dispatchEvent(event);
  });
}

async function submitForm(root: Host, form: Host): Promise<void> {
  const event = new Event("submit", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "target", { value: form });
  await act(async () => {
    root.dispatchEvent(event);
  });
  await flushMicrotasks();
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setupSignedInSession(orgId = ORG_ID, email = "owner@example.invalid"): void {
  saveSession({
    orgId,
    token: `hum_${"b".repeat(64)}`,
    expiresAt: "2099-01-01T00:00:00Z",
    user: { id: "usr_owner_1", email, display_name: "Workspace Owner", provider: "github" },
    workspaces: [{ id: orgId, name: "Acme", slug: "acme", status: "active", role: "owner" }],
  });
}

beforeEach(() => {
  host = mountHost();
  const proto = Host.prototype as unknown as { focus?: () => void };
  if (!proto.focus) {
    proto.focus = () => undefined;
  }
  Object.assign(window, {
    clearTimeout,
    setInterval,
    clearInterval,
    location: {
      protocol: "https:",
      hostname: "console.kumiro.example",
      origin: "https://console.kumiro.example",
      assign: vi.fn(),
    },
  });
  vi.stubGlobal("navigator", {
    languages: ["en-US"],
    language: "en-US",
    clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
  clearSession();
  clearAuthHandoff();
});

afterEach(async () => {
  await act(async () => {
    host.root.unmount();
  });
  clearSession();
  clearAuthHandoff();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("M1 T022: TeamTab, InviteAcceptPage & requestJson 402 interceptor", () => {
  it("renders members, seats, and pending invites, submits an email invite, and confirms member removal", async () => {
    setupSignedInSession();
    const invitesState = [
      {
        invite_id: "hinv_01",
        org_id: ORG_ID,
        email: "pending@example.invalid",
        role: "member",
        status: "pending",
        expires_at: "2099-02-01T00:00:00Z",
        created_at: "2026-12-01T00:00:00Z",
      },
    ];
    let membersState = [
      {
        user_id: "usr_owner_1",
        display_name: "Workspace Owner",
        email: "owner@example.invalid",
        role: "owner",
        status: "active",
        is_primary_owner: true,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        user_id: "usr_member_2",
        display_name: "Ada Member",
        email: "ada@example.invalid",
        role: "member",
        status: "active",
        is_primary_owner: false,
        created_at: "2026-01-02T00:00:00Z",
        updated_at: "2026-01-02T00:00:00Z",
      },
    ];

    const calls: Array<{ method: string; url: string; body?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        const body = typeof init?.body === "string" ? init.body : undefined;
        calls.push({ method, url, body });

        if (method === "GET" && url.includes(`/v1/orgs/${ORG_ID}/members`)) {
          return jsonResponse({
            members: membersState,
            seats: { used: 3, active: 2, pending: 1, limit: 5 },
          });
        }
        if (method === "GET" && url.includes(`/v1/orgs/${ORG_ID}/invites`)) {
          return jsonResponse({ invites: invitesState });
        }
        if (method === "POST" && url.includes(`/v1/orgs/${ORG_ID}/invites`)) {
          const parsed = JSON.parse(body ?? "{}") as { email: string; role: string };
          const created = {
            invite_id: "hinv_02",
            org_id: ORG_ID,
            role: parsed.role,
            status: "pending",
            invite_token: SAMPLE_INVITE_TOKEN,
            expires_at: "2099-03-01T00:00:00Z",
            email_queued: true,
          };
          invitesState.unshift({
            invite_id: created.invite_id,
            org_id: ORG_ID,
            email: null as unknown as string,
            role: created.role,
            status: "pending",
            expires_at: created.expires_at,
            created_at: "2026-12-17T00:00:00Z",
          });
          return jsonResponse(created, 201);
        }
        if (method === "PATCH" && url.includes(`/v1/orgs/${ORG_ID}/members/usr_member_2`)) {
          const parsed = JSON.parse(body ?? "{}") as { role: string };
          membersState = membersState.map((m) =>
            m.user_id === "usr_member_2" ? { ...m, role: parsed.role } : m,
          );
          return jsonResponse({
            ok: true,
            org_id: ORG_ID,
            user_id: "usr_member_2",
            role: parsed.role,
            status: "active",
          });
        }
        if (method === "DELETE" && url.includes(`/v1/orgs/${ORG_ID}/invites/hinv_01`)) {
          const idx = invitesState.findIndex((inv) => inv.invite_id === "hinv_01");
          if (idx >= 0) invitesState.splice(idx, 1);
          return jsonResponse({
            ok: true,
            invite_id: "hinv_01",
            org_id: ORG_ID,
            status: "revoked",
          });
        }
        if (method === "DELETE" && url.includes(`/v1/orgs/${ORG_ID}/members/usr_member_2`)) {
          membersState = membersState.filter((m) => m.user_id !== "usr_member_2");
          return jsonResponse({ ok: true, status: "removed" });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }),
    );

    await renderEl(
      <MemoryRouter>
        <TeamTab orgId={ORG_ID} />
      </MemoryRouter>,
    );

    const renderedText = host.container.text();
    expect(renderedText.toLowerCase()).not.toContain("coming soon");
    expect(renderedText).toContain("3 / 5 seats used");
    expect(renderedText).toContain("Workspace Owner");
    expect(renderedText).toContain("Ada Member");
    expect(renderedText).toContain("ada@example.invalid");
    expect(renderedText).toContain("pending@example.invalid");

    // Zero manual usr_... inputs (only the email invite input exists)
    const inputs = host.container.all().filter((n) => n.tagName === "input");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.attributes["data-testid"]).toBe("team-invite-email");
    expect((inputs[0] as unknown as { type?: string } | undefined)?.type).toBe("email");

    // Role dropdown exposes all 5 canonical roles
    const roleSelect = findByTestId(host.container, "team-member-role-usr_member_2");
    const roleOptions = roleSelect.children
      .filter((c) => c.tagName === "option")
      .map((c) => c.attributes.value ?? c.text());
    expect(roleOptions).toEqual(["owner", "admin", "billing", "member", "guest"]);

    // Updating member role sends PATCH
    roleSelect.setAttribute("value", "billing");
    const changeEvent = new Event("change", { bubbles: true });
    Object.defineProperty(changeEvent, "target", { value: roleSelect });
    await act(async () => {
      host.container.dispatchEvent(changeEvent);
    });
    await flushMicrotasks();
    const patchCall = calls.find(
      (c) => c.method === "PATCH" && c.url.includes(`/v1/orgs/${ORG_ID}/members/usr_member_2`),
    );
    expect(patchCall).toBeDefined();
    expect(JSON.parse(patchCall?.body ?? "{}")).toEqual({ role: "billing" });

    // Billing link points to /app/billing
    const billingLink = host.container
      .all()
      .find((n) => n.tagName === "a" && n.attributes.href === "/app/billing");
    expect(billingLink).toBeDefined();

    // Submit email invite
    const emailInput = findByTestId(host.container, "team-invite-email");
    await setInputValue(host.container, emailInput, "newbie@example.invalid");
    const form = findByTestId(host.container, "team-invite-form");
    await submitForm(host.container, form);

    const postCall = calls.find((c) => c.method === "POST" && c.url.includes("/invites"));
    expect(postCall).toBeDefined();
    expect(JSON.parse(postCall?.body ?? "{}")).toEqual({
      email: "newbie@example.invalid",
      role: "member",
    });
    expect(findByTestId(host.container, "team-invite-copy-hinv_02")).toBeDefined();

    // Cancel pending invite opens ConfirmDialog before sending DELETE
    const cancelInviteBtn = findByTestId(host.container, "team-invite-cancel-hinv_01");
    await clickNode(host.container, cancelInviteBtn);
    expect(maybeByTestId(host.container, "confirm-dialog")).toBeDefined();
    expect(
      calls.some(
        (c) => c.method === "DELETE" && c.url.includes(`/v1/orgs/${ORG_ID}/invites/hinv_01`),
      ),
    ).toBe(false);
    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-confirm"));
    expect(
      calls.some(
        (c) => c.method === "DELETE" && c.url.includes(`/v1/orgs/${ORG_ID}/invites/hinv_01`),
      ),
    ).toBe(true);
    expect(maybeByTestId(host.container, "team-invite-row-hinv_01")).toBeUndefined();
    expect(findByTestId(host.container, "team-invites-table").text()).not.toContain(
      "pending@example.invalid",
    );

    // Remove member opens ConfirmDialog before sending DELETE
    const removeBtn = findByTestId(host.container, "team-member-remove-usr_member_2");
    await clickNode(host.container, removeBtn);
    expect(maybeByTestId(host.container, "confirm-dialog")).toBeDefined();
    expect(
      calls.some(
        (c) => c.method === "DELETE" && c.url.includes(`/v1/orgs/${ORG_ID}/members/usr_member_2`),
      ),
    ).toBe(false);

    const confirmBtn = findByTestId(host.container, "confirm-dialog-confirm");
    await clickNode(host.container, confirmBtn);
    expect(
      calls.some(
        (c) => c.method === "DELETE" && c.url.includes(`/v1/orgs/${ORG_ID}/members/usr_member_2`),
      ),
    ).toBe(true);
    expect(maybeByTestId(host.container, "team-member-row-usr_member_2")).toBeUndefined();
    expect(findByTestId(host.container, "team-members-list").text()).not.toContain("Ada Member");
  });

  it("InviteAcceptPage shows sign-in and sign-up links preserving ?next= when signed out", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/v1/invites/preview")) {
          return jsonResponse({
            org_name: "Orbital Labs",
            role: "admin",
            expires_at: "2099-05-01T00:00:00Z",
            status: "pending",
          });
        }
        if (url.includes("/auth/me")) {
          return jsonResponse({ error: { code: "SESSION_INVALID" } }, 401);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    await renderEl(
      <MemoryRouter initialEntries={[`/app/invite/${SAMPLE_INVITE_TOKEN}`]}>
        <Routes>
          <Route path="/app/invite/:token" element={<InviteAcceptPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const text = host.container.text();
    expect(text).toContain("Join Orbital Labs");
    expect(text).toContain("admin");

    const signInLink = findByTestId(host.container, "invite-signin-link");
    const signUpLink = findByTestId(host.container, "invite-signup-link");
    const expectedNext = `/app/invite/${SAMPLE_INVITE_TOKEN}`;

    const signInHref = signInLink.attributes.href;
    const signUpHref = signUpLink.attributes.href;
    expect(signInHref).toBeDefined();
    expect(signUpHref).toBeDefined();
    const signInUrl = new URL(signInHref ?? "", "https://console.kumiro.example");
    const signUpUrl = new URL(signUpHref ?? "", "https://console.kumiro.example");
    expect(signInUrl.pathname).toBe("/app/login");
    expect(signInUrl.searchParams.get("next")).toBe(expectedNext);
    expect(signUpUrl.pathname).toBe("/app/signup");
    expect(signUpUrl.searchParams.get("next")).toBe(expectedNext);
  });

  it("InviteAcceptPage accepts invite when signed in, switches workspace, and navigates to /app/overview", async () => {
    const oldOrg = "org_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const newOrg = "org_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    setupSignedInSession(oldOrg, "joiner@example.invalid");

    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = (init?.method ?? "GET").toUpperCase();
        calls.push(`${method} ${new URL(url).pathname}`);
        if (url.includes("/v1/invites/preview")) {
          return jsonResponse({
            org_name: "Joined Workspace",
            role: "member",
            expires_at: "2099-05-01T00:00:00Z",
            status: "pending",
          });
        }
        if (method === "POST" && url.includes("/v1/invites/accept")) {
          return jsonResponse({
            ok: true,
            org_id: newOrg,
            org_name: "Joined Workspace",
            role: "member",
          });
        }
        if (url.includes("/auth/me")) {
          return jsonResponse({ error: { code: "SESSION_INVALID" } }, 401);
        }
        if (method === "POST" && url.includes("/auth/switch-workspace")) {
          return jsonResponse({
            workspace_id: newOrg,
            session_id: "ses_new",
            token: `hum_${"c".repeat(64)}`,
            expires_at: "2099-01-01T00:00:00Z",
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }),
    );

    await renderEl(
      <MemoryRouter initialEntries={[`/app/invite/${SAMPLE_INVITE_TOKEN}`]}>
        <Routes>
          <Route path="/app/invite/:token" element={<InviteAcceptPage />} />
          <Route path="/app/overview" element={<div data-testid="overview-landed">Overview</div>} />
        </Routes>
      </MemoryRouter>,
    );

    const acceptBtn = findByTestId(host.container, "invite-accept-button");
    await clickNode(host.container, acceptBtn);
    await flushMicrotasks();

    expect(calls).toContain("POST /v1/invites/accept");
    expect(calls).toContain("POST /auth/switch-workspace");
    expect(findByTestId(host.container, "overview-landed")).toBeDefined();
  });

  it("InviteAcceptPage renders an honest expired state when preview status is expired", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/v1/invites/preview")) {
          return jsonResponse({
            org_name: "Expired Labs",
            role: "member",
            expires_at: "2020-01-01T00:00:00Z",
            status: "expired",
          });
        }
        if (url.includes("/auth/me")) {
          return jsonResponse({ error: { code: "SESSION_INVALID" } }, 401);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    await renderEl(
      <MemoryRouter initialEntries={[`/app/invite/${SAMPLE_INVITE_TOKEN}`]}>
        <Routes>
          <Route path="/app/invite/:token" element={<InviteAcceptPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(findByTestId(host.container, "invite-status-expired")).toBeDefined();
    expect(host.container.text()).toContain("Invitation expired");
    expect(host.container.text()).toContain("Expired Labs");
  });

  it("requestJson triggers inspectApiErrorResponse on HTTP 402 PLAN_LIMIT_REACHED", async () => {
    const emitted: UpgradePromptDetail[] = [];
    const unsubscribe = subscribeUpgradeRequired((detail) => {
      emitted.push(detail);
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          {
            error: {
              code: "PLAN_LIMIT_REACHED",
              message: "Your Free plan allows up to 1 seat.",
              details: {
                resource: "seats",
                current: 1,
                limit: 1,
                current_plan: "free",
                recommended_plan: "team_yearly",
                upgrade_url: "/app/billing?upgrade=team_yearly&reason=seats",
              },
              request_id: "req_t022_402",
            },
          },
          402,
        ),
      ),
    );

    try {
      await expect(requestJson("/v1/orgs/org_x/invites", { auth: false })).rejects.toBeInstanceOf(
        ApiError,
      );
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        code: "PLAN_LIMIT_REACHED",
        resource: "seats",
        current: 1,
        limit: 1,
        recommended_plan: "team_yearly",
      });
    } finally {
      unsubscribe();
    }
  });

  it("AuthCallbackPage requires explicit confirmation before accepting invite for a zero-workspace OAuth user with consent and shows errors cleanly", async () => {
    const store = new Map<string, string>();
    const storage: Storage = {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (k: string) => store.get(k) ?? null,
      key: (i: number) => [...store.keys()][i] ?? null,
      removeItem: (k: string) => {
        store.delete(k);
      },
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
    };
    const media = Object.assign(new EventTarget(), {
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("sessionStorage", storage);
    vi.stubGlobal("localStorage", storage);
    Object.assign(document.documentElement, {
      setAttribute: vi.fn(),
      getAttribute: vi.fn(() => "light"),
      classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() },
    });
    Object.assign(window, {
      sessionStorage: storage,
      localStorage: storage,
      matchMedia: () => media,
    });

    saveAuthHandoff({
      next: `/app/invite/${SAMPLE_INVITE_TOKEN}`,
      source: "signup",
      termsAccepted: true,
      termsVersion: LEGAL_TERMS_VERSION,
      privacyVersion: LEGAL_PRIVACY_VERSION,
    });

    const joinedOrgId = "org_cccccccccccccccccccccccccccccccc";
    const calls: Array<{ method: string; path: string; body?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        const method = (init?.method ?? "GET").toUpperCase();
        const body = typeof init?.body === "string" ? init.body : undefined;
        calls.push({ method, path: url.pathname, body });

        if (method === "GET" && url.pathname.endsWith("/oauth/google/workspaces")) {
          return jsonResponse({ link_required: false, workspaces: [], can_create: true });
        }
        if (method === "GET" && url.pathname.endsWith("/v1/invites/preview")) {
          return jsonResponse({
            org_name: "Invited Space",
            role: "member",
            expires_at: "2099-05-01T00:00:00Z",
            status: "pending",
          });
        }
        if (method === "POST" && url.pathname.endsWith("/oauth/google/accept-invite")) {
          return jsonResponse({
            workspace_id: joinedOrgId,
            workspace: { id: joinedOrgId, name: "Invited Space" },
            role: "member",
            session_id: "ses_inv_1",
            token: "",
            auth_mode: "cookie",
            token_type: "Cookie",
            expires_at: "2099-01-01T00:00:00Z",
            totp_required: false,
          });
        }
        if (method === "GET" && url.pathname.endsWith("/auth/me")) {
          return jsonResponse({
            org_id: joinedOrgId,
            expires_at: "2099-01-01T00:00:00Z",
            totp_required: false,
            user: {
              id: "usr_new_1",
              email: "newbie@example.invalid",
              display_name: "Newbie",
              provider: "google",
            },
            workspaces: [
              {
                id: joinedOrgId,
                name: "Invited Space",
                slug: "invited-space",
                status: "active",
                role: "member",
              },
            ],
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
      }),
    );

    const wrap = (entry: string) => (
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={[entry]}>
              <Routes>
                <Route path="/app/auth/callback" element={<AuthCallbackPage />} />
                <Route
                  path="/app/overview"
                  element={<div data-testid="invite-overview">Overview</div>}
                />
              </Routes>
            </MemoryRouter>
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>
    );

    await renderEl(
      wrap(
        `/app/auth/callback?oauth=ready&provider=google&next=${encodeURIComponent(`/app/invite/${SAMPLE_INVITE_TOKEN}`)}`,
      ),
    );
    await flushMicrotasks(12);

    // Must NOT auto-accept before explicit user confirmation.
    expect(
      calls.some((c) => c.method === "POST" && c.path.endsWith("/oauth/google/accept-invite")),
    ).toBe(false);
    const confirmCard = findByTestId(host.container, "oauth-invite-confirm");
    expect(confirmCard.text()).toContain("Invited Space");
    expect(confirmCard.text()).toContain("member");

    await clickNode(host.container, findByTestId(host.container, "oauth-invite-accept-button"));
    await flushMicrotasks(12);

    const acceptCall = calls.find(
      (c) => c.method === "POST" && c.path.endsWith("/oauth/google/accept-invite"),
    );
    expect(acceptCall).toBeDefined();
    expect(JSON.parse(acceptCall?.body ?? "{}")).toEqual({
      invite_token: SAMPLE_INVITE_TOKEN,
      source: "signup",
      terms_accepted: true,
      terms_version: LEGAL_TERMS_VERSION,
      privacy_version: LEGAL_PRIVACY_VERSION,
    });
    expect(findByTestId(host.container, "invite-overview")).toBeDefined();
    expect(readAuthHandoff()).toBeNull();

    // Error response surfaces clearly without trapping user in an empty workspace list.
    await act(async () => {
      host.root.unmount();
    });
    host = mountHost();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.pathname.endsWith("/oauth/google/workspaces")) {
          return jsonResponse({ link_required: false, workspaces: [], can_create: false });
        }
        if (method === "GET" && url.pathname.endsWith("/v1/invites/preview")) {
          return jsonResponse({
            org_name: "Invited Space",
            role: "member",
            expires_at: "2099-05-01T00:00:00Z",
            status: "pending",
          });
        }
        if (method === "POST" && url.pathname.endsWith("/oauth/google/accept-invite")) {
          return jsonResponse(
            {
              error: {
                code: "INVITE_INVALID",
                message: "Invitation does not match the signed-in account.",
              },
            },
            403,
          );
        }
        throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
      }),
    );

    await renderEl(
      wrap(`/app/auth/callback?oauth=ready&provider=google&invite=${SAMPLE_INVITE_TOKEN}`),
    );
    await flushMicrotasks(12);
    await clickNode(host.container, findByTestId(host.container, "oauth-invite-accept-button"));
    await flushMicrotasks(12);

    expect(findByTestId(host.container, "oauth-callback-error").text()).toContain(
      "Invitation does not match the signed-in account.",
    );
  });
});
