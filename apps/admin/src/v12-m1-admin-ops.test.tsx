import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  vi.stubEnv("VITE_W7_ADMIN_OPS_ENABLED", "0");
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

import { ApiError } from "./api";
import { normalizeW7OrgSnapshot, W7CommercialOpsPanel } from "./W7CommercialOpsPanel";
import type { AdminPanelClient } from "./views";

class TestNode extends EventTarget {
  nodeType = 1;
  ownerDocument = document;
  parentNode: TestNode | null = null;
  attributes: Record<string, string> = {};
  style: Record<string, unknown> = {};
  children: TestNode[] = [];
  textContent = "";
  get nodeValue(): string {
    return this.textContent;
  }
  set nodeValue(value: string | null) {
    this.textContent = value ?? "";
  }
  get nodeName() {
    return this.tagName.toUpperCase();
  }
  get options() {
    return this.children;
  }
  get value() {
    return this.attributes.value ?? "";
  }
  set value(v: string) {
    this.setAttribute("value", v);
  }
  get type() {
    return this.attributes.type ?? (this.nodeName === "INPUT" ? "text" : "");
  }
  set type(v: string) {
    this.setAttribute("type", v);
  }
  get disabled() {
    return "disabled" in this.attributes;
  }
  set disabled(v: boolean) {
    if (v) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }
  selected = false;
  constructor(readonly tagName: string) {
    super();
  }
  setAttribute(k: string, v: string) {
    this.attributes[k] = String(v);
  }
  removeAttribute(k: string) {
    delete this.attributes[k];
  }
  appendChild(child: TestNode) {
    child.parentNode = this;
    this.children.push(child);
  }
  removeChild(child: TestNode) {
    child.parentNode = null;
    this.children.splice(this.children.indexOf(child), 1);
  }
  insertBefore(child: TestNode, next: TestNode) {
    child.parentNode = this;
    this.children.splice(this.children.indexOf(next), 0, child);
  }
  get className() {
    return this.attributes.class ?? "";
  }
  set className(v: string) {
    this.setAttribute("class", v);
  }
  focus() {
    (document as unknown as { activeElement: unknown }).activeElement = this;
  }
  contains(other: unknown): boolean {
    let cur = other as TestNode | null | undefined;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  querySelectorAll(selector: string): TestNode[] {
    const parts = selector.split(",").map((s) => s.trim());
    return this.all()
      .slice(1)
      .filter((node) =>
        parts.some((part) => {
          if (part.endsWith(":not([disabled])")) {
            const tag = part.slice(0, -":not([disabled])".length).toUpperCase();
            return node.nodeName === tag && !node.disabled;
          }
          if (part === "a[href]") return node.nodeName === "A" && "href" in node.attributes;
          if (part === '[tabindex="0"]') return node.attributes.tabindex === "0";
          return node.nodeName === part.toUpperCase();
        }),
      );
  }
  all(): TestNode[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
  text(): string {
    return this.textContent + this.children.map((c) => c.text()).join("");
  }
}

function installDom(pathname = "/commercial") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", new URL(`https://admin.example.invalid${pathname}`));
  vi.stubGlobal("history", { pushState: vi.fn() });
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      setTimeout,
      clearTimeout,
      HTMLIFrameElement: class {},
      matchMedia: () => ({
        matches: true,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    }),
  );
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      title: "",
      activeElement: null,
      documentElement: {},
      createElement: (tag: string) => new TestNode(tag),
      createElementNS: (_ns: string, tag: string) => new TestNode(tag),
      createTextNode: (text: string) =>
        Object.assign(new TestNode("#text"), { nodeType: 3, textContent: text }),
    }),
  );
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function setInput(container: TestNode, input: TestNode, value: string) {
  input.setAttribute("value", value);
  const ev = new Event("input", { bubbles: true });
  Object.defineProperty(ev, "target", { value: input });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

async function setSelect(container: TestNode, select: TestNode, value: string) {
  select.setAttribute("value", value);
  for (const opt of select.children) {
    opt.selected = opt.value === value;
  }
  const ev = new Event("change", { bubbles: true });
  Object.defineProperty(ev, "target", { value: select });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

async function click(container: TestNode, btn: TestNode) {
  const ev = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: btn });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

async function submit(container: TestNode, form: TestNode) {
  const ev = new Event("submit", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: form });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

async function pressKey(key: string, opts: { shiftKey?: boolean } = {}) {
  const ev = Object.assign(new Event("keydown", { cancelable: true }), {
    key,
    shiftKey: Boolean(opts.shiftKey),
  });
  await act(async () => {
    window.dispatchEvent(ev);
  });
  return ev;
}

describe("V12 M1 T023 Admin Commercial Ops UI", () => {
  it("renders funnel summary, search/filter, grant-trial, retry-dodo-cancel, and reveal-lead flows", async () => {
    installDom();
    const revoke = vi.fn();
    const get = vi.fn(async (route: string) => {
      if (route === "commercial/funnel") {
        return {
          stages: [
            { stage: "signup", count: 42, conversion_from_prev_pct: 100 },
            { stage: "workspace_created", count: 30, conversion_from_prev_pct: 71.4 },
            { stage: "first_agent_connected", count: 18, conversion_from_prev_pct: 60 },
            { stage: "checkout_started", count: 9, conversion_from_prev_pct: 50 },
            { stage: "subscription_paid", count: 5, conversion_from_prev_pct: 55.6 },
          ],
        };
      }
      if (route === "w7/analytics/funnel") {
        return { stages: [] };
      }
      if (route.startsWith("commercial/orgs")) {
        return {
          items: [
            {
              id: "org_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              org_id: "org_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              name: "Acme Studio",
              slug: "acme-studio",
              owner_email: "owner@acme.kumiro.example",
              plan_tier: "pro",
              status: "active",
              seats: 1,
              locked: false,
              dodo_cancel_pending: 1,
            },
          ],
        };
      }
      if (route.startsWith("commercial/leads")) {
        return {
          items: [
            {
              id: "lead_1",
              org_id: null,
              contact_name: "Casey Lead",
              company: "Beta Co",
              team_size: 40,
              status: "new",
              message: "Need annual team quote",
              created_at: "2026-12-17T00:00:00.000Z",
              has_encrypted_email: true,
            },
          ],
        };
      }
      return {};
    });
    const change = vi.fn(async (route: string) => {
      if (route === "commercial/leads/lead_1/reveal") {
        return { id: "lead_1", contact_email: "casey@beta.kumiro.example" };
      }
      return { ok: true };
    });
    const patch = vi.fn(async () => ({ ok: true }));
    const client: AdminPanelClient = { get, change, patch };

    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);
      await act(async () => {
        root.render(<W7CommercialOpsPanel client={client} revoke={revoke} />);
      });
      await flush();

      // 5-step funnel summary card
      expect(container.text()).toContain("5-step conversion summary");
      expect(container.text()).toContain("42");
      expect(container.text()).toContain("Subscription paid");
      expect(container.text()).toContain("Acme Studio");

      // Search & status filter
      const searchInput = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Search organizations")!;
      const statusSelect = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Filter by status")!;
      await setInput(container, searchInput, "acme");
      await setSelect(container, statusSelect, "active");
      await flush();
      expect(get).toHaveBeenCalledWith("commercial/orgs?q=acme&status=active", undefined);

      // Retry Dodo Cancel is gated behind ConfirmDialog (no POST until confirmed)
      const retryBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Retry Dodo Cancel")!;
      await click(container, retryBtn);
      await flush();
      expect(change).not.toHaveBeenCalled();
      expect(
        container.all().find((n) => n.attributes["data-testid"] === "confirm-dialog"),
      ).toBeDefined();
      const confirmRetryBtn = container
        .all()
        .find((n) => n.attributes["data-testid"] === "confirm-dialog-confirm")!;
      await click(container, confirmRetryBtn);
      await flush();
      expect(change).toHaveBeenCalledWith(
        "orgs/org_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/retry-dodo-cancel",
        expect.any(Object),
        expect.any(String),
      );

      // Grant Trial modal flow
      const grantBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Grant Trial")!;
      await click(container, grantBtn);
      const daysInput = container.all().find((n) => n.attributes["aria-label"] === "Trial days")!;
      const planSelect = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Trial plan tier")!;
      const reasonInput = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Trial reason")!;
      await setInput(container, daysInput, "21");
      await setSelect(container, planSelect, "team");
      await setInput(container, reasonInput, "Partner pilot extension");
      const trialDialog = container.all().find((n) => n.attributes.role === "dialog")!;
      const trialForm = trialDialog.all().find((n) => n.nodeName === "FORM")!;
      await submit(container, trialForm);
      await flush();
      expect(change).toHaveBeenCalledWith(
        "orgs/org_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/grant-trial",
        { days: 21, plan_tier: "team", reason: "Partner pilot extension" },
        expect.any(String),
      );

      // Switch to Contact Sales Leads tab & reveal email
      const leadsTab = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text().includes("Contact Sales Leads"))!;
      await click(container, leadsTab);
      await flush();
      expect(container.text()).toContain("Casey Lead");
      expect(container.text()).not.toContain("casey@beta.kumiro.example");

      const revealBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Reveal email")!;
      await click(container, revealBtn);
      await flush();
      expect(change).toHaveBeenCalledWith(
        "commercial/leads/lead_1/reveal",
        expect.any(Object),
        expect.any(String),
      );
      expect(container.text()).toContain("casey@beta.kumiro.example");

      const leadStatusSelect = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Status for lead_1")!;
      await setSelect(container, leadStatusSelect, "qualified");
      await flush();
      expect(patch).toHaveBeenCalledWith(
        "commercial/leads/lead_1",
        { status: "qualified" },
        expect.any(String),
      );
      expect(revoke).not.toHaveBeenCalled();

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("calls revoke when any Commercial Ops API call returns 403", async () => {
    installDom();
    const revoke = vi.fn();
    const client: AdminPanelClient = {
      get: vi.fn(async () => {
        throw new ApiError(403, "FORBIDDEN", "Access denied");
      }),
      change: vi.fn(async () => {
        throw new ApiError(403, "FORBIDDEN", "Access denied");
      }),
    };
    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);
      await act(async () => {
        root.render(<W7CommercialOpsPanel client={client} revoke={revoke} />);
      });
      await flush();
      expect(revoke).toHaveBeenCalled();
      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not render or access Commercial Ops when VITE_W7_ADMIN_OPS_ENABLED is 0", async () => {
    installDom("/commercial");
    vi.resetModules();
    const { Workspace } = await import("./AdminWorkspace");
    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);
      await act(async () => {
        root.render(<Workspace revoke={vi.fn()} theme="light" onToggleTheme={vi.fn()} />);
      });
      await flush();
      expect(container.text()).toContain("Page not found");
      expect(container.text()).not.toContain("Commercial operations");
      expect(container.text()).not.toContain("Loading commercial operations");
      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gates Abuse Lock / Unlock and Retry Dodo Cancel behind ConfirmDialog and preserves notices across refreshes", async () => {
    installDom();
    const orgId = "org_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let platformLocked = 0;
    const get = vi.fn(async (route: string) => {
      if (route === "commercial/funnel") return { stages: [] };
      if (route === "w7/analytics/funnel") return { stages: [] };
      if (route === "commercial/orgs") return { items: [] };
      if (route === `commercial/orgs/${orgId}`) {
        return {
          org: { id: orgId, name: "Delta Labs", owner_email: "ops@delta.kumiro.example" },
          subscription: {
            plan_code: "pro",
            plan_tier: "pro",
            status: "active",
            seat_quantity: 2,
            dodo_cancel_pending: 1,
          },
          invoices: [
            {
              dodo_invoice_id: "inv_taxed_1",
              amount_cents: 800,
              total_cents: 960,
              status: "paid",
              created_at: "2026-12-17T00:00:00.000Z",
            },
            {
              dodo_invoice_id: "inv_legacy_2",
              amount_cents: 1200,
              total_cents: null,
              status: "paid",
              created_at: "2026-12-16T00:00:00.000Z",
            },
          ],
          refund_notes: [],
          abuse_lock: { locked: 0, reason: "Prior check cleared" },
          platform_controls: { locked: platformLocked },
        };
      }
      if (route === "commercial/orgs/org_plain_404") {
        throw new ApiError(404);
      }
      return {};
    });
    const change = vi.fn(async () => ({ ok: true }));
    const client: AdminPanelClient = { get, change };

    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);
      await act(async () => {
        root.render(<W7CommercialOpsPanel client={client} revoke={vi.fn()} />);
      });
      await flush();

      // L6 eyebrows: no internal W7-* labels
      expect(container.text()).toContain("Commercial Operations");
      expect(container.text()).toContain("Product Analytics");
      expect(container.text()).not.toContain("W7-6 COMMERCIAL OPS");
      expect(container.text()).not.toContain("W7-7 PRIVACY ANALYTICS");

      // M10 lookupOrg calls commercial/orgs/:id (never w7/orgs/:id)
      const lookupInput = container
        .all()
        .find((n) => n.nodeName === "INPUT" && n.attributes.placeholder === "org_...")!;
      const lookupForm = container.all().filter((n) => n.nodeName === "FORM")[0]!;
      await setInput(container, lookupInput, orgId);
      await submit(container, lookupForm);
      await flush();

      expect(get).toHaveBeenCalledWith(`commercial/orgs/${orgId}`);
      expect(get.mock.calls.some(([r]) => r.startsWith("w7/orgs/"))).toBe(false);

      // L6 invoice renders total_cents when distinct from amount_cents, and falls back to amount_cents
      const invoiceRegion = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Org invoices")!;
      expect(invoiceRegion.text()).toContain("inv_taxed_1");
      expect(invoiceRegion.text()).toContain("960");
      expect(invoiceRegion.text()).not.toContain("800");
      expect(invoiceRegion.text()).toContain("inv_legacy_2");
      expect(invoiceRegion.text()).toContain("1,200");

      // M9 Retry Dodo Cancel in detail panel requires confirmation
      const detailRetryBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Retry Dodo Cancel")!;
      await click(container, detailRetryBtn);
      await flush();
      expect(change).not.toHaveBeenCalled();
      const cancelDialogBtn = container
        .all()
        .find((n) => n.attributes["data-testid"] === "confirm-dialog-cancel")!;
      await click(container, cancelDialogBtn);
      await flush();
      expect(change).not.toHaveBeenCalled();
      expect(
        container.all().find((n) => n.attributes["data-testid"] === "confirm-dialog"),
      ).toBeUndefined();

      // M9 Abuse Lock requires confirmation; cancel leaves POST unfired, confirm fires POST and keeps notice
      const lockReasonInput = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Abuse lock reason")!;
      await setInput(container, lockReasonInput, "Credential stuffing burst");
      const lockBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Abuse Lock Org")!;
      await click(container, lockBtn);
      await flush();
      expect(change).not.toHaveBeenCalled();
      const lockDialog = container
        .all()
        .find((n) => n.attributes["data-testid"] === "confirm-dialog")!;
      expect(lockDialog.text()).toContain("revokes active sockets");
      await click(
        container,
        container.all().find((n) => n.attributes["data-testid"] === "confirm-dialog-cancel")!,
      );
      await flush();
      expect(change).not.toHaveBeenCalled();

      platformLocked = 1;
      await click(container, lockBtn);
      await flush();
      await click(
        container,
        container.all().find((n) => n.attributes["data-testid"] === "confirm-dialog-confirm")!,
      );
      await flush();
      expect(change).toHaveBeenCalledWith(
        `w7/orgs/${orgId}/abuse-lock`,
        { locked: true, reason: "Credential stuffing burst" },
        expect.any(String),
      );
      expect(container.text()).toContain("Organization abuse lock applied.");

      // M10 platform_controls.locked = 1 shows Locked in detail view even when abuse_lock.locked = 0
      expect(container.text()).toContain("Locked");
      expect(container.text()).toContain("Unlock Org");
      const snap = normalizeW7OrgSnapshot({
        org: { id: orgId },
        abuse_lock: { locked: 0, reason: "Cleared" },
        platform_controls: { locked: 1 },
      });
      expect(snap.abuse_locked).toBe(true);

      // M9 Unlock Org also requires confirmation
      const unlockBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Unlock Org")!;
      await click(container, unlockBtn);
      await flush();
      expect(change).toHaveBeenCalledTimes(1);
      await click(
        container,
        container.all().find((n) => n.attributes["data-testid"] === "confirm-dialog-cancel")!,
      );
      await flush();

      // M10 success notice survives post-mutation refresh for Refund Note, Grant Trial, and Override Plan
      const refundInvoice = container
        .all()
        .find((n) => n.nodeName === "INPUT" && n.attributes.placeholder === "inv_...")!;
      const refundDodo = container
        .all()
        .find((n) => n.nodeName === "INPUT" && n.attributes.placeholder === "dodo_ref_...")!;
      const refundReason = container
        .all()
        .find(
          (n) => n.nodeName === "INPUT" && n.attributes.placeholder === "14-day support refund",
        )!;
      await setInput(container, refundInvoice, "inv_taxed_1");
      await setInput(container, refundDodo, "dodo_ref_42");
      await setInput(container, refundReason, "Duplicate charge refund");
      await submit(container, container.all().filter((n) => n.nodeName === "FORM")[1]!);
      await flush();
      expect(container.text()).toContain(
        "Manual refund note recorded (funds settle in Dodo Payments).",
      );

      // Grant Trial notice survives inspectCommercialOrg refresh
      const grantBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Grant Trial")!;
      await click(container, grantBtn);
      await flush();
      await setInput(
        container,
        container.all().find((n) => n.attributes["aria-label"] === "Trial reason")!,
        "Enterprise onboarding grace",
      );
      await submit(
        container,
        container
          .all()
          .find((n) => n.attributes["data-testid"] === "grant-trial-dialog")!
          .all()
          .find((n) => n.nodeName === "FORM")!,
      );
      await flush();
      expect(container.text()).toContain(`Granted 14-day pro trial to ${orgId}.`);

      // Override Plan notice survives inspectCommercialOrg refresh
      const overrideBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Override Plan")!;
      await click(container, overrideBtn);
      await flush();
      await setInput(
        container,
        container.all().find((n) => n.attributes["aria-label"] === "Override reason")!,
        "Strategic pilot seat bump",
      );
      await submit(
        container,
        container
          .all()
          .find((n) => n.attributes["data-testid"] === "override-plan-dialog")!
          .all()
          .find((n) => n.nodeName === "FORM")!,
      );
      await flush();
      expect(container.text()).toContain(`Updated plan override to pro (1 seats) for ${orgId}.`);

      // Fresh manual lookup clears the notice and handles plain 404 from commercial/orgs/:id
      await setInput(container, lookupInput, "org_plain_404");
      await submit(container, lookupForm);
      await flush();
      expect(container.text()).not.toContain(
        `Updated plan override to pro (2 seats) for ${orgId}.`,
      );
      expect(container.text()).toContain("Organization was not found.");
      expect(container.text()).not.toContain("Not enabled on this workspace");

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders Grant Trial and Override Plan as accessible modal overlays with Escape, backdrop close, and focus management", async () => {
    installDom();
    const orgId = "org_cccccccccccccccccccccccccccccccc";
    const client: AdminPanelClient = {
      get: vi.fn(async (route: string) => {
        if (route === "commercial/orgs") {
          return {
            items: [
              {
                id: orgId,
                org_id: orgId,
                name: "Gamma Works",
                plan_tier: "pro",
                status: "active",
                seats: 3,
                locked: false,
                dodo_cancel_pending: 0,
              },
            ],
          };
        }
        return { stages: [] };
      }),
      change: vi.fn(async () => ({ ok: true })),
    };

    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);
      await act(async () => {
        root.render(<W7CommercialOpsPanel client={client} revoke={vi.fn()} />);
      });
      await flush();

      // Grant Trial modal: initial focus, overlay classes/token, Escape closes and restores focus
      const grantBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Grant Trial")!;
      grantBtn.focus();
      await click(container, grantBtn);
      await flush();

      const trialDialog = container
        .all()
        .find((n) => n.attributes["data-testid"] === "grant-trial-dialog")!;
      const trialBackdrop = container
        .all()
        .find((n) => n.attributes["data-testid"] === "grant-trial-dialog-backdrop")!;
      const daysInput = container.all().find((n) => n.attributes["aria-label"] === "Trial days")!;
      expect(trialDialog.className).toContain("fixed inset-0 z-50");
      expect(trialDialog.style.position).toBe("fixed");
      expect(trialBackdrop.style.backgroundColor).toBe("var(--k-backdrop)");
      expect(document.activeElement).toBe(daysInput);

      // Focus trap: Shift+Tab on first focusable wraps to last enabled focusable (Cancel while reason empty)
      const cancelTrialBtn = trialDialog
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Cancel")!;
      await pressKey("Tab", { shiftKey: true });
      expect(document.activeElement).toBe(cancelTrialBtn);
      await pressKey("Tab");
      expect(document.activeElement).toBe(daysInput);

      // Escape closes Grant Trial modal and restores focus to trigger
      await pressKey("Escape");
      await flush();
      expect(
        container.all().find((n) => n.attributes["data-testid"] === "grant-trial-dialog"),
      ).toBeUndefined();
      expect(document.activeElement).toBe(grantBtn);

      // Override Plan modal: initial focus on first control, Escape and backdrop click close & restore focus
      const overrideBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Override Plan")!;
      overrideBtn.focus();
      await click(container, overrideBtn);
      await flush();

      const planSelect = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Override plan tier")!;
      const seatsInput = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Override seats")!;
      expect(document.activeElement).toBe(planSelect);
      expect(seatsInput.attributes.min).toBe("1");
      expect(seatsInput.attributes.max).toBe("1");
      expect(seatsInput.value).toBe("1");
      await setSelect(container, planSelect, "team");
      await flush();
      const teamSeatsInput = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Override seats")!;
      expect(teamSeatsInput.attributes.min).toBe("2");
      expect(teamSeatsInput.attributes.max).toBe("200");
      expect(teamSeatsInput.value).toBe("2");
      await setInput(container, teamSeatsInput, "5");
      await setSelect(container, planSelect, "free");
      await flush();
      const freeSeatsInput = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Override seats")!;
      expect(freeSeatsInput.attributes.min).toBe("1");
      expect(freeSeatsInput.attributes.max).toBe("1");
      expect(freeSeatsInput.value).toBe("1");
      await pressKey("Escape");
      await flush();
      expect(
        container.all().find((n) => n.attributes["data-testid"] === "override-plan-dialog"),
      ).toBeUndefined();
      expect(document.activeElement).toBe(overrideBtn);

      // Re-open Override Plan and close via backdrop click
      await click(container, overrideBtn);
      await flush();
      const overrideBackdrop = container
        .all()
        .find((n) => n.attributes["data-testid"] === "override-plan-dialog-backdrop")!;
      await click(container, overrideBackdrop);
      await flush();
      expect(
        container.all().find((n) => n.attributes["data-testid"] === "override-plan-dialog"),
      ).toBeUndefined();
      expect(document.activeElement).toBe(overrideBtn);

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
