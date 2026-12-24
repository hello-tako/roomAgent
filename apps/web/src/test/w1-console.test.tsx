import { act } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  cancelOrgDeletion,
  disableTotp,
  executeOrgDeletion,
  exportImmutableAuditCsv,
  getPrivacyRetention,
  getTotpStatus,
  listImmutableAuditLogs,
  listPrivacyExports,
  requestOrgDeletion,
  requestPrivacyExport,
  rotateGatewayToken,
  setupTotp,
  updatePrivacyRetention,
  verifyTotp,
  type RotateTokenResponse,
} from "../api/kumiro";
import { clearSession, saveSession } from "../api/session";
import { SettingsPage } from "../console/BillingAndSettingsPages";
import {
  AuditPage,
  buildAuditCsv,
  matchesAuditCategory,
} from "../console/PullRequestsAndGovernancePages";
import { I18nProvider } from "../shared/i18n";
import { ToastProvider } from "../shared/ui";
import { mountHost, type Host } from "./react-host";

// React DOM checks for input event support once, before mountHost installs the test DOM.
vi.hoisted(() => {
  const document = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});

vi.mock("../console/ConsoleLayout", () => ({
  useConsole: () => ({
    orgId: "org_placeholder_01",
    activeWorkspace: {
      id: "org_placeholder_01",
      name: "Placeholder Workspace",
      slug: "placeholder-workspace",
      status: "active",
      role: "owner",
    },
  }),
}));

const ORG_ID = "org_placeholder_01";
let host: ReturnType<typeof mountHost>;

function setInput(container: Host, id: string, value: string) {
  const input = container
    .all()
    .find((node) => node.tagName === "input" && node.attributes.id === id);
  if (!input) throw new Error(`Missing input#${id}`);
  input.setAttribute("value", value);
  const event = new Event("input", { bubbles: true });
  Object.defineProperty(event, "target", { value: input });
  return act(async () => {
    container.dispatchEvent(event);
  });
}

async function confirmDialog(container: Host, requireText?: string) {
  const byTestId = (id: string) => {
    const node = container.all().find((n) => n.attributes["data-testid"] === id);
    if (!node) throw new Error(`Missing data-testid="${id}"`);
    return node;
  };
  expect(byTestId("confirm-dialog").attributes.role).toBe("alertdialog");
  if (requireText) {
    const input = byTestId("confirm-dialog-input");
    expect(byTestId("confirm-dialog-confirm").attributes).toHaveProperty("disabled");
    input.setAttribute("value", requireText);
    const ev = new Event("input", { bubbles: true });
    Object.defineProperty(ev, "target", { value: input });
    await act(async () => {
      container.dispatchEvent(ev);
    });
  }
  const btn = byTestId("confirm-dialog-confirm");
  const click = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(click, "target", { value: btn });
  await act(async () => {
    container.dispatchEvent(click);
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

function changeSelect(container: Host, ariaLabel: string, value: string) {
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

beforeEach(() => {
  host = mountHost();
  saveSession({
    orgId: ORG_ID,
    token: "placeholder-session",
    expiresAt: "2099-01-01T00:00:00Z",
    workspaces: [
      {
        id: ORG_ID,
        name: "Placeholder Workspace",
        slug: "placeholder-workspace",
        status: "active",
        role: "owner",
      },
    ],
    user: {
      id: "usr_placeholder_01",
      display_name: "Placeholder User",
      email: "placeholder-user@kumiro.example",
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

describe("W1 API wrappers", () => {
  it("calls immutable audit, privacy lifecycle, TOTP 2FA, and token rotation endpoints", async () => {
    const calls: Array<{ path: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const u = new URL(url);
        const path = u.pathname + u.search;
        const method = init.method ?? "GET";
        const body = init.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path, method, body });

        if (u.pathname.endsWith("/immutable-audit") && u.searchParams.get("format") === "csv") {
          return new Response("id,action\r\nlog_1,token.rotate\r\n", {
            headers: {
              "content-type": "text/csv",
              "content-disposition": 'attachment; filename="audit-test.csv"',
            },
          });
        }
        if (u.pathname.endsWith("/immutable-audit")) {
          return Response.json({
            chain_valid: true,
            events: [
              {
                id: "log_1",
                org_id: ORG_ID,
                seq: 1,
                prev_hash: "0".repeat(64),
                entry_hash: "a".repeat(64),
                actor_type: "human",
                actor_id: "usr_placeholder_01",
                category: "token.rotate",
                action: "token.rotate",
                target_type: "token",
                target_id: "tok_placeholder_1",
                metadata_json: '{"reason":"scheduled"}',
                created_at: "2026-12-15T12:00:00Z",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/privacy/retention")) {
          return Response.json({
            org_id: ORG_ID,
            message_retention_days: method === "PUT" ? 90 : 365,
            audit_retention_days: 365,
            deletion_requested_at: null,
            deletion_scheduled_for: null,
            deletion_cancelled_at: null,
            updated_at: "2026-12-15T12:00:00Z",
          });
        }
        if (u.pathname.endsWith("/privacy/exports") && method === "GET") {
          return Response.json({ exports: [] });
        }
        if (u.pathname.endsWith("/privacy/exports") && method === "POST") {
          return Response.json({
            export_id: "exp_1",
            org_id: ORG_ID,
            format: "json",
            status: "ready",
            manifest: { rooms: 1 },
            sha256: "b".repeat(64),
            created_at: "2026-12-15T12:00:00Z",
            expires_at: "2026-12-22T12:00:00Z",
          });
        }
        if (u.pathname.endsWith("/privacy/deletion-request")) {
          return Response.json({
            org_id: ORG_ID,
            status: "scheduled",
            deletion_requested_at: "2026-12-15T12:00:00Z",
            deletion_scheduled_for: "2026-12-22T12:00:00Z",
          });
        }
        if (u.pathname.endsWith("/privacy/deletion-cancel")) {
          return Response.json({
            org_id: ORG_ID,
            status: "cancelled",
            deletion_cancelled_at: "2026-12-15T12:05:00Z",
          });
        }
        if (u.pathname.endsWith("/privacy/deletion-execute")) {
          return Response.json({
            ok: true,
            org_id: ORG_ID,
            deletion_status: "deleted",
            deleted_at: "2026-12-23T00:00:00Z",
          });
        }
        if (u.pathname === "/me/2fa/totp/status") {
          return Response.json({ enabled: false, status: "none", verified_at: null });
        }
        if (u.pathname === "/me/2fa/totp/setup") {
          return Response.json({
            status: "pending",
            secret_base32: "placeholder-totp-secret",
            otpauth_uri:
              "otpauth://totp/Kumiro:placeholder-user@kumiro.example?secret=placeholder-totp-secret&issuer=Kumiro",
            recovery_codes: ["placeholder-rec-1"],
          });
        }
        if (u.pathname === "/me/2fa/totp/verify") {
          return Response.json({
            ok: true,
            enabled: true,
            status: "active",
            verified_at: "2026-12-15T12:00:00Z",
          });
        }
        if (u.pathname === "/me/2fa/totp/disable") {
          return Response.json({ ok: true, enabled: false, status: "disabled" });
        }
        if (u.pathname.endsWith("/tokens/tok_placeholder_1/rotate")) {
          return Response.json({
            id: "tok_placeholder_2",
            rotated_from_id: "tok_placeholder_1",
            name: "Rotated Bot",
            token: "placeholder-rotated-token",
            token_prefix: "placeholder_kmr_bot",
            scopes: ["room.read"],
            expires_at: "2027-03-15T00:00:00Z",
            created_at: "2026-12-15T12:00:00Z",
          });
        }
        throw new Error(`Unexpected request: ${path}`);
      }),
    );

    const logs = await listImmutableAuditLogs(ORG_ID, { category: "token.rotate", limit: 25 });
    expect(logs.chain_valid).toBe(true);
    expect(logs.items).toHaveLength(1);

    const csv = await exportImmutableAuditCsv(ORG_ID, { category: "token.rotate" });
    expect(csv.filename).toBe("audit-test.csv");
    expect(csv.csv).toContain("token.rotate");

    expect((await getPrivacyRetention(ORG_ID)).message_retention_days).toBe(365);
    expect(
      (
        await updatePrivacyRetention(ORG_ID, {
          message_retention_days: 90,
          audit_retention_days: 365,
        })
      ).message_retention_days,
    ).toBe(90);
    expect(await listPrivacyExports(ORG_ID)).toEqual([]);
    expect((await requestPrivacyExport(ORG_ID, "json")).id).toBe("exp_1");
    expect((await requestOrgDeletion(ORG_ID)).deletion_scheduled_for).toBe("2026-12-22T12:00:00Z");
    expect((await cancelOrgDeletion(ORG_ID)).deletion_cancelled_at).toBe("2026-12-15T12:05:00Z");
    const executed = await executeOrgDeletion(ORG_ID);
    expect(executed.deletion_status).toBe("deleted");
    expect(executed.deleted_at).toBe("2026-12-23T00:00:00Z");

    expect((await getTotpStatus()).enabled).toBe(false);
    expect((await setupTotp()).secret).toBe("placeholder-totp-secret");
    expect((await verifyTotp("123456")).enabled).toBe(true);
    expect((await disableTotp({ code: "123456" })).enabled).toBe(false);

    const rotated: RotateTokenResponse = await rotateGatewayToken(ORG_ID, "tok_placeholder_1", 30);
    expect(rotated.id).toBe("tok_placeholder_2");
    expect(rotated.employee_id).toBeUndefined();
    expect(rotated.token).toBe("placeholder-rotated-token");
    expect(calls.some((c) => c.path.includes("category=token.rotate"))).toBe(true);
  });

  it("throws ApiError 404 when exportImmutableAuditCsv hits FEATURE_DISABLED", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: { code: "FEATURE_DISABLED", message: "Disabled." } },
          { status: 404 },
        ),
      ),
    );
    await expect(exportImmutableAuditCsv(ORG_ID)).rejects.toBeInstanceOf(ApiError);
  });
});

describe("W1-3 AuditPage CSV export and category filter", () => {
  it("neutralizes spreadsheet formula prefixes in client-side CSV fallback", () => {
    const csv = buildAuditCsv([
      {
        id: "evt_1",
        timestamp: "2026-12-15T12:00:00Z",
        seq: null,
        category: "auth.login",
        actor_type: "human",
        actor_name: "=CMD()",
        action: "auth.login",
        target: "org_1",
        outcome: "allowed",
        metadata: 'quoted "value"',
      },
    ]);
    expect(csv).toContain('"\'=CMD()"');
    expect(csv).toContain('"quoted ""value"""');
    expect(matchesAuditCategory(undefined, "github.pr.merged", "task.approval")).toBe(true);
    expect(matchesAuditCategory("token.rotate", "rotate", "token.rotate")).toBe(true);
    expect(matchesAuditCategory(undefined, "room.read", "privacy.delete")).toBe(false);
  });

  it("falls back to client-side CSV export and shows status badge when /immutable-audit is 404", async () => {
    const createdBlobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return "blob:placeholder-url";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = new URL(url);
        if (u.pathname.endsWith("/audit")) {
          return Response.json({
            items: [
              {
                event_id: "evt_std_1",
                occurred_at: "2026-12-15T12:00:00Z",
                actor_type: "human",
                actor_id: "usr_placeholder_01",
                type: "billing.seat.updated",
                subject_type: "organization",
                subject_id: ORG_ID,
                authorization_decision: "ALLOW",
                policy_version: "1",
              },
              {
                event_id: "evt_std_2",
                occurred_at: "2026-12-15T12:01:00Z",
                actor_type: "employee",
                actor_id: "emp_placeholder_01",
                type: "room.message.send",
                subject_type: "room",
                subject_id: "room_1",
                authorization_decision: "ALLOW",
                policy_version: "1",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/immutable-audit")) {
          return Response.json(
            { error: { code: "FEATURE_DISABLED", message: "Disabled" } },
            { status: 404 },
          );
        }
        throw new Error(`Unexpected URL ${u.pathname}`);
      }),
    );

    await act(async () => {
      host.root.render(
        <I18nProvider>
          <ToastProvider>
            <AuditPage />
          </ToastProvider>
        </I18nProvider>,
      );
    });

    const view = host.container;
    expect(view.text()).toContain("Immutable log: Not enabled on this workspace");
    expect(view.text()).toContain("billing.seat.updated");
    expect(view.text()).toContain("room.message.send");

    await changeSelect(view, "Filter by audit category", "billing.event");
    expect(view.text()).toContain("billing.seat.updated");
    expect(view.text()).not.toContain("room.message.send");

    await view.click("Export CSV");
    expect(createdBlobs).toHaveLength(1);
    const csvText = await createdBlobs[0]!.text();
    expect(csvText).toContain("billing.seat.updated");
    expect(csvText).not.toContain("room.message.send");
  });

  it("renders hash-chain entries and calls ?format=csv when /immutable-audit is enabled", async () => {
    const createdBlobs: Blob[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/audit")) {
        return Response.json({ items: [] });
      }
      if (u.pathname.endsWith("/immutable-audit") && u.searchParams.get("format") === "csv") {
        return new Response("seq,category,action\r\n1,token.rotate,token.rotate\r\n", {
          headers: { "content-type": "text/csv" },
        });
      }
      if (u.pathname.endsWith("/immutable-audit")) {
        return Response.json({
          chain_valid: true,
          events: [
            {
              id: "imm_1",
              org_id: ORG_ID,
              seq: 1,
              prev_hash: "0".repeat(64),
              entry_hash: "f".repeat(64),
              actor_type: "human",
              actor_id: "usr_placeholder_01",
              category: "token.rotate",
              action: "token.rotate",
              target_type: "token",
              target_id: "tok_1",
              metadata_json: "{}",
              created_at: "2026-12-15T12:00:00Z",
            },
          ],
        });
      }
      throw new Error(`Unexpected URL ${u.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return "blob:placeholder-url";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    await act(async () => {
      host.root.render(
        <I18nProvider>
          <ToastProvider>
            <AuditPage />
          </ToastProvider>
        </I18nProvider>,
      );
    });

    const view = host.container;
    expect(view.text()).toContain("Immutable hash chain");
    expect(view.text()).toContain("#1 · token.rotate");
    expect(view.text()).toContain("sha:ffffffffff");

    await changeSelect(view, "Filter by audit category", "token.rotate");
    await view.click("Export CSV");
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/immutable-audit\?format=csv&category=token\.rotate$/),
      expect.any(Object),
    );
    expect(await createdBlobs[0]!.text()).toContain("1,token.rotate,token.rotate");
  });

  it("filters exported CSV client-side when a search query is active on enabled immutable audit", async () => {
    const createdBlobs: Blob[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/audit")) {
        return Response.json({ items: [] });
      }
      if (u.pathname.endsWith("/immutable-audit")) {
        return Response.json({
          chain_valid: true,
          events: [
            {
              id: "imm_match",
              org_id: ORG_ID,
              seq: 1,
              prev_hash: "0".repeat(64),
              entry_hash: "a".repeat(64),
              actor_type: "human",
              actor_id: "usr_placeholder_alpha",
              category: "token.rotate",
              action: "token.rotate",
              target_type: "token",
              target_id: "placeholder_tok_keep",
              metadata_json: "{}",
              created_at: "2026-12-15T12:00:00Z",
            },
            {
              id: "imm_skip",
              org_id: ORG_ID,
              seq: 2,
              prev_hash: "a".repeat(64),
              entry_hash: "b".repeat(64),
              actor_type: "human",
              actor_id: "usr_placeholder_beta",
              category: "token.rotate",
              action: "token.rotate",
              target_type: "token",
              target_id: "placeholder_tok_omit",
              metadata_json: "{}",
              created_at: "2026-12-15T12:01:00Z",
            },
          ],
        });
      }
      throw new Error(`Unexpected URL ${u.pathname}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return "blob:placeholder-url";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    await act(async () => {
      host.root.render(
        <I18nProvider>
          <ToastProvider>
            <AuditPage />
          </ToastProvider>
        </I18nProvider>,
      );
    });

    const view = host.container;
    await setInputByAriaLabel(view, "Filter audit events", "placeholder_tok_keep");
    expect(view.text()).toContain("placeholder_tok_keep");
    expect(view.text()).not.toContain("placeholder_tok_omit");

    await view.click("Export CSV");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("format=csv"))).toBe(false);
    expect(createdBlobs).toHaveLength(1);
    const csvText = await createdBlobs[0]!.text();
    expect(csvText).toContain("placeholder_tok_keep");
    expect(csvText).not.toContain("placeholder_tok_omit");
  });
});

describe("W1-4 Privacy & W1-5 2FA TOTP in SettingsPage", () => {
  it("degrades gracefully on 404 without breaking core Settings sections", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = new URL(url);
        if (u.pathname.endsWith("/me")) {
          return Response.json({
            user_id: "usr_placeholder_01",
            display_name: "Placeholder User",
            session_id: "placeholder-sess",
            expires_at: "2099-01-01T00:00:00Z",
            organization: { id: ORG_ID, name: "Placeholder Workspace", status: "active" },
            owner: true,
            permissions: ["organization.policy.manage"],
          });
        }
        if (u.pathname.endsWith("/github/repos")) {
          return Response.json({ repositories: [] });
        }
        if (u.pathname === `/v1/orgs/${ORG_ID}/members`) {
          return Response.json({
            members: [],
            seats: { used: 1, active: 1, pending: 0, limit: 1 },
          });
        }
        if (u.pathname === `/v1/orgs/${ORG_ID}/invites`) {
          return Response.json({ invites: [] });
        }
        return Response.json(
          { error: { code: "FEATURE_DISABLED", message: "Disabled" } },
          { status: 404 },
        );
      }),
    );

    await act(async () => {
      host.root.render(
        <MemoryRouter>
          <I18nProvider>
            <ToastProvider>
              <SettingsPage />
            </ToastProvider>
          </I18nProvider>
        </MemoryRouter>,
      );
    });

    const view = host.container;
    expect(view.text()).toContain("Workspace profile");
    expect(view.text()).toContain("Members");
    expect(view.text()).toContain("Connect GitHub");
    expect(view.text()).toContain("Not enabled on this workspace");
    expect(view.text()).not.toContain("Save retention policy");
    expect(view.text()).not.toContain("Set up 2FA (TOTP)");
    expect(view.all().filter((n) => n.attributes.role === "alert")).toEqual([]);
  });

  it("supports retention updates, exports, 7-day deletion/cancel, and full TOTP 2FA lifecycle", async () => {
    let policy = {
      org_id: ORG_ID,
      message_retention_days: 365,
      audit_retention_days: 365,
      deletion_requested_at: null as string | null,
      deletion_scheduled_for: null as string | null,
      deletion_cancelled_at: null as string | null,
      updated_at: "2026-12-15T12:00:00Z",
    };
    let totpEnabled = false;
    const blobs: Blob[] = [];

    vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob | MediaSource) => {
      blobs.push(blob as Blob);
      return "blob:placeholder-export";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const u = new URL(url);
        const method = init.method ?? "GET";
        if (u.pathname.endsWith("/me")) {
          return Response.json({
            user_id: "usr_placeholder_01",
            display_name: "Placeholder User",
            session_id: "placeholder-sess",
            expires_at: "2099-01-01T00:00:00Z",
            organization: { id: ORG_ID, name: "Placeholder Workspace", status: "active" },
            owner: true,
            permissions: ["organization.policy.manage"],
          });
        }
        if (u.pathname.endsWith("/github/repos")) {
          return Response.json({ repositories: [] });
        }
        if (u.pathname === `/v1/orgs/${ORG_ID}/members`) {
          return Response.json({
            members: [],
            seats: { used: 1, active: 1, pending: 0, limit: 1 },
          });
        }
        if (u.pathname === `/v1/orgs/${ORG_ID}/invites`) {
          return Response.json({ invites: [] });
        }
        if (u.pathname.endsWith("/privacy/retention")) {
          if (method === "PUT") {
            const body = JSON.parse(String(init.body)) as {
              message_retention_days: number;
              audit_retention_days: number;
            };
            policy = { ...policy, ...body };
          }
          return Response.json(policy);
        }
        if (u.pathname.endsWith("/privacy/exports") && method === "GET") {
          return Response.json({ exports: [] });
        }
        if (u.pathname.endsWith("/privacy/exports") && method === "POST") {
          return Response.json({
            export_id: "exp_placeholder_1",
            org_id: ORG_ID,
            format: "json",
            status: "ready",
            manifest: { rooms: 2 },
            sha256: "c".repeat(64),
            created_at: "2026-12-15T12:00:00Z",
            expires_at: "2026-12-22T12:00:00Z",
            data: { rooms: [{ id: "room_1" }] },
          });
        }
        if (u.pathname.endsWith("/privacy/deletion-request")) {
          policy = {
            ...policy,
            deletion_requested_at: "2026-12-15T12:00:00Z",
            deletion_scheduled_for: "2026-12-22T12:00:00Z",
            deletion_cancelled_at: null,
          };
          return Response.json({
            org_id: ORG_ID,
            status: "scheduled",
            deletion_requested_at: policy.deletion_requested_at,
            deletion_scheduled_for: policy.deletion_scheduled_for,
          });
        }
        if (u.pathname.endsWith("/privacy/deletion-cancel")) {
          policy = {
            ...policy,
            deletion_scheduled_for: null,
            deletion_cancelled_at: "2026-12-15T12:10:00Z",
          };
          return Response.json({
            org_id: ORG_ID,
            status: "cancelled",
            deletion_cancelled_at: policy.deletion_cancelled_at,
          });
        }
        if (u.pathname === "/me/2fa/totp/status") {
          return Response.json({
            enabled: totpEnabled,
            status: totpEnabled ? "active" : "none",
            verified_at: totpEnabled ? "2026-12-15T12:00:00Z" : null,
          });
        }
        if (u.pathname === "/me/2fa/totp/setup") {
          return Response.json({
            status: "pending",
            secret_base32: "placeholder-totp-secret",
            otpauth_uri:
              "otpauth://totp/Kumiro:placeholder-user@kumiro.example?secret=placeholder-totp-secret&issuer=Kumiro",
            recovery_codes: ["placeholder-rec-1", "placeholder-rec-2"],
          });
        }
        if (u.pathname === "/me/2fa/totp/verify") {
          totpEnabled = true;
          return Response.json({
            ok: true,
            enabled: true,
            status: "active",
            verified_at: "2026-12-15T12:00:00Z",
          });
        }
        if (u.pathname === "/me/2fa/totp/disable") {
          totpEnabled = false;
          return Response.json({ ok: true, enabled: false, status: "disabled" });
        }
        throw new Error(`Unexpected request ${u.pathname}`);
      }),
    );

    await act(async () => {
      host.root.render(
        <MemoryRouter>
          <I18nProvider>
            <ToastProvider>
              <SettingsPage />
            </ToastProvider>
          </I18nProvider>
        </MemoryRouter>,
      );
    });

    const view = host.container;
    expect(view.text()).toContain("Lifecycle active");
    expect(view.text()).toContain("2FA Disabled");

    // 1. Update retention
    await setInput(view, "w1-msg-retention", "90");
    await setInput(view, "w1-audit-retention", "180");
    await submitFormContaining(view, "Save retention policy");
    expect(policy.message_retention_days).toBe(90);
    expect(policy.audit_retention_days).toBe(180);

    // 2. Request export
    await view.click("Export workspace data");
    expect(view.text()).toContain("exp_placeholder_1 · json");
    expect(view.text()).toContain("Download JSON");
    expect(await blobs[0]!.text()).toContain("room_1");

    // 3. Schedule 7-day deletion via ConfirmDialog, then cancel it — retention values MUST NOT reset to 365
    await view.click("Request workspace deletion");
    await confirmDialog(view, "DELETE");
    expect(view.text()).toContain("Deletion scheduled");
    expect(view.text()).toContain("2026-12-22T12:00:00Z");
    expect(view.all().find((n) => n.attributes.id === "w1-msg-retention")?.attributes.value).toBe(
      "90",
    );
    expect(view.all().find((n) => n.attributes.id === "w1-audit-retention")?.attributes.value).toBe(
      "180",
    );
    await view.click("Cancel deletion request");
    expect(view.text()).toContain("Schedule workspace deletion");
    expect(view.all().find((n) => n.attributes.id === "w1-msg-retention")?.attributes.value).toBe(
      "90",
    );
    expect(view.all().find((n) => n.attributes.id === "w1-audit-retention")?.attributes.value).toBe(
      "180",
    );

    // 4. 2FA TOTP setup -> verify -> recovery codes -> disable
    await view.click("Set up 2FA (TOTP)");
    expect(view.text()).toContain("placeholder-totp-secret");
    expect(view.all().some((n) => n.attributes["aria-label"] === "Authenticator QR code")).toBe(
      true,
    );
    await setInput(view, "w1-totp-code", "654321");
    await submitFormContaining(view, "Verify & enable 2FA");
    expect(view.text()).toContain("2FA Enabled");
    expect(view.text()).toContain("placeholder-rec-1");

    await setInput(view, "w1-totp-disable-code", "654321");
    await submitFormContaining(view, "Disable 2FA");
    await confirmDialog(view);
    expect(view.text()).toContain("2FA Disabled");
  });

  it("keeps Privacy and 2FA sections visible with inline error notices on 403/500 instead of masking as disabled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = new URL(url);
        if (u.pathname.endsWith("/me")) {
          return Response.json({
            user_id: "usr_placeholder_01",
            display_name: "Placeholder User",
            session_id: "placeholder-sess",
            expires_at: "2099-01-01T00:00:00Z",
            organization: { id: ORG_ID, name: "Placeholder Workspace", status: "active" },
            owner: false,
            permissions: [],
          });
        }
        if (u.pathname.endsWith("/github/repos")) {
          return Response.json({ repositories: [] });
        }
        if (u.pathname === `/v1/orgs/${ORG_ID}/members`) {
          return Response.json({
            members: [],
            seats: { used: 1, active: 1, pending: 0, limit: 1 },
          });
        }
        if (u.pathname === `/v1/orgs/${ORG_ID}/invites`) {
          return Response.json({ invites: [] });
        }
        if (u.pathname.endsWith("/privacy/retention")) {
          return Response.json(
            { error: { code: "FORBIDDEN", message: "Owner access required." } },
            { status: 403 },
          );
        }
        if (u.pathname.endsWith("/privacy/exports")) {
          return Response.json(
            { error: { code: "FORBIDDEN", message: "Owner access required." } },
            { status: 403 },
          );
        }
        if (u.pathname === "/me/2fa/totp/status") {
          return Response.json(
            { error: { code: "INTERNAL_ERROR", message: "2FA store unavailable." } },
            { status: 500 },
          );
        }
        throw new Error(`Unexpected request ${u.pathname}`);
      }),
    );

    await act(async () => {
      host.root.render(
        <MemoryRouter>
          <I18nProvider>
            <ToastProvider>
              <SettingsPage />
            </ToastProvider>
          </I18nProvider>
        </MemoryRouter>,
      );
    });

    const view = host.container;
    expect(view.text()).not.toContain("Not enabled on this workspace");
    expect(view.text()).toContain("Owner access required. (FORBIDDEN)");
    expect(view.text()).toContain("2FA store unavailable. (INTERNAL_ERROR)");
    expect(view.text()).toContain("Save retention policy");
    expect(view.text()).toContain("Set up 2FA (TOTP)");
  });

  it("executes permanent deletion after grace period, distinguishes manifest/expired exports, clears recovery codes on cancel, and guards clipboard failures", async () => {
    let failExecute = true;
    let retentionStatus = "pending_deletion";
    const failVerify = true;
    let rejectClipboard = true;
    const blobs: Blob[] = [];

    vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob | MediaSource) => {
      blobs.push(blob as Blob);
      return "blob:placeholder-export";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const writeText = vi.fn(async () => {
      if (rejectClipboard) {
        throw new Error("Clipboard permission denied");
      }
    });
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const u = new URL(url);
        const method = init.method ?? "GET";
        if (u.pathname.endsWith("/me")) {
          return Response.json({
            user_id: "usr_placeholder_01",
            display_name: "Placeholder User",
            session_id: "placeholder-sess",
            expires_at: "2099-01-01T00:00:00Z",
            organization: { id: ORG_ID, name: "Placeholder Workspace", status: "active" },
            owner: true,
            permissions: ["organization.policy.manage"],
          });
        }
        if (u.pathname.endsWith("/github/repos")) {
          return Response.json({ repositories: [] });
        }
        if (u.pathname === `/v1/orgs/${ORG_ID}/members`) {
          return Response.json({
            members: [],
            seats: { used: 1, active: 1, pending: 0, limit: 1 },
          });
        }
        if (u.pathname === `/v1/orgs/${ORG_ID}/invites`) {
          return Response.json({ invites: [] });
        }
        if (u.pathname.endsWith("/privacy/retention")) {
          return Response.json({
            org_id: ORG_ID,
            message_retention_days: 120,
            audit_retention_days: 365,
            deletion_status: retentionStatus,
            deletion_requested_at: "2020-01-01T00:00:00Z",
            deletion_scheduled_for: "2020-01-08T00:00:00Z",
            deletion_cancelled_at: null,
            updated_at: "2020-01-01T00:00:00Z",
          });
        }
        if (u.pathname.endsWith("/privacy/exports") && method === "GET") {
          return Response.json({
            exports: [
              {
                export_id: "exp_hist_ready",
                org_id: ORG_ID,
                format: "json",
                status: "ready",
                manifest: { rooms: 3, manifest_only: true },
                sha256: "d".repeat(64),
                created_at: "2026-12-10T12:00:00Z",
                expires_at: "2026-12-17T12:00:00Z",
              },
              {
                export_id: "exp_hist_expired",
                org_id: ORG_ID,
                format: "bundle",
                status: "expired",
                manifest: { rooms: 1 },
                sha256: "e".repeat(64),
                created_at: "2026-11-01T12:00:00Z",
                expires_at: "2026-11-08T12:00:00Z",
              },
            ],
          });
        }
        if (u.pathname.endsWith("/privacy/deletion-execute") && method === "POST") {
          if (failExecute) {
            return Response.json(
              { error: { code: "PURGE_BUSY", message: "Storage purge busy." } },
              { status: 503 },
            );
          }
          return Response.json({
            ok: true,
            org_id: ORG_ID,
            deletion_status: "deleted",
            deleted_at: "2026-12-15T14:00:00Z",
          });
        }
        if (u.pathname === "/me/2fa/totp/status") {
          return Response.json({ enabled: false, status: "none", verified_at: null });
        }
        if (u.pathname === "/me/2fa/totp/setup") {
          return Response.json({
            status: "pending",
            secret_base32: "placeholder-totp-secret-2",
            otpauth_uri:
              "otpauth://totp/Kumiro:placeholder-user@kumiro.example?secret=placeholder-totp-secret-2&issuer=Kumiro",
            recovery_codes: ["placeholder-rec-temp-1"],
          });
        }
        if (u.pathname === "/me/2fa/totp/verify") {
          if (failVerify) {
            return Response.json(
              { error: { code: "INVALID_CODE", message: "Invalid 6-digit code." } },
              { status: 400 },
            );
          }
          return Response.json({ ok: true, enabled: true, status: "active" });
        }
        throw new Error(`Unexpected request ${u.pathname}`);
      }),
    );

    await act(async () => {
      host.root.render(
        <MemoryRouter>
          <I18nProvider>
            <ToastProvider>
              <SettingsPage />
            </ToastProvider>
          </I18nProvider>
        </MemoryRouter>,
      );
    });

    const view = host.container;

    // Historical export row with only manifest shows "Download Manifest"; expired row is disabled
    expect(view.text()).not.toContain("Download JSON");
    expect(view.button("Expired").attributes).toHaveProperty("disabled");
    await view.click("Download Manifest");
    expect(blobs).toHaveLength(1);
    expect(await blobs[0]!.text()).toContain("manifest_only");

    // Permanent deletion button is available because scheduled_for is in the past
    await view.click("Execute permanent deletion");
    await confirmDialog(view, "DELETE");
    expect(view.text()).toContain("Storage purge busy. (PURGE_BUSY)");
    failExecute = false;
    await view.click("Execute permanent deletion");
    await confirmDialog(view, "DELETE");
    expect(view.text()).toContain("Workspace permanently deleted");

    retentionStatus = "deletion_cleanup_pending";
    await act(async () => {
      host.root.render(
        <MemoryRouter>
          <I18nProvider>
            <ToastProvider>
              <SettingsPage key="cleanup-pending" />
            </ToastProvider>
          </I18nProvider>
        </MemoryRouter>,
      );
    });
    expect(view.text()).toContain("Cleanup in progress");
    expect(view.text()).toContain("Cancellation is no longer available.");
    expect(view.text()).not.toContain("Cancel deletion request");
    expect(view.text()).not.toContain("Execute permanent deletion");

    // TOTP clipboard rejection does not falsely report "Copied", and "Cancel setup" clears recoveryCodes + error
    await view.click("Set up 2FA (TOTP)");
    expect(view.text()).toContain("placeholder-rec-temp-1");

    vi.useFakeTimers();
    try {
      await view.click("Copy secret");
      await act(async () => {});
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(view.text()).toContain("Copy secret");
      expect(view.text()).not.toContain("Copied");

      rejectClipboard = false;
      await view.click("Copy secret");
      await act(async () => {});
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(view.text()).toContain("Copied");
    } finally {
      vi.useRealTimers();
    }

    await setInput(view, "w1-totp-code", "000000");
    await submitFormContaining(view, "Verify & enable 2FA");
    const alertsBeforeCancel = view.all().filter((n) => n.attributes.role === "alert");
    expect(alertsBeforeCancel.some((n) => n.text().includes("Invalid 6-digit code."))).toBe(true);

    await view.click("Cancel setup");
    expect(view.text()).not.toContain("placeholder-rec-temp-1");
    const alertsAfterCancel = view.all().filter((n) => n.attributes.role === "alert");
    expect(alertsAfterCancel).toEqual([]);
  });
});
