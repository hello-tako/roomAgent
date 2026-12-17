import { Link } from "react-router-dom";
import {
  AgentBadgeAvatar,
  CatalogAgentIcon,
  resolveCatalogIconId,
} from "../../../shared/agent-logos";
import type { Locale } from "../../../shared/i18n";
import { AGENT_DOCS_COPY, pick, type AgentGuide } from "./catalog";

export function syncHead(title: string, description: string): void {
  if (typeof document === "undefined") return;
  document.title = title;
  const head = document.head ?? null;
  const pairs: ReadonlyArray<readonly [string, string, string]> = [
    ["name", "description", description],
    ["property", "og:title", title],
    ["property", "og:description", description],
    ["name", "twitter:card", "summary_large_image"],
    ["name", "twitter:title", title],
    ["name", "twitter:description", description],
  ];
  for (const [attr, key, val] of pairs) {
    const sel = `meta[${attr}="${key}"]`;
    let el = head?.querySelector?.(sel) ?? document.querySelector?.(sel) ?? null;
    if (!el && typeof document.createElement === "function" && head?.appendChild) {
      el = document.createElement("meta");
      el.setAttribute(attr, key);
      head.appendChild(el);
    }
    el?.setAttribute("content", val);
  }
}

export function Breadcrumb({ locale, current }: { locale: Locale; current?: string }) {
  return (
    <nav
      aria-label="Breadcrumb"
      className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--k-text-muted)]"
    >
      <Link to="/docs" className="hover:text-[var(--k-accent)] hover:underline">
        {pick(AGENT_DOCS_COPY.docsBreadcrumb, locale)}
      </Link>
      <span aria-hidden="true">/</span>
      {current ? (
        <>
          <Link to="/docs/agents" className="hover:text-[var(--k-accent)] hover:underline">
            {pick(AGENT_DOCS_COPY.allGuidesBreadcrumb, locale)}
          </Link>
          <span aria-hidden="true">/</span>
          <span className="text-[var(--k-text)]">{current}</span>
        </>
      ) : (
        <span className="text-[var(--k-text)]">
          {pick(AGENT_DOCS_COPY.allGuidesBreadcrumb, locale)}
        </span>
      )}
    </nav>
  );
}

export function AgentAvatar({ guide, size = 40 }: { guide: AgentGuide; size?: number }) {
  const iconId = resolveCatalogIconId(guide.slug);
  const hasCatalogIcon = iconId !== "mcp" || guide.slug === "mcp";
  if (guide.brandId) {
    return (
      <AgentBadgeAvatar
        brandId={guide.brandId}
        iconId={hasCatalogIcon ? iconId : undefined}
        size={size}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        backgroundColor: guide.accentSoftVar,
        borderColor: `color-mix(in srgb, ${guide.accentVar} 28%, var(--k-border))`,
        color: guide.accentVar,
      }}
      className="inline-flex shrink-0 items-center justify-center rounded-[10px] border font-mono text-[15px] font-bold shadow-[var(--k-shadow-xs)]"
    >
      {hasCatalogIcon ? (
        <CatalogAgentIcon id={iconId} size={Math.round(size * 0.56)} />
      ) : (
        guide.monogram
      )}
    </span>
  );
}
