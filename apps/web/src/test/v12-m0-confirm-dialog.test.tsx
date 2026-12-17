import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../../../../packages/ui/src/index";
import { clearSession, saveSession } from "../api/session";
import {
  BillingPage,
  billingStatusTone as legacyBillingStatusTone,
} from "../console/BillingAndSettingsPages";
import { AgentsPage } from "../console/TasksAndAgentsPages";
import { billingStatusTone as w7BillingStatusTone } from "../console/W7CommercialPage";
import { I18nProvider } from "../shared/i18n";
import { ToastProvider } from "../shared/ui";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const document = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});

const ORG_ID = "org_placeholder_m0_t011";
const ROOT_DIR = resolve(__dirname, "../../../..");

vi.mock("../console/ConsoleLayout", () => ({
  useConsole: () => ({
    orgId: ORG_ID,
    rooms: [],
    activeWorkspace: {
      id: ORG_ID,
      name: "Placeholder Workspace",
      slug: "placeholder-workspace",
      status: "active",
      role: "owner",
    },
    openNewRoomModal: vi.fn(),
  }),
}));

let host: ReturnType<typeof mountHost>;

function findByTestId(root: Host, testId: string): Host {
  const node = root.all().find((n) => n.attributes["data-testid"] === testId);
  if (!node) throw new Error(`Missing data-testid="${testId}"`);
  return node;
}

function maybeByTestId(root: Host, testId: string): Host | undefined {
  return root.all().find((n) => n.attributes["data-testid"] === testId);
}

async function clickNode(root: Host, target: Host) {
  const event = new Event("click", { bubbles: true });
  Object.defineProperty(event, "target", { value: target });
  await act(async () => {
    root.dispatchEvent(event);
  });
}

async function typeInto(root: Host, input: Host, value: string) {
  input.setAttribute("value", value);
  const event = new Event("input", { bubbles: true });
  Object.defineProperty(event, "target", { value: input });
  await act(async () => {
    root.dispatchEvent(event);
  });
}

async function pressEscape() {
  const event = Object.assign(new Event("keydown"), {
    key: "Escape",
    preventDefault: vi.fn(),
  });
  await act(async () => {
    window.dispatchEvent(event);
  });
}

async function renderEl(element: ReactElement) {
  await act(async () => {
    host.root.render(element);
  });
}

function setupEnvironment() {
  host = mountHost();
  const proto = Host.prototype as unknown as { focus?: () => void };
  if (!proto.focus) {
    proto.focus = () => undefined;
  }
  const media = Object.assign(new EventTarget(), { matches: true });
  Object.assign(window, {
    clearTimeout,
    setInterval,
    clearInterval,
    location: { protocol: "https:", hostname: "console.kumiro.example", assign: vi.fn() },
    matchMedia: () => media,
  });
  vi.stubGlobal("navigator", {
    languages: ["en-US"],
    language: "en-US",
  });
  saveSession({
    orgId: ORG_ID,
    token: "placeholder-session-token",
    expiresAt: "2099-01-01T00:00:00Z",
    workspaces: [],
    user: {
      id: "usr_placeholder_m0",
      display_name: "Placeholder Operator",
      email: "placeholder-operator@example.invalid",
      provider: "github",
    },
  });
}

beforeEach(() => {
  setupEnvironment();
});

afterEach(async () => {
  await act(async () => {
    host.root.unmount();
  });
  clearSession();
  vi.unstubAllGlobals();
});

describe("ConfirmDialog (@ai-company/ui)", () => {
  it("renders nothing when closed and renders accessible alertdialog attributes when open", async () => {
    await renderEl(
      <ConfirmDialog
        open={false}
        title="Delete workspace?"
        description="This action cannot be undone."
        confirmLabel="Delete"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(maybeByTestId(host.container, "confirm-dialog")).toBeUndefined();

    await renderEl(
      <ConfirmDialog
        open={true}
        tone="danger"
        title="Delete workspace?"
        description="This action cannot be undone."
        confirmLabel="Delete permanently"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    const dialog = findByTestId(host.container, "confirm-dialog");
    expect(dialog.attributes.role).toBe("alertdialog");
    expect(dialog.attributes["aria-modal"]).toBe("true");
    expect(dialog.attributes["data-tone"]).toBe("danger");

    const titleId = dialog.attributes["aria-labelledby"];
    const descId = dialog.attributes["aria-describedby"];
    expect(titleId).toBeTruthy();
    expect(descId).toBeTruthy();
    expect(
      dialog
        .all()
        .find((n) => n.attributes.id === titleId)
        ?.text(),
    ).toBe("Delete workspace?");
    expect(
      dialog
        .all()
        .find((n) => n.attributes.id === descId)
        ?.text(),
    ).toBe("This action cannot be undone.");

    const cancelBtn = findByTestId(host.container, "confirm-dialog-cancel");
    const confirmBtn = findByTestId(host.container, "confirm-dialog-confirm");
    expect(cancelBtn.text()).toBe("Cancel");
    expect(cancelBtn.attributes.class).toContain("min-h-[44px]");
    expect(confirmBtn.attributes.class).toContain("min-h-[44px]");
    expect(cancelBtn.style.minHeight).toBe("44px");
    expect(confirmBtn.style.minHeight).toBe("44px");
  });

  it("fires onCancel on cancel button, backdrop click, and Escape; fires onConfirm on confirm", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    await renderEl(
      <ConfirmDialog
        open={true}
        tone="warning"
        title="Pause room?"
        description="Agents will stop responding until resumed."
        confirmLabel="Pause room"
        cancelLabel="Keep running"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-cancel"));
    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-backdrop"));
    await pressEscape();
    expect(onCancel).toHaveBeenCalledTimes(3);
    expect(onConfirm).not.toHaveBeenCalled();

    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-confirm"));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("keeps confirm disabled until requireText matches exactly and resets text when reopened", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const renderDialog = (open: boolean) =>
      renderEl(
        <ConfirmDialog
          open={open}
          tone="danger"
          title="Request refund?"
          description="Reverses the last charge."
          confirmLabel="Confirm refund"
          requireText="REFUND"
          onConfirm={onConfirm}
          onCancel={onCancel}
        />,
      );

    await renderDialog(true);
    const input = findByTestId(host.container, "confirm-dialog-input");
    expect(findByTestId(host.container, "confirm-dialog-confirm").attributes).toHaveProperty(
      "disabled",
    );

    await typeInto(host.container, input, "refund");
    expect(findByTestId(host.container, "confirm-dialog-confirm").attributes).toHaveProperty(
      "disabled",
    );

    await typeInto(host.container, input, " REFUND ");
    expect(findByTestId(host.container, "confirm-dialog-confirm").attributes).not.toHaveProperty(
      "disabled",
    );

    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-confirm"));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Close and reopen: typed input must reset and confirm must be disabled again.
    await renderDialog(false);
    await renderDialog(true);
    const reopenedInput = findByTestId(host.container, "confirm-dialog-input");
    expect(reopenedInput.value).toBe("");
    expect(findByTestId(host.container, "confirm-dialog-confirm").attributes).toHaveProperty(
      "disabled",
    );
  });

  it("disables actions and ignores Escape and backdrop clicks while busy", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    await renderEl(
      <ConfirmDialog
        open={true}
        busy={true}
        tone="danger"
        title="Deleting..."
        description="Please wait."
        confirmLabel="Delete"
        requireText="DELETE"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    expect(findByTestId(host.container, "confirm-dialog").attributes["aria-busy"]).toBe("true");
    expect(findByTestId(host.container, "confirm-dialog-cancel").attributes).toHaveProperty(
      "disabled",
    );
    expect(findByTestId(host.container, "confirm-dialog-confirm").attributes).toHaveProperty(
      "disabled",
    );
    expect(findByTestId(host.container, "confirm-dialog-input").attributes).toHaveProperty(
      "disabled",
    );

    await pressEscape();
    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-backdrop"));
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("restores focus to the previously focused element on close", async () => {
    const restoreFocus = vi.fn();
    Object.assign(document, { activeElement: { focus: restoreFocus } });
    await renderEl(
      <ConfirmDialog
        open={true}
        title="Confirm action"
        description="Continue?"
        confirmLabel="Proceed"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(restoreFocus).not.toHaveBeenCalled();

    await renderEl(
      <ConfirmDialog
        open={false}
        title="Confirm action"
        description="Continue?"
        confirmLabel="Proceed"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    expect(restoreFocus).toHaveBeenCalledTimes(1);
  });

  it("deduplicates synchronous double-clicks, resets busy on rejected onConfirm without unhandled rejection, and traps Tab when busy", async () => {
    let resolveConfirm!: () => void;
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    await renderEl(
      <ConfirmDialog
        open={true}
        title="Delete item?"
        description="Permanent."
        confirmLabel="Delete"
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />,
    );
    const confirmBtn = findByTestId(host.container, "confirm-dialog-confirm");
    await act(async () => {
      const first = new Event("click", { bubbles: true });
      Object.defineProperty(first, "target", { value: confirmBtn });
      const second = new Event("click", { bubbles: true });
      Object.defineProperty(second, "target", { value: confirmBtn });
      host.container.dispatchEvent(first);
      host.container.dispatchEvent(second);
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(findByTestId(host.container, "confirm-dialog").attributes["aria-busy"]).toBe("true");
    await act(async () => {
      resolveConfirm();
      await Promise.resolve();
    });
    expect(findByTestId(host.container, "confirm-dialog").attributes["aria-busy"]).toBeUndefined();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectConfirm!: (err: Error) => void;
      const rejectingConfirm = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectConfirm = reject;
          }),
      );
      await renderEl(
        <ConfirmDialog
          open={true}
          title="Delete item?"
          description="Permanent."
          confirmLabel="Delete"
          onConfirm={rejectingConfirm}
          onCancel={vi.fn()}
        />,
      );
      await clickNode(host.container, findByTestId(host.container, "confirm-dialog-confirm"));
      expect(findByTestId(host.container, "confirm-dialog").attributes["aria-busy"]).toBe("true");
      await act(async () => {
        rejectConfirm(new Error("boom"));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        findByTestId(host.container, "confirm-dialog").attributes["aria-busy"],
      ).toBeUndefined();
      expect(findByTestId(host.container, "confirm-dialog-confirm").attributes).not.toHaveProperty(
        "disabled",
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    await renderEl(
      <ConfirmDialog
        open={true}
        busy={true}
        title="Working"
        description={<div>Block description</div>}
        confirmLabel="Wait"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const dialog = findByTestId(host.container, "confirm-dialog");
    expect(dialog.attributes.tabindex).toBe("-1");
    const descId = dialog.attributes["aria-describedby"];
    expect(dialog.all().find((n) => n.attributes.id === descId)?.tagName).toBe("div");
    const dialogFocus = vi.fn();
    Object.assign(dialog, {
      focus: dialogFocus,
      querySelectorAll: () => [],
      contains: (node: unknown) => node === dialog,
    });
    const tabEvent = Object.assign(new Event("keydown"), {
      key: "Tab",
      shiftKey: false,
      preventDefault: vi.fn(),
    });
    await act(async () => {
      window.dispatchEvent(tabEvent);
    });
    expect(tabEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(dialogFocus).toHaveBeenCalledTimes(1);
  });
});

describe("Billing status badge tones & destructive confirmation wiring", () => {
  const dangerStatuses = [
    "past_due",
    "unpaid",
    "canceled",
    "cancelled",
    "expired",
    "failed",
    "locked",
    "suspended",
  ];
  const warningStatuses = ["grace", "grace_period", "canceling", "pending_cancel"];

  it("maps past_due/canceled/etc. to danger and grace/canceling to warning (never success)", () => {
    for (const helper of [legacyBillingStatusTone, w7BillingStatusTone]) {
      for (const status of dangerStatuses) {
        expect(helper(status)).toBe("danger");
        expect(helper(status)).not.toBe("success");
      }
      for (const status of warningStatuses) {
        expect(helper(status)).toBe("warning");
        expect(helper(status)).not.toBe("success");
      }
      expect(helper("active")).toBe("success");
      expect(helper("trialing")).toBe("accent");
    }
  });

  it.each([
    ["past_due", "--k-danger"],
    ["canceled", "--k-danger"],
    ["grace", "--k-warning"],
  ])("renders BillingPage %s badge using %s and never --k-success", async (status, token) => {
    const seatCalls: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === `/orgs/${ORG_ID}/billing`) {
          return Response.json({
            billing_enabled: true,
            can_manage: true,
            plan: { code: "team_month", tier: "team", status, seats: 3 },
            usage: {},
          });
        }
        if (path === "/billing/plans") {
          return Response.json({ plans: [] });
        }
        if (path === `/orgs/${ORG_ID}/billing/seats` && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as { seats: number };
          seatCalls.push(parsed.seats);
          return Response.json({ ok: true });
        }
        throw new Error(`Unexpected request: ${path}`);
      }),
    );

    await renderEl(
      <MemoryRouter>
        <I18nProvider>
          <ToastProvider>
            <BillingPage />
          </ToastProvider>
        </I18nProvider>
      </MemoryRouter>,
    );

    const badge = host.container
      .all()
      .find((n) => n.tagName === "span" && n.text() === status.toUpperCase());
    expect(badge).toBeDefined();
    expect(badge?.attributes.class).toContain(token);
    expect(badge?.attributes.class).not.toContain("--k-success");

    // Clicking "+" opens ConfirmDialog instead of mutating seats immediately.
    await host.container.click("+");
    expect(seatCalls).toEqual([]);
    expect(findByTestId(host.container, "confirm-dialog").attributes.role).toBe("alertdialog");
    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-confirm"));
    expect(seatCalls).toEqual([4]);
  });

  it("gates agent suspension behind ConfirmDialog on AgentsPage", async () => {
    let suspendCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path === `/orgs/${ORG_ID}/employees`) {
          return Response.json({
            items: [
              {
                id: "emp_placeholder_1",
                display_name: "Claude Builder",
                status: "active",
                created_at: "2026-12-17T00:00:00Z",
                online: true,
              },
            ],
            next_cursor: null,
          });
        }
        if (path === `/orgs/${ORG_ID}/employees/emp_placeholder_1/sessions`) {
          return Response.json({ sessions: [] });
        }
        if (
          path === `/orgs/${ORG_ID}/employees/emp_placeholder_1/suspension` &&
          init?.method === "POST"
        ) {
          suspendCalls += 1;
          return Response.json({ ok: true });
        }
        throw new Error(`Unexpected request: ${path}`);
      }),
    );

    await renderEl(
      <MemoryRouter>
        <I18nProvider>
          <ToastProvider>
            <AgentsPage />
          </ToastProvider>
        </I18nProvider>
      </MemoryRouter>,
    );

    await host.container.click("Suspend");
    expect(suspendCalls).toBe(0);
    expect(findByTestId(host.container, "confirm-dialog").attributes.role).toBe("alertdialog");

    await pressEscape();
    expect(maybeByTestId(host.container, "confirm-dialog")).toBeUndefined();
    expect(suspendCalls).toBe(0);

    await host.container.click("Suspend");
    await clickNode(host.container, findByTestId(host.container, "confirm-dialog-confirm"));
    expect(suspendCalls).toBe(1);
  });

  it("removes T008 arbitrary font-var and cursor-black leftovers in owned files", () => {
    const billingSrc = readFileSync(
      resolve(ROOT_DIR, "apps/web/src/console/BillingAndSettingsPages.tsx"),
      "utf8",
    );
    const w7Src = readFileSync(
      resolve(ROOT_DIR, "apps/web/src/console/W7CommercialPage.tsx"),
      "utf8",
    );
    const connectSrc = readFileSync(resolve(ROOT_DIR, "apps/web/src/v7/Connect.tsx"), "utf8");

    expect(billingSrc).not.toMatch(/font-\[var\(/);
    expect(w7Src).not.toMatch(/font-\[var\(/);
    expect(billingSrc).toContain("font-(family-name:--k-font-display)");
    expect(w7Src).toContain("font-(family-name:--k-font-display)");
    expect(connectSrc).not.toContain("cursor-black");
    expect(connectSrc).toContain("id={logoId}");
  });
});
