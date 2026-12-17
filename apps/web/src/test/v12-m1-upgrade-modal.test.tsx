import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emitUpgradeRequired,
  inspectApiErrorResponse,
  isFeatureDisabledError,
  sanitizeUpgradeUrl,
} from "../api/errors";
import { UpgradeRequiredModal } from "../console/UpgradeRequiredModal";
import { SUPPORT_EMAIL } from "../shared/constants";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const doc = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc });
});

let host: ReturnType<typeof mountHost>;

function findByTestId(root: Host, testId: string): Host {
  const node = root.all().find((n) => n.attributes["data-testid"] === testId);
  if (!node) throw new Error(`Missing data-testid="${testId}"`);
  return node;
}

function maybeByTestId(root: Host, testId: string): Host | undefined {
  return root.all().find((n) => n.attributes["data-testid"] === testId);
}

function findDialog(root: Host): Host | undefined {
  return root.all().find((n) => n.attributes.role === "dialog");
}

function allText(root: Host): string {
  return root.text();
}

async function renderModal(element: ReactElement = <UpgradeRequiredModal />) {
  await act(async () => {
    host.root.render(<MemoryRouter>{element}</MemoryRouter>);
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

beforeEach(() => {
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
});

afterEach(async () => {
  await act(async () => {
    host.root.unmount();
  });
  vi.unstubAllGlobals();
});

describe("M1 T018: UpgradeRequiredModal & global 402/403 error bus", () => {
  it("opens on 402 PLAN_LIMIT_REACHED with resource usage and upgrade link, then dismisses on Esc", async () => {
    await renderModal();
    expect(findDialog(host.container)).toBeUndefined();

    await act(async () => {
      const handled = inspectApiErrorResponse(402, {
        error: {
          code: "PLAN_LIMIT_REACHED",
          message: "Your Free plan allows up to 3 active rooms.",
          details: {
            resource: "rooms",
            current: 3,
            limit: 3,
            current_plan: "free",
            recommended_plan: "pro_yearly",
            upgrade_url: "/app/billing?upgrade=pro_yearly&reason=rooms",
          },
          request_id: "req_upgrade_001",
        },
      });
      expect(handled).toBe(true);
    });

    const dialog = findDialog(host.container);
    expect(dialog).toBeDefined();
    expect(dialog?.attributes["aria-modal"]).toBe("true");
    expect(findByTestId(host.container, "upgrade-required-dialog")).toBeDefined();
    expect(allText(findByTestId(host.container, "upgrade-modal-usage"))).toContain("3 / 3");
    expect(allText(host.container)).toContain("Your Free plan allows up to 3 active rooms.");
    expect(allText(host.container)).toContain("Free");
    expect(allText(host.container)).toContain("Pro");

    const cta = findByTestId(host.container, "upgrade-modal-cta");
    expect(cta.attributes.href).toBe("/app/billing?upgrade=pro_yearly&reason=rooms");
    expect(allText(cta)).toContain("Upgrade now");

    await pressEscape();
    expect(findDialog(host.container)).toBeUndefined();
  });

  it("handles FEATURE_NOT_IN_PLAN, UPGRADE_REQUIRED, ignores unrelated 402, and sanitizes unsafe URLs", async () => {
    await renderModal();

    await act(async () => {
      expect(
        inspectApiErrorResponse(402, {
          error: { code: "DEPARTMENT_BUDGET_EXCEEDED", message: "Room budget reached." },
        }),
      ).toBe(false);
    });
    expect(findDialog(host.container)).toBeUndefined();

    await act(async () => {
      expect(
        inspectApiErrorResponse(402, {
          error: {
            code: "FEATURE_NOT_IN_PLAN",
            message: "Your Free plan does not include approve merge.",
            details: {
              resource: "approve_merge",
              current: 0,
              limit: 0,
              current_plan: "free",
              recommended_plan: "pro_yearly",
              upgrade_url: "https://evil.example/phish",
            },
          },
        }),
      ).toBe(true);
    });
    expect(findByTestId(host.container, "upgrade-modal-cta").attributes.href).toBe("/app/billing");
    await pressEscape();

    await act(async () => {
      expect(
        inspectApiErrorResponse(402, {
          code: "UPGRADE_REQUIRED",
          resource: "storage_bytes",
          current_usage: 104_857_600,
          limit: 104_857_600,
          current_plan: "free",
          recommended_plan: "pro_yearly",
          upgrade_url: "//evil.example/redirect",
        }),
      ).toBe(true);
    });
    expect(findByTestId(host.container, "upgrade-modal-cta").attributes.href).toBe("/app/billing");
    expect(allText(findByTestId(host.container, "upgrade-modal-usage"))).toContain("100 MB");
    await pressEscape();

    for (const unsafe of [
      "/\\evil.example/phish",
      "\\evil.example",
      "/app/billing\r\nx",
      "/app/billing\nfoo",
      "/app/billing\0bar",
      "/app/billing\x1fbaz",
      "/app/billing\x7fqux",
    ]) {
      expect(sanitizeUpgradeUrl(unsafe)).toBe("/app/billing");
      await act(async () => {
        emitUpgradeRequired({
          code: "UPGRADE_REQUIRED",
          message: "Upgrade needed.",
          resource: "rooms",
          current: 3,
          limit: 3,
          current_plan: "free",
          recommended_plan: "pro_yearly",
          upgrade_url: unsafe,
        });
      });
      expect(findByTestId(host.container, "upgrade-modal-cta").attributes.href).toBe(
        "/app/billing",
      );
      await pressEscape();
    }
  });

  it("shows locked dialog with support link on 403 ORG_ABUSE_LOCKED and dismisses on Esc", async () => {
    await renderModal();

    await act(async () => {
      const handled = inspectApiErrorResponse(403, {
        error: {
          code: "ORG_ABUSE_LOCKED",
          message: "Organization billing is locked for abuse.",
          request_id: "req_lock_009",
        },
      });
      expect(handled).toBe(true);
    });

    const dialog = findDialog(host.container);
    expect(dialog).toBeDefined();
    expect(dialog?.attributes["aria-modal"]).toBe("true");
    expect(findByTestId(host.container, "org-abuse-locked-dialog")).toBeDefined();
    expect(maybeByTestId(host.container, "upgrade-required-dialog")).toBeUndefined();

    const supportLink = findByTestId(host.container, "org-locked-support-link");
    expect(supportLink.attributes.href).toBe(`mailto:${SUPPORT_EMAIL}`);
    expect(allText(host.container)).toContain("req_lock_009");

    await pressEscape();
    expect(findDialog(host.container)).toBeUndefined();
  });

  it("identifies only HTTP 404 FEATURE_DISABLED via unified isFeatureDisabledError", () => {
    expect(isFeatureDisabledError({ status: 404, code: "FEATURE_DISABLED" })).toBe(true);
    expect(isFeatureDisabledError({ status: 404, code: "NOT_FOUND" })).toBe(false);
    expect(isFeatureDisabledError({ status: 403, code: "FEATURE_DISABLED" })).toBe(false);
    expect(isFeatureDisabledError(new Error("boom"))).toBe(false);
    expect(isFeatureDisabledError(null)).toBe(false);
  });

  it("mounts UpgradeRequiredModal once in ConsoleLayout", () => {
    const layoutPath = resolve(__dirname, "../console/ConsoleLayout.tsx");
    const source = readFileSync(layoutPath, "utf8");
    const matches = source.match(/<UpgradeRequiredModal\s*\/>/g) ?? [];
    expect(matches).toHaveLength(1);
  });
});
