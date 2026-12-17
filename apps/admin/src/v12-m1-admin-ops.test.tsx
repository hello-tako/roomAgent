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
import { W7CommercialOpsPanel } from "./W7CommercialOpsPanel";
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
  focus() {}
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

      // Retry Dodo Cancel button visible because dodo_cancel_pending === 1
      const retryBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text() === "Retry Dodo Cancel")!;
      await click(container, retryBtn);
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

  it("keeps Commercial Ops visible in AdminWorkspace even when VITE_W7_ADMIN_OPS_ENABLED is 0", async () => {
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
      expect(container.text()).toContain("Commercial Ops");
      expect(container.text()).toContain("Commercial operations");
      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
