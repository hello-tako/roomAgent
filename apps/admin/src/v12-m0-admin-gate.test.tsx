import { act, useEffect, useState, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

const workspaceState = {
  mounts: 0,
  unmounts: 0,
  useReal: false,
  setDraft: null as ((value: string) => void) | null,
  revoke: null as (() => void) | null,
};

vi.mock("./AdminWorkspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./AdminWorkspace")>();
  function StubWorkspace(props: ComponentProps<typeof actual.Workspace>) {
    const [draft, setDraft] = useState("initial");
    workspaceState.setDraft = setDraft;
    workspaceState.revoke = props.revoke;
    useEffect(() => {
      workspaceState.mounts += 1;
      return () => {
        workspaceState.unmounts += 1;
      };
    }, []);
    if (workspaceState.useReal) {
      return <actual.Workspace {...props} />;
    }
    return <div data-testid="admin-ws-stub">Workspace draft: {draft}</div>;
  }
  return { ...actual, Workspace: StubWorkspace, default: StubWorkspace };
});

import { api, ApiError } from "./api";
import { App } from "./App";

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
  const win = Object.assign(new EventTarget(), {
    setTimeout,
    clearTimeout,
    localStorage: localStorageMock,
    location: locObj,
    history: histObj,
    HTMLIFrameElement: class {},
  });
  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible" as DocumentVisibilityState,
    title: "",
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
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  return { win, doc };
}

async function flushUi(ticks = 8) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function waitForText(container: TestNode, expected: string) {
  for (let i = 0; i < 20; i += 1) {
    if (container.text().includes(expected)) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
}

async function clickNode(container: TestNode, node: TestNode) {
  const ev = new Event("click", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "target", { value: node });
  await act(async () => {
    container.dispatchEvent(ev);
  });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("V12 M0 T009 admin silent re-verification and Overview revoke", () => {
  afterEach(() => {
    workspaceState.mounts = 0;
    workspaceState.unmounts = 0;
    workspaceState.useReal = false;
    workspaceState.setDraft = null;
    workspaceState.revoke = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps AdminWorkspace mounted on visibilitychange, pageshow, and transient errors, and locks on 401/403", async () => {
    const { win, doc } = installDom("/");
    const initial = deferred();
    const authSpy = vi.spyOn(api, "authorize").mockReturnValueOnce(initial.promise);

    const container = new TestNode("DIV");
    const root = createRoot(container as unknown as HTMLElement);
    await act(async () => {
      root.render(<App />);
    });
    expect(container.text()).toContain("Verifying access");

    await act(async () => {
      initial.resolve();
    });
    await waitForText(container, "Workspace draft: initial");
    expect(workspaceState.mounts).toBe(1);
    expect(workspaceState.unmounts).toBe(0);

    await act(async () => {
      workspaceState.setDraft!("unsaved-operator-note");
    });
    expect(container.text()).toContain("Workspace draft: unsaved-operator-note");

    // 1. visibilitychange re-verifies silently without unmounting while pending
    const visCheck = deferred();
    authSpy.mockReturnValueOnce(visCheck.promise);
    doc.visibilityState = "visible";
    await act(async () => {
      doc.dispatchEvent(new Event("visibilitychange"));
    });
    await flushUi(4);
    expect(authSpy).toHaveBeenCalledTimes(2);
    expect(container.text()).toContain("Workspace draft: unsaved-operator-note");
    expect(container.text()).not.toContain("Verifying access");
    expect(workspaceState.mounts).toBe(1);

    await act(async () => {
      visCheck.resolve();
    });
    await flushUi(4);
    expect(workspaceState.mounts).toBe(1);

    // 2. pageshow (persisted) with transient error keeps workspace mounted and shows non-destructive banner
    authSpy.mockRejectedValueOnce(new ApiError(503));
    const pageShow = Object.assign(new Event("pageshow"), { persisted: true });
    await act(async () => {
      win.dispatchEvent(pageShow);
    });
    await flushUi(6);
    expect(workspaceState.mounts).toBe(1);
    expect(workspaceState.unmounts).toBe(0);
    expect(container.text()).toContain("Workspace draft: unsaved-operator-note");
    expect(container.text()).toContain("Could not re-verify your session");
    expect(container.text()).not.toContain("Access unavailable");

    // Retrying from the banner also stays silent and clears the banner on success
    const bannerRetry = container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("Check again"));
    expect(bannerRetry).toBeDefined();
    authSpy.mockResolvedValueOnce(undefined);
    await clickNode(container, bannerRetry!);
    await flushUi(6);
    expect(workspaceState.mounts).toBe(1);
    expect(container.text()).not.toContain("Could not re-verify your session");

    // 3. 401/403 during silent re-verify immediately locks UI to Access denied
    authSpy.mockRejectedValueOnce(new ApiError(403));
    await act(async () => {
      doc.dispatchEvent(new Event("visibilitychange"));
    });
    await flushUi(6);
    expect(container.text()).toContain("Access denied");
    expect(workspaceState.unmounts).toBe(1);

    // 4. Manual Retry on AccessGate is non-silent (transitions back to "Verifying access")
    const gateRetryCheck = deferred();
    authSpy.mockReturnValueOnce(gateRetryCheck.promise);
    const gateRetry = container
      .all()
      .find((n) => n.tagName === "button" && n.text().includes("Check again"));
    expect(gateRetry).toBeDefined();
    await clickNode(container, gateRetry!);
    expect(container.text()).toContain("Verifying access");

    await act(async () => {
      root.unmount();
    });
  });

  it("wires revoke into Overview so a 403 inside W1PlatformOps immediately locks the workspace", async () => {
    installDom("/");
    workspaceState.useReal = true;
    vi.spyOn(api, "authorize").mockResolvedValue(undefined);
    vi.spyOn(api, "get").mockImplementation(async (route: string) => {
      if (route === "overview") {
        return {
          orgs: 1,
          rooms: 2,
          online_agents: 1,
          errors_24h: 0,
          tasks_by_state: { DONE: 1 },
        };
      }
      if (route === "w1/telemetry") {
        throw new ApiError(403);
      }
      return { policies: [], events: [] };
    });

    const container = new TestNode("DIV");
    const root = createRoot(container as unknown as HTMLElement);
    await act(async () => {
      root.render(<App />);
    });
    await waitForText(container, "Access denied");
    expect(container.text()).toContain("Access denied");

    await act(async () => {
      root.unmount();
    });
  });

  it("aborts in-flight silent verify when revoke() fires, stays denied if it resolves late, and skips visibilitychange while denied", async () => {
    const { win, doc } = installDom("/");
    const initial = deferred();
    const reverify = deferred();
    const signals: AbortSignal[] = [];
    const authSpy = vi.spyOn(api, "authorize").mockImplementation((signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return signals.length === 1 ? initial.promise : reverify.promise;
    });

    const container = new TestNode("DIV");
    const root = createRoot(container as unknown as HTMLElement);
    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      initial.resolve();
    });
    await waitForText(container, "Workspace draft: initial");
    expect(workspaceState.revoke).toBeTypeOf("function");

    doc.visibilityState = "visible";
    await act(async () => {
      doc.dispatchEvent(new Event("visibilitychange"));
    });
    await flushUi(4);
    expect(authSpy).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);

    await act(async () => {
      workspaceState.revoke!();
    });
    expect(signals[1]?.aborted).toBe(true);
    expect(container.text()).toContain("Access denied");

    // Late resolution of the superseded authorize() call must not reopen the gate.
    await act(async () => {
      reverify.resolve();
    });
    await flushUi(6);
    expect(container.text()).toContain("Access denied");
    expect(container.text()).not.toContain("Workspace draft");

    // visibilitychange and pageshow while denied do not auto-trigger authorize().
    await act(async () => {
      doc.dispatchEvent(new Event("visibilitychange"));
      win.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    });
    await flushUi(4);
    expect(authSpy).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.unmount();
    });
  });
});
