import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

import { api, ApiError } from "./api";
import { App } from "./App";
import { Workspace } from "./AdminWorkspace";
import { ControlPlaneV2 } from "./ControlPlaneV2";

class TestNode extends EventTarget {
  nodeType = 1;
  ownerDocument = document;
  parentNode: TestNode | null = null;
  attributes: Record<string, string> = {};
  style: Record<string, unknown> = {};
  children: TestNode[] = [];
  textContent = "";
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
  get checked() {
    return this.attributes.checked === "true";
  }
  set checked(v: boolean) {
    if (v) this.setAttribute("checked", "true");
    else this.removeAttribute("checked");
  }
  get disabled() {
    return "disabled" in this.attributes;
  }
  set disabled(v: boolean) {
    if (v) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }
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
  all(): TestNode[] {
    return [this, ...this.children.flatMap((c) => c.all())];
  }
  text(): string {
    return this.textContent + this.children.map((c) => c.text()).join("");
  }
}

function installDom(pathname = "/") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = new Map<string, string>();
  const localStorageMock = {
    getItem: vi.fn((k: string) => storage.get(k) ?? null),
    setItem: vi.fn((k: string, v: string) => {
      storage.set(k, String(v));
    }),
    removeItem: vi.fn((k: string) => {
      storage.delete(k);
    }),
  };
  vi.stubGlobal("localStorage", localStorageMock);
  const locObj = {
    pathname,
    search: "",
    hash: "",
    href: `https://admin.kumiro.example${pathname}`,
  };
  const histObj = {
    pushState: vi.fn((_state: unknown, _title: string, url: string) => {
      locObj.pathname = url;
    }),
  };
  vi.stubGlobal("location", locObj);
  vi.stubGlobal("history", histObj);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval: () => {},
      localStorage: localStorageMock,
      location: locObj,
      history: histObj,
      HTMLIFrameElement: class {},
    }),
  );
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      documentElement: {
        setAttribute: vi.fn(),
        getAttribute: vi.fn(() => "light"),
      },
      head: { appendChild: vi.fn() },
      querySelector: () => null,
      createElement: (tag: string) => new TestNode(tag),
      createElementNS: (_ns: string, tag: string) => new TestNode(tag),
      createTextNode: (text: string) =>
        Object.assign(new TestNode("#text"), { nodeType: 3, textContent: text }),
    }),
  );
}

describe("Platform Admin V10 Lazy Split & AccessGate Isolation", () => {
  it("lazy-splits AdminWorkspace behind AccessGate and lazy-splits ControlPlaneV2 & W7CommercialOpsPanel", () => {
    const appSrc = readFileSync(resolve(__dirname, "./App.tsx"), "utf8");
    expect(appSrc).toContain('import("./AdminWorkspace")');
    expect(appSrc).not.toContain('from "./ControlPlaneV2"');
    expect(appSrc).not.toContain('from "./W7CommercialOpsPanel"');

    const wsSrc = readFileSync(resolve(__dirname, "./AdminWorkspace.tsx"), "utf8");
    expect(wsSrc).toContain('import("./ControlPlaneV2")');
    expect(wsSrc).toContain('import("./W7CommercialOpsPanel")');
  });

  it("blocks AdminWorkspace behind AccessGate when operator lacks permission (403)", async () => {
    installDom("/");
    const authSpy = vi
      .spyOn(api, "authorize")
      .mockRejectedValue(new ApiError(403, "FORBIDDEN", "Denied"));

    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);
      await act(async () => {
        root.render(<App />);
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      const txt = container.text();
      expect(txt).toContain("Access denied");
      expect(txt).toContain("Check again");
      expect(txt).not.toContain("Control Plane v2");

      await act(async () => root.unmount());
    } finally {
      authSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("mounts lazy AdminWorkspace behind AccessGate and switches to ControlPlaneV2 & W7CommercialOpsPanel when allowed", async () => {
    installDom("/control-plane");
    const getSpy = vi.spyOn(api, "get").mockImplementation(async (route: string) => {
      if (route === "v2/status-outbox") {
        return {
          overall: "operational",
          components: [{ slug: "api", name: "Edge Gateway", status: "operational" }],
          incidents: [],
          outbox: [],
        };
      }
      if (route === "v2/dlq") return { items: [] };
      if (route === "v2/noisy-neighbors") return { tenants: [] };
      if (route === "v2/break-glass") return { requests: [] };
      return {
        counts: { organizations: 3, rooms: 8, employees: 12 },
        items: [],
        subscriptions: [],
        total: 0,
      };
    });

    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);

      await act(async () => {
        root.render(<Workspace revoke={vi.fn()} theme="light" onToggleTheme={vi.fn()} />);
      });
      for (let i = 0; i < 15; i += 1) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });
        if (container.text().includes("Edge Gateway")) break;
      }

      expect(container.text()).toContain("Edge Gateway");
      expect(container.text()).toContain("Control Plane v2");
      expect(getSpy).toHaveBeenCalledWith("v2/status-outbox", expect.anything());

      await act(async () => root.unmount());
    } finally {
      getSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("isolates build-time origins via __KUMIRO_ORIGINS__ instead of importing brandUrls at runtime", () => {
    const viteSrc = readFileSync(resolve(__dirname, "../vite.config.ts"), "utf8");
    expect(viteSrc).toContain("brandEnvironment");
    expect(viteSrc).toContain("brandUrls");
    expect(viteSrc).toContain("__KUMIRO_ORIGINS__");

    const apiSrc = readFileSync(resolve(__dirname, "./api.ts"), "utf8");
    expect(apiSrc).toContain("declare const __KUMIRO_ORIGINS__");
    expect(apiSrc).not.toContain("packages/domain/src/brand");
    expect(apiSrc).not.toContain("brandUrls");
  });

  it("hardens ControlPlaneV2 against self-countersign lockout, 404 NOT_FOUND, DLQ batch counts/clamp, nullable metrics, and 12-char break-glass justification", async () => {
    installDom("/control-plane");
    const revoke = vi.fn();
    const dlqItems = Array.from({ length: 30 }, (_, i) => ({
      id: `dlq_${String(i + 1).padStart(2, "0")}`,
      queue: "webhooks",
      error_code: "UPSTREAM_503",
      attempts: 2,
      payload_digest: `sha256:d${i}`,
    }));
    const client = {
      get: vi.fn(async (route: string) => {
        if (route === "v2/status-outbox") {
          return { overall: "operational", components: [], incidents: [], outbox: [] };
        }
        if (route === "v2/dlq") return { items: dlqItems };
        if (route === "v2/noisy-neighbors") {
          return {
            top_tenants: [{ org_id: "org_null_metrics", rpm: 120, throttled: false }],
          };
        }
        if (route === "v2/break-glass") {
          return {
            requests: [
              {
                id: "bg_self_1",
                target_org_id: "org_null_metrics",
                scope: "audit.merkle_inspect",
                justification: "SEV-1 incident triage consent",
                requester_hash: "adm_self",
                status: "pending_countersign",
                expires_at: new Date(Date.now() + 600_000).toISOString(),
              },
            ],
          };
        }
        if (route === "v2/orgs/org_missing/merkle-verify") {
          throw new ApiError(404, "NOT_FOUND", "Organization was not found.");
        }
        if (route === "v2/orgs/org_disabled/merkle-verify") {
          throw new ApiError(404, "FEATURE_DISABLED", "Disabled");
        }
        return {};
      }),
      change: vi.fn(async (route: string) => {
        if (route === "v2/dlq/replay-batch") {
          return {
            ok: true,
            replayed_count: 2,
            skipped: [
              { id: "dlq_03", reason: "NOT_FOUND" },
              { id: "dlq_04", reason: "MALFORMED_PAYLOAD" },
              { id: "dlq_05", reason: "NOT_FOUND" },
            ],
          };
        }
        if (route === "v2/break-glass/bg_self_1/countersign") {
          throw new ApiError(
            403,
            "DUAL_CONTROL_VIOLATION",
            "Dual-control requires a second distinct Platform Admin.",
          );
        }
        return { ok: true };
      }),
    };

    try {
      const container = new TestNode("DIV");
      const root = createRoot(container as unknown as HTMLElement);
      await act(async () => {
        root.render(<ControlPlaneV2 client={client} revoke={revoke} />);
      });

      const txt = container.text();
      expect(txt).toContain("Inline batch (max 25)");
      expect(txt).not.toContain("Max Replay Rate");
      expect(txt).toContain("24h Avg RPM");
      expect(txt).toContain("—");

      // Replay displays actual replayed / failed counts
      const replayBtn = container
        .all()
        .find((n) => n.attributes["data-testid"] === "dlq-bulk-replay-btn")!;
      const click = async (node: TestNode) => {
        const ev = new Event("click", { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "target", { value: node });
        await act(async () => {
          container.dispatchEvent(ev);
        });
      };
      await click(replayBtn);
      expect(container.text()).toContain("2 replayed, 3 failed");

      // Clamp selection to 25 items
      const checkboxes = container
        .all()
        .filter((n) => n.nodeName === "INPUT" && n.attributes.type === "checkbox");
      for (const cb of checkboxes) {
        if (!cb.checked && !cb.disabled) {
          cb.setAttribute("checked", "true");
          const ev = new Event("click", { bubbles: true, cancelable: true });
          Object.defineProperty(ev, "target", { value: cb });
          await act(async () => {
            container.dispatchEvent(ev);
          });
        }
      }
      const selectedCount = checkboxes.filter((cb) => cb.checked).length;
      expect(selectedCount).toBe(25);
      expect(checkboxes.filter((cb) => !cb.checked).every((cb) => cb.disabled)).toBe(true);

      // 404 NOT_FOUND on Merkle verify shows explicit message, not "Not enabled"
      const setVal = async (node: TestNode, val: string) => {
        node.setAttribute("value", val);
        const ev = new Event("input", { bubbles: true });
        Object.defineProperty(ev, "target", { value: node });
        await act(async () => {
          container.dispatchEvent(ev);
        });
      };
      const submitContaining = async (node: TestNode) => {
        const form = container.all().find((n) => n.nodeName === "FORM" && n.all().includes(node))!;
        const ev = new Event("submit", { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "target", { value: form });
        await act(async () => {
          container.dispatchEvent(ev);
        });
      };
      const merkleInput = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Merkle verify Organization ID")!;
      await setVal(merkleInput, "org_missing");
      await submitContaining(merkleInput);
      expect(container.text()).toContain("Organization was not found.");
      expect(container.text()).not.toContain("Not enabled on this workspace");

      await setVal(merkleInput, "org_disabled");
      await submitContaining(merkleInput);
      expect(container.text()).toContain("Not enabled on this workspace.");

      // Self-countersign 403 DUAL_CONTROL_VIOLATION must NOT call revoke()
      const signBtn = container
        .all()
        .find((n) => n.nodeName === "BUTTON" && n.text().includes("Countersign (2nd Admin)"))!;
      await click(signBtn);
      expect(revoke).not.toHaveBeenCalled();
      expect(container.text()).toContain("Dual-control requires a second distinct Platform Admin.");

      // Break-Glass justification requires >= 12 chars
      const bgOrg = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Break-Glass Organization ID")!;
      const bgJust = container
        .all()
        .find((n) => n.attributes["aria-label"] === "Break-Glass justification")!;
      const bgBtn = container
        .all()
        .find((n) => n.attributes["data-testid"] === "breakglass-request-btn")!;
      expect(bgJust.attributes.minlength ?? bgJust.attributes.minLength).toBe("12");
      await setVal(bgOrg, "org_null_metrics");
      await setVal(bgJust, "too short");
      expect(bgBtn.disabled).toBe(true);
      await setVal(bgJust, "SEV-1 ticket 4812 consent");
      expect(bgBtn.disabled).toBe(false);

      await act(async () => root.unmount());
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
