import { act } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";

// A minimal in-memory host for rendering React with real effects in Node Vitest.
export class Host extends EventTarget {
  nodeType = 1;
  ownerDocument = document;
  attributes: Record<string, string> = {};
  style: Record<string, unknown> = {};
  children: Host[] = [];
  textContent = "";
  selected = false;
  constructor(readonly tagName: string) {
    super();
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
  set value(value: string) {
    this.setAttribute("value", value);
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, x: 0, y: 0 };
  }
  setAttribute(key: string, value: string) {
    this.attributes[key] = String(value);
  }
  removeAttribute(key: string) {
    delete this.attributes[key];
  }
  appendChild(child: Host) {
    this.children.push(child);
  }
  removeChild(child: Host) {
    this.children.splice(this.children.indexOf(child), 1);
  }
  insertBefore(child: Host, next: Host) {
    this.children.splice(this.children.indexOf(next), 0, child);
  }
  all(): Host[] {
    return [this, ...this.children.flatMap((child) => child.all())];
  }
  text(): string {
    return this.textContent + this.children.map((child) => child.text()).join("");
  }
  button(name: string) {
    const button = this.all().find((node) => node.tagName === "button" && node.text() === name);
    if (!button) throw new Error(`Missing ${name} in ${this.text()}`);
    return button;
  }
  async click(name: string) {
    const target = this.button(name);
    if ("disabled" in target.attributes) throw new Error(`Disabled button: ${name}`);
    const click = new Event("click", { bubbles: true });
    Object.defineProperty(click, "target", { value: target });
    await act(async () => {
      this.dispatchEvent(click);
    });
  }
}

export function mountHost() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { setTimeout, HTMLIFrameElement: class {} }),
  );
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      documentElement: {},
      createElement: (tag: string) => new Host(tag),
      createElementNS: (_ns: string, tag: string) => new Host(tag),
      createTextNode: (text: string) =>
        Object.assign(new Host("#text"), { nodeType: 3, textContent: text }),
    }),
  );
  const container = new Host("DIV");
  const root = createRoot(container as unknown as HTMLElement);
  return { container, root };
}
