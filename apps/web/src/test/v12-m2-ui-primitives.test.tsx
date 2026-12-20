import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { act, createRef, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AlertBanner,
  Badge,
  BrandMark,
  Button,
  Card,
  EmptyState,
  Input,
  PageHeader,
  Select,
  Tabs,
  Textarea,
  type BadgeTone,
  type ButtonSize,
  type ButtonVariant,
  type CardVariant,
} from "@ai-company/ui";
import { BrandMark as SubpathBrandMark } from "@ai-company/ui/BrandMark";
import { Button as SubpathButton } from "@ai-company/ui/Button";
import { ConfirmDialog as SubpathConfirmDialog } from "@ai-company/ui/ConfirmDialog";
import { Input as SubpathInput } from "@ai-company/ui/Input";
import { themes } from "../../../../packages/brand/src/tokens";
import { isFeatureDisabledError } from "../api/errors";
import { ApiError } from "../api/kumiro";
import { isV10FeatureDisabledError } from "../api/v10";
import { isV9FeatureDisabledError } from "../api/v9";
import { isFeatureDisabledError as isW2FeatureDisabledError } from "../api/w2";
import { isFeatureDisabledError as isW3FeatureDisabledError } from "../api/w3";
import {
  isFeatureDisabledError as isW4FeatureDisabledAlias,
  isW4FeatureDisabledError,
} from "../api/w4";
import {
  isFeatureDisabledError as isW5FeatureDisabledAlias,
  isW5FeatureDisabledError,
} from "../api/w5";
import { isW7FeatureDisabledError } from "../api/w7";
import { KumiroLogoMark } from "../shared/brand";
import { Host, mountHost } from "./react-host";

vi.hoisted(() => {
  const document = { oninput: null, createElement: () => ({ style: {} }) };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document });
});

const ROOT_DIR = resolve(__dirname, "../../../..");

let host: ReturnType<typeof mountHost>;

async function renderEl(element: ReactElement) {
  await act(async () => {
    host.root.render(element);
  });
}

function byTag(root: Host, tag: string): Host[] {
  return root.all().filter((node) => node.tagName.toLowerCase() === tag.toLowerCase());
}

function byTestId(root: Host, id: string): Host {
  const found = root.all().find((node) => node.attributes["data-testid"] === id);
  if (!found) throw new Error(`Missing data-testid="${id}"`);
  return found;
}

function nodeClass(node: Host): string {
  const prop = (node as unknown as { className?: string }).className;
  return node.attributes.class ?? prop ?? "";
}

function nodeTabIndex(node: Host): number {
  const prop = (node as unknown as { tabIndex?: number }).tabIndex;
  if (typeof prop === "number") return prop;
  return Number(node.attributes.tabindex ?? "-1");
}

function isDisabled(node: Host): boolean {
  const prop = (node as unknown as { disabled?: boolean }).disabled;
  return Boolean(prop) || "disabled" in node.attributes;
}

async function clickNode(target: Host) {
  const event = new Event("click", { bubbles: true });
  Object.defineProperty(event, "target", { value: target });
  await act(async () => {
    host.container.dispatchEvent(event);
  });
}

async function keyDownNode(target: Host, key: string) {
  const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
    key,
    preventDefault: vi.fn(),
  });
  Object.defineProperty(event, "target", { value: target });
  await act(async () => {
    host.container.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  host = mountHost();
  const proto = Host.prototype as unknown as { focus?: () => void };
  if (!proto.focus) {
    proto.focus = () => undefined;
  }
});

afterEach(async () => {
  await act(async () => {
    host.root.unmount();
  });
});

describe("@ai-company/ui primitives", () => {
  it("exposes matching root and subpath exports in packages/ui/package.json", () => {
    expect(SubpathBrandMark).toBe(BrandMark);
    expect(SubpathButton).toBe(Button);
    expect(SubpathInput).toBe(Input);
    expect(typeof SubpathConfirmDialog).toBe("function");

    const pkg = JSON.parse(readFileSync(join(ROOT_DIR, "packages/ui/package.json"), "utf8")) as {
      exports: Record<string, string>;
    };
    for (const key of [
      ".",
      "./AlertBanner",
      "./Badge",
      "./BrandMark",
      "./Button",
      "./Card",
      "./ConfirmDialog",
      "./EmptyState",
      "./Input",
      "./PageHeader",
      "./Select",
      "./Tabs",
      "./Textarea",
      "./theme",
    ]) {
      expect(pkg.exports[key], `missing export ${key}`).toBeTruthy();
      expect(existsSync(join(ROOT_DIR, "packages/ui", pkg.exports[key]!))).toBe(true);
    }
  });

  it("renders Button defaults, variants, touch-friendly sizes, loading state, refs, and style merging", async () => {
    const onClick = vi.fn();
    const ref = createRef<HTMLButtonElement>();
    await renderEl(
      <Button
        ref={ref}
        className="custom-btn"
        style={{ letterSpacing: "0.02em" }}
        onClick={onClick}
      >
        Save
      </Button>,
    );

    const btn = byTag(host.container, "button")[0]!;
    expect(ref.current as unknown).toBe(btn);
    expect(btn.attributes.type).toBe("button");
    expect(btn.attributes["data-variant"]).toBe("secondary");
    expect(btn.attributes["data-size"]).toBe("md");
    expect(Number.parseInt(String(btn.style.minHeight), 10)).toBeGreaterThanOrEqual(40);
    expect(nodeClass(btn)).toContain("custom-btn");
    expect(btn.style.letterSpacing).toBe("0.02em");

    await clickNode(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    const variants: ButtonVariant[] = ["primary", "secondary", "ghost", "danger"];
    const sizes: ButtonSize[] = ["sm", "md", "lg"];
    await renderEl(
      <div>
        {variants.map((variant) => (
          <Button key={variant} variant={variant} type="submit">
            {variant}
          </Button>
        ))}
        {sizes.map((size) => (
          <Button key={size} size={size}>
            {size}
          </Button>
        ))}
        <Button loading onClick={onClick} data-testid="loading-btn">
          Working
        </Button>
      </div>,
    );

    for (const b of byTag(host.container, "button")) {
      expect(Number.parseInt(String(b.style.minHeight), 10)).toBeGreaterThanOrEqual(40);
    }
    const loadingBtn = byTestId(host.container, "loading-btn");
    expect(loadingBtn.attributes["aria-busy"]).toBe("true");
    expect(isDisabled(loadingBtn)).toBe(true);
    expect(byTag(loadingBtn, "svg")).toHaveLength(1);
  });

  it("renders Input, Textarea, and Select with aria-invalid, refs, and caller overrides", async () => {
    const inputRef = createRef<HTMLInputElement>();
    const textareaRef = createRef<HTMLTextAreaElement>();
    const selectRef = createRef<HTMLSelectElement>();

    await renderEl(
      <div>
        <Input ref={inputRef} invalid className="in-cls" style={{ maxWidth: "240px" }} />
        <Textarea ref={textareaRef} aria-invalid="grammar" disabled />
        <Select ref={selectRef} invalid defaultValue="a">
          <option value="a">Alpha</option>
          <option value="b">Beta</option>
        </Select>
      </div>,
    );

    const input = byTag(host.container, "input")[0]!;
    expect(inputRef.current as unknown).toBe(input);
    expect(input.attributes["aria-invalid"]).toBe("true");
    expect(input.style.border).toContain("var(--k-danger)");
    expect(Number.parseInt(String(input.style.minHeight), 10)).toBeGreaterThanOrEqual(40);
    expect(nodeClass(input)).toContain("in-cls");
    expect(input.style.maxWidth).toBe("240px");

    const textarea = byTag(host.container, "textarea")[0]!;
    expect(textareaRef.current as unknown).toBe(textarea);
    expect(textarea.attributes["aria-invalid"]).toBe("grammar");
    expect(isDisabled(textarea)).toBe(true);
    expect(textarea.style.border).toContain("var(--k-danger)");
    expect(Number.parseInt(String(textarea.style.minHeight), 10)).toBeGreaterThanOrEqual(80);

    const select = byTag(host.container, "select")[0]!;
    expect(selectRef.current as unknown).toBe(select);
    expect(select.attributes["aria-invalid"]).toBe("true");
    expect(Number.parseInt(String(select.style.minHeight), 10)).toBeGreaterThanOrEqual(40);
  });

  it("renders Card variants and Badge tones with token-backed styles", async () => {
    const cardVariants: CardVariant[] = ["default", "elevated", "outlined", "subtle"];
    const tones: BadgeTone[] = [
      "neutral",
      "accent",
      "violet",
      "cyan",
      "info",
      "success",
      "warning",
      "danger",
    ];
    await renderEl(
      <div>
        {cardVariants.map((variant) => (
          <Card key={variant} variant={variant} padding="lg" data-testid={`card-${variant}`}>
            {variant}
          </Card>
        ))}
        {tones.map((tone) => (
          <Badge key={tone} tone={tone} data-testid={`badge-${tone}`}>
            {tone}
          </Badge>
        ))}
      </div>,
    );

    for (const variant of cardVariants) {
      const card = byTestId(host.container, `card-${variant}`);
      expect(card.attributes["data-variant"]).toBe(variant);
      expect(card.style.padding).toBe("24px");
    }
    for (const tone of tones) {
      const badge = byTestId(host.container, `badge-${tone}`);
      expect(badge.attributes["data-tone"]).toBe(tone);
      expect(badge.text()).toBe(tone);
    }
  });

  it("renders accessible Tabs with roving tabindex, click, and keyboard navigation skipping disabled tabs", async () => {
    const onChange = vi.fn();
    const items = [
      { id: "overview", label: "Overview", panelId: "panel-overview" },
      { id: "locked", label: "Locked", disabled: true },
      { id: "members", label: "Members", badge: "3", panelId: "panel-members" },
    ] as const;

    await renderEl(
      <Tabs items={items} value="overview" onChange={onChange} label="Workspace sections" />,
    );

    const tablist = host.container.all().find((n) => n.attributes.role === "tablist")!;
    expect(tablist.attributes["aria-label"]).toBe("Workspace sections");
    expect(tablist.attributes["aria-orientation"]).toBe("horizontal");

    const tabs = host.container.all().filter((n) => n.attributes.role === "tab");
    expect(tabs).toHaveLength(3);
    expect(tabs[0]!.attributes["aria-selected"]).toBe("true");
    expect(tabs[0]!.attributes["aria-controls"]).toBe("panel-overview");
    expect(nodeTabIndex(tabs[0]!)).toBe(0);
    expect(isDisabled(tabs[1]!)).toBe(true);
    expect(nodeTabIndex(tabs[1]!)).toBe(-1);
    expect(tabs[2]!.attributes["aria-selected"]).toBe("false");
    expect(nodeTabIndex(tabs[2]!)).toBe(-1);

    const focusSpy = vi.spyOn(tabs[2] as unknown as { focus: () => void }, "focus");
    await keyDownNode(tabs[0]!, "ArrowRight");
    expect(onChange).toHaveBeenLastCalledWith("members");
    expect(focusSpy).toHaveBeenCalledTimes(1);

    await keyDownNode(tabs[0]!, "ArrowLeft");
    expect(onChange).toHaveBeenLastCalledWith("members");

    // Re-render with updated controlled value before pressing Home.
    await renderEl(
      <Tabs items={items} value="members" onChange={onChange} label="Workspace sections" />,
    );
    const updatedTabs = host.container.all().filter((n) => n.attributes.role === "tab");
    expect(updatedTabs[2]!.attributes["aria-selected"]).toBe("true");
    expect(nodeTabIndex(updatedTabs[2]!)).toBe(0);

    await keyDownNode(updatedTabs[2]!, "Home");
    expect(onChange).toHaveBeenLastCalledWith("overview");

    // Clicking a disabled tab does not invoke onChange.
    await clickNode(updatedTabs[1]!);
    expect(onChange).toHaveBeenCalledTimes(3);

    // Fallback: if value points to a disabled tab, the first enabled tab stays focusable.
    await renderEl(
      <Tabs items={items} value="locked" onChange={onChange} orientation="vertical" />,
    );
    const verticalTabs = host.container.all().filter((n) => n.attributes.role === "tab");
    expect(nodeTabIndex(verticalTabs[0]!)).toBe(0);
    await keyDownNode(verticalTabs[0]!, "ArrowDown");
    expect(onChange).toHaveBeenLastCalledWith("members");
  });

  it("renders PageHeader, AlertBanner (status/alert roles + dismiss), and EmptyState", async () => {
    const onDismiss = vi.fn();
    await renderEl(
      <div>
        <PageHeader
          eyebrow="Workspace"
          title="Settings"
          description="Manage workspace controls."
          headingLevel={2}
          actions={<Button variant="primary">Create</Button>}
        />
        <AlertBanner tone="info" title="Heads up" data-testid="banner-info">
          Sync complete.
        </AlertBanner>
        <AlertBanner
          tone="danger"
          title="Action required"
          onDismiss={onDismiss}
          data-testid="banner-danger"
        >
          Token expired.
        </AlertBanner>
        <EmptyState
          title="No rooms yet"
          description="Start a room to coordinate agents."
          action={<Button>New room</Button>}
        />
      </div>,
    );

    expect(byTag(host.container, "header")).toHaveLength(1);
    expect(byTag(host.container, "h2")[0]!.text()).toBe("Settings");

    const info = byTestId(host.container, "banner-info");
    expect(info.attributes.role).toBe("status");
    expect(info.attributes["aria-live"]).toBe("polite");

    const danger = byTestId(host.container, "banner-danger");
    expect(danger.attributes.role).toBe("alert");
    expect(danger.attributes["aria-live"]).toBe("assertive");
    const dismissBtn = danger
      .all()
      .find((n) => n.tagName === "button" && n.attributes["aria-label"] === "Dismiss")!;
    expect(Number.parseInt(String(dismissBtn.style.minHeight), 10)).toBeGreaterThanOrEqual(40);
    await clickNode(dismissBtn);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    expect(host.container.text()).toContain("No rooms yet");
    expect(host.container.text()).toContain("New room");
  });

  it("supports accessible default and decorative modes on BrandMark and deduplicates KumiroLogoMark", async () => {
    await renderEl(
      <div>
        <BrandMark size={32} />
        <BrandMark size={20} decorative className="shrink-0" />
        <KumiroLogoMark size={40} />
      </div>,
    );

    const svgs = byTag(host.container, "svg");
    expect(svgs).toHaveLength(3);

    expect(svgs[0]!.attributes.width).toBe("32");
    expect(svgs[0]!.attributes.role).toBe("img");
    expect(svgs[0]!.attributes["aria-label"]).toBe("Kumiro");
    expect(svgs[0]!.attributes["aria-hidden"]).toBeUndefined();

    expect(svgs[1]!.attributes.width).toBe("20");
    expect(svgs[1]!.attributes["aria-hidden"]).toBe("true");
    expect(svgs[1]!.attributes.role).toBeUndefined();
    expect(svgs[1]!.attributes["aria-label"]).toBeUndefined();
    expect(nodeClass(svgs[1]!)).toContain("shrink-0");

    expect(svgs[2]!.attributes.width).toBe("40");
    expect(svgs[2]!.attributes["aria-hidden"]).toBe("true");
    expect(svgs[2]!.attributes.role).toBeUndefined();
    expect(nodeClass(svgs[2]!)).toContain("shrink-0");

    const brandSrc = readFileSync(join(ROOT_DIR, "apps/web/src/shared/brand.tsx"), "utf8");
    expect(brandSrc).toContain("@ai-company/ui/BrandMark");
    expect(brandSrc).not.toContain("M41 15H49");
  });
});

describe("T025 hygiene, API helpers, and brand tokens", () => {
  it("contains zero hardcoded color literals in packages/ui/src", () => {
    const uiSrcDir = join(ROOT_DIR, "packages/ui/src");
    const colorRe = /#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|\b(?:rgba?|hsla?)\s*\(/;
    for (const file of readdirSync(uiSrcDir)) {
      if (!/\.(?:ts|tsx)$/.test(file)) continue;
      const src = readFileSync(join(uiSrcDir, file), "utf8");
      expect(src, file).not.toMatch(colorRe);
    }
  });

  it("delegates all 7 API isFeatureDisabled* helpers to apps/web/src/api/errors.ts", () => {
    const helpers = [
      isW2FeatureDisabledError,
      isW3FeatureDisabledError,
      isW4FeatureDisabledError,
      isW4FeatureDisabledAlias,
      isW5FeatureDisabledError,
      isW5FeatureDisabledAlias,
      isW7FeatureDisabledError,
      isV9FeatureDisabledError,
      isV10FeatureDisabledError,
    ];
    for (const fn of helpers) {
      expect(fn).toBe(isFeatureDisabledError);
      expect(fn(new ApiError(404, "FEATURE_DISABLED", "off"))).toBe(true);
      expect(fn(new ApiError(403, "FEATURE_DISABLED", "denied"))).toBe(false);
      expect(fn(new ApiError(404, "NOT_FOUND", "missing"))).toBe(false);
      expect(fn(new Error("boom"))).toBe(false);
      expect(fn(null)).toBe(false);
    }
  });

  it("removes --k-coral* aliases, softens light --k-border-strong in sync with tokens.ts, and deletes dead hero/lottie files", () => {
    const tokensCss = readFileSync(join(ROOT_DIR, "packages/brand/src/tokens.css"), "utf8");
    expect(tokensCss).not.toContain("--k-coral");
    expect(tokensCss).toContain("--k-border-strong: #7e8da1;");
    expect(tokensCss).toContain("--k-border-soft: #cbd5e1;");
    expect(themes.light.borderStrong).toBe("#7E8DA1");

    const tokensTs = readFileSync(join(ROOT_DIR, "packages/brand/src/tokens.ts"), "utf8");
    expect(tokensTs).not.toContain("coral");
    expect(existsSync(join(ROOT_DIR, "apps/web/src/v7/studio.css"))).toBe(false);

    for (const dead of [
      "apps/web/src/landing/Hero3D.tsx",
      "apps/web/src/landing/HeroPoster.tsx",
      "apps/web/src/landing/HeroScene.tsx",
      "apps/web/src/shared/motion/lottie-light.d.ts",
    ]) {
      expect(existsSync(join(ROOT_DIR, dead)), `${dead} should be deleted`).toBe(false);
    }
    const motionAssets = readdirSync(join(ROOT_DIR, "apps/web/src/shared/motion/assets"));
    expect(motionAssets.filter((f) => f.endsWith(".json"))).toEqual([]);
  });
});
