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
});
