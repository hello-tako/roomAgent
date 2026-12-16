import { AlertTriangle, BookOpen, Check, Copy, Search, Terminal, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { AgentBadgeAvatar, type AgentBrandId } from "../../shared/agent-logos";
import { useI18n } from "../../shared/i18n";
import {
  ConvergenceRoomIcon,
  GlassBoxThoughtIcon,
  OrchestratorNodeIcon,
  PackIcon,
  ProtocolMcpIcon,
  SequenceStreamIcon,
  ZeroTrustHitlIcon,
} from "../../shared/kumiro-icons";
import { Badge } from "../../shared/ui";
import { getW8Copy, type DocsCardItem, type DocsSectionCopy, type DocsSectionId } from "./w8-copy";

function itemMatches(item: DocsCardItem, q: string): boolean {
  if (!q) return true;
  const hay = [
    item.title,
    item.badge ?? "",
    item.summary,
    ...(item.bullets ?? []),
    item.code?.label ?? "",
    item.code?.code ?? "",
  ]
    .join("\n")
    .toLowerCase();
  return hay.includes(q);
}

function sectionMatchesHeader(sec: DocsSectionCopy, q: string): boolean {
  if (!q) return true;
  const hay = [
    sec.navLabel,
    sec.title,
    sec.intro,
    sec.callout?.title ?? "",
    sec.callout?.body ?? "",
    ...(sec.steps?.flatMap((s) => [s.title, s.detail]) ?? []),
  ]
    .join("\n")
    .toLowerCase();
  return hay.includes(q);
}

function SectionIcon({ id, size = 16 }: { id: DocsSectionId; size?: number }) {
  switch (id) {
    case "quickstarts":
      return <ProtocolMcpIcon size={size} />;
    case "concepts":
      return <ConvergenceRoomIcon size={size} />;
    case "api-sdks":
      return <SequenceStreamIcon size={size} />;
    case "packs":
      return <OrchestratorNodeIcon size={size} />;
    case "security":
      return <ZeroTrustHitlIcon size={size} />;
    case "faq":
    default:
      return <GlassBoxThoughtIcon size={size} />;
  }
}

function quickstartBrandForItem(itemId: string): AgentBrandId | null {
  switch (itemId) {
    case "qs-claude":
      return "claude";
    case "qs-gemini":
      return "gemini";
    case "qs-codex":
      return "codex";
    case "qs-cursor":
      return "cursor";
    case "qs-custom":
      return "mcp";
    default:
      return null;
  }
}

function packIdForItem(itemId: string): string | null {
  if (!itemId.startsWith("pack-")) return null;
  return itemId.slice("pack-".length);
}

export function W8DocsHubPage() {
  const { locale } = useI18n();
  const copy = getW8Copy(locale).docs;
  const [query, setQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [activeSectionId, setActiveSectionId] = useState<DocsSectionId>("quickstarts");
  const searchRef = useRef<HTMLInputElement>(null);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredSections = useMemo(() => {
    if (!normalizedQuery) return copy.sections;
    return copy.sections
      .map((sec) => {
        const headerHit = sectionMatchesHeader(sec, normalizedQuery);
        const matchingItems = sec.items.filter((item) => itemMatches(item, normalizedQuery));
        if (!headerHit && matchingItems.length === 0) return null;
        return {
          ...sec,
          items: matchingItems.length > 0 ? matchingItems : sec.items,
        };
      })
      .filter((sec): sec is DocsSectionCopy => sec !== null);
  }, [copy.sections, normalizedQuery]);

  const totalMatches = useMemo(
    () => filteredSections.reduce((sum, sec) => sum + sec.items.length, 0),
    [filteredSections],
  );

  // Slash key focuses docs search when not typing in another field
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) {
        return;
      }
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Scroll-spy active section highlight in sticky TOC rail
  useEffect(() => {
    if (typeof window === "undefined" || typeof IntersectionObserver === "undefined") return;
    const elements = copy.sections
      .map((s) => document.getElementById(s.id))
      .filter((el): el is HTMLElement => el !== null);
    if (elements.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setActiveSectionId(entry.target.id as DocsSectionId);
            break;
          }
        }
      },
      { rootMargin: "-96px 0px -65% 0px", threshold: 0.05 },
    );
    for (const el of elements) observer.observe(el);
    return () => observer.disconnect();
  }, [copy.sections, filteredSections]);

  const handleCopy = (id: string, text: string) => {
    try {
      void navigator.clipboard?.writeText(text);
    } catch {
      // Clipboard unavailable in restricted context.
    }
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((cur) => (cur === id ? null : cur));
    }, 1500);
  };

  return (
    <div className="overflow-x-clip">
      <div className="mx-auto max-w-[1220px] px-4 py-10 sm:px-6 lg:py-16">
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12 lg:gap-10">
          {/* Optical Sticky Left TOC Rail */}
          <aside className="hidden min-w-0 lg:col-span-3 lg:block">
            <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-xs)] lg:sticky lg:top-24">
              <div className="flex items-center gap-2 border-b border-[var(--k-border-subtle)] pb-3 font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-text-muted)] uppercase">
                <BookOpen className="h-3.5 w-3.5 text-[var(--k-accent)]" aria-hidden="true" />
                <span>{copy.onThisPage}</span>
              </div>
              <nav aria-label={copy.onThisPage} className="mt-3 flex flex-col gap-1">
                {copy.sections.map((sec, idx) => {
                  const isActive = activeSectionId === sec.id;
                  return (
                    <a
                      key={sec.id}
                      href={`#${sec.id}`}
                      onClick={() => setActiveSectionId(sec.id)}
                      className={`group inline-flex min-h-[44px] items-center gap-2.5 rounded-xl border px-3 py-2 text-[13.5px] font-medium transition-colors ${
                        isActive
                          ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                          : "border-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-bg-elevated)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      <span
                        className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md font-mono text-[10.5px] font-semibold ${
                          isActive
                            ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                            : "bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)] group-hover:text-[var(--k-accent)]"
                        }`}
                      >
                        {String(idx + 1).padStart(2, "0")}
                      </span>
                      <span className="truncate">{sec.navLabel.replace(/^\d+\.\s*/, "")}</span>
                    </a>
                  );
                })}
              </nav>
            </div>
          </aside>

          {/* Main Docs Content */}
          <div className="min-w-0 space-y-12 lg:col-span-9">
            {/* Optical Docs Header Card */}
            <header className="k-optical-grid-bg space-y-5 rounded-[24px] border border-[var(--k-border)] p-6 shadow-[var(--k-shadow-xs)] sm:p-8">
              <Badge tone="accent">
                <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{copy.eyebrow}</span>
              </Badge>
              <h1 className="text-[30px] leading-[1.1] font-semibold tracking-[-0.035em] text-[var(--k-text)] sm:text-[42px]">
                {copy.title}
              </h1>
              <p className="max-w-3xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)]">
                {copy.subtitle}
              </p>

              {/* High-Contrast Search Input with Keyboard Hint */}
              <div className="flex flex-col gap-3 pt-1 sm:flex-row sm:items-center">
                <div className="relative min-w-0 flex-1">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-accent)]"
                    aria-hidden="true"
                  />
                  <input
                    ref={searchRef}
                    data-testid="w8-docs-search"
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    aria-label={copy.searchLabel}
                    placeholder={copy.searchPlaceholder}
                    className="min-h-[46px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] py-2.5 pr-12 pl-10 text-[14px] text-[var(--k-text)] shadow-[var(--k-shadow-xs)] placeholder:text-[var(--k-text-muted)] focus:border-[var(--k-accent)] focus:outline-none"
                  />
                  {query ? (
                    <button
                      type="button"
                      onClick={() => setQuery("")}
                      aria-label={copy.clearSearch}
                      className="absolute top-1/2 right-1 inline-flex min-h-[44px] min-w-[44px] -translate-y-1/2 items-center justify-center rounded-lg text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </button>
                  ) : (
                    <kbd
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 right-3 hidden -translate-y-1/2 rounded-md border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--k-text-muted)] sm:inline-flex"
                    >
                      /
                    </kbd>
                  )}
                </div>
                {normalizedQuery && (
                  <div className="shrink-0 rounded-full border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-1.5 font-mono text-[12px] font-medium text-[var(--k-accent)]">
                    {totalMatches} {copy.matchesLabel}
                  </div>
                )}
              </div>

              {/* Mobile Section Jump Nav */}
              <nav
                aria-label={`${copy.onThisPage} mobile`}
                className="flex flex-wrap gap-2 lg:hidden"
              >
                {copy.sections.map((sec) => (
                  <a
                    key={sec.id}
                    href={`#${sec.id}`}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 text-[12.5px] font-medium text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)]"
                  >
                    <span className="text-[var(--k-accent)]" aria-hidden="true">
                      <SectionIcon id={sec.id} size={14} />
                    </span>
                    <span>{sec.navLabel}</span>
                  </a>
                ))}
              </nav>
            </header>

            {filteredSections.length === 0 ? (
              <div className="k-specular-card rounded-2xl p-8 text-center">
                <h2 className="text-[18px] font-semibold text-[var(--k-text)]">
                  {copy.noResultsTitle}
                </h2>
                <p className="mt-2 text-[14px] text-[var(--k-text-secondary)]">
                  {copy.noResultsBody}
                </p>
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="mt-5 inline-flex min-h-[44px] items-center rounded-xl bg-[var(--k-accent)] px-5 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)]"
                >
                  {copy.clearSearch}
                </button>
              </div>
            ) : (
              <div className="space-y-14">
                {filteredSections.map((sec) => {
                  const isPacksGrid = sec.id === "packs";
                  return (
                    <section
                      key={sec.id}
                      id={sec.id}
                      className="scroll-mt-24 space-y-6 border-t border-[var(--k-border)] pt-9 first:border-t-0 first:pt-0"
                    >
                      {/* Top-Accented Section Header */}
                      <div className="flex items-start gap-3.5">
                        <span
                          aria-hidden="true"
                          className="mt-0.5 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                        >
                          <SectionIcon id={sec.id} size={18} />
                        </span>
                        <div className="min-w-0">
                          <div className="font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
                            {sec.eyebrow}
                          </div>
                          <h2 className="mt-1 text-[24px] font-semibold tracking-[-0.025em] text-[var(--k-text)] sm:text-[28px]">
                            {sec.title}
                          </h2>
                          <p className="mt-2 text-[14.5px] leading-relaxed text-[var(--k-text-secondary)]">
                            {sec.intro}
                          </p>
                        </div>
                      </div>

                      {/* Crisp 3-Step Quickstart Cards */}
                      {sec.steps && (
                        <ol className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                          {sec.steps.map((step) => (
                            <li key={step.num} className="k-specular-card min-w-0 rounded-2xl p-5">
                              <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] font-mono text-[11.5px] font-semibold text-[var(--k-accent)]">
                                {step.num}
                              </span>
                              <div className="mt-3 text-[15px] font-semibold text-[var(--k-text)]">
                                {step.title}
                              </div>
                              <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--k-text-muted)]">
                                {step.detail}
                              </p>
                            </li>
                          ))}
                        </ol>
                      )}

                      {/* Crisp Callout Card */}
                      {sec.callout && (
                        <div
                          className={`flex items-start gap-3.5 rounded-2xl border border-l-4 p-4 sm:p-5 ${
                            sec.callout.tone === "warning"
                              ? "border-[var(--k-warning-border)] border-l-[var(--k-warning)] bg-[var(--k-warning-soft)]"
                              : "border-[var(--k-info-border)] border-l-[var(--k-info)] bg-[var(--k-info-soft)]"
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--k-surface)] shadow-[var(--k-shadow-xs)] ${
                              sec.callout.tone === "warning"
                                ? "text-[var(--k-warning)]"
                                : "text-[var(--k-info)]"
                            }`}
                          >
                            <AlertTriangle className="h-4 w-4" />
                          </span>
                          <div className="min-w-0">
                            <div className="text-[14px] font-semibold text-[var(--k-text)]">
                              {sec.callout.title}
                            </div>
                            <p className="mt-1 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                              {sec.callout.body}
                            </p>
                          </div>
                        </div>
                      )}

                      {/* Documentation Cards & Code Terminal Windows */}
                      <div
                        className={`grid grid-cols-1 gap-4 ${isPacksGrid ? "md:grid-cols-2" : ""}`}
                      >
                        {sec.items.map((item) => {
                          const agentBrand = quickstartBrandForItem(item.id);
                          const packId = packIdForItem(item.id);
                          return (
                            <article
                              key={item.id}
                              className="k-specular-card min-w-0 rounded-2xl p-5 sm:p-6"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2.5">
                                <div className="flex min-w-0 items-center gap-3">
                                  {agentBrand && (
                                    <AgentBadgeAvatar brandId={agentBrand} size={32} />
                                  )}
                                  {packId && (
                                    <span
                                      aria-hidden="true"
                                      className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                                    >
                                      <PackIcon id={packId} size={18} />
                                    </span>
                                  )}
                                  <h3 className="min-w-0 text-[16.5px] font-semibold tracking-[-0.015em] text-[var(--k-text)]">
                                    {item.title}
                                  </h3>
                                </div>
                                {item.badge && <Badge tone="neutral">{item.badge}</Badge>}
                              </div>

                              <p className="mt-2.5 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
                                {item.summary}
                              </p>

                              {item.bullets && (
                                <ul className="mt-3.5 space-y-2 border-t border-[var(--k-border-subtle)] pt-3.5 text-[13.5px] text-[var(--k-text-secondary)]">
                                  {item.bullets.map((b) => (
                                    <li key={b} className="flex items-start gap-2.5">
                                      <span
                                        aria-hidden="true"
                                        className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--k-accent)]"
                                      />
                                      <span className="min-w-0 leading-relaxed break-words">
                                        {b}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              )}

                              {item.code && (
                                <div className="k-terminal-window mt-4 min-w-0">
                                  <div className="k-terminal-bar">
                                    <div className="flex min-w-0 items-center gap-2">
                                      <span
                                        aria-hidden="true"
                                        className="inline-flex items-center gap-1"
                                      >
                                        <span className="h-2 w-2 rounded-full bg-[var(--k-border-strong)]" />
                                        <span className="h-2 w-2 rounded-full bg-[var(--k-accent-border)]" />
                                        <span className="h-2 w-2 rounded-full bg-[var(--k-cyan-border)]" />
                                      </span>
                                      <span
                                        translate="no"
                                        className="notranslate inline-flex items-center gap-1.5 truncate font-mono text-[11.5px] font-medium text-[var(--k-text)]"
                                      >
                                        <Terminal
                                          className="h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]"
                                          aria-hidden="true"
                                        />
                                        <span>{item.code.label}</span>
                                      </span>
                                      <span
                                        translate="no"
                                        className="notranslate hidden rounded-md border border-[var(--k-border)] bg-[var(--k-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--k-text-muted)] uppercase sm:inline"
                                      >
                                        {item.code.langTag}
                                      </span>
                                    </div>

                                    <button
                                      type="button"
                                      onClick={() => handleCopy(item.code!.id, item.code!.code)}
                                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 font-mono text-[11.5px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)]"
                                    >
                                      {copiedId === item.code.id ? (
                                        <Check
                                          className="h-3.5 w-3.5 text-[var(--k-success)]"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                      )}
                                      <span>
                                        {copiedId === item.code.id
                                          ? copy.copiedLabel
                                          : copy.copyLabel}
                                      </span>
                                    </button>
                                  </div>

                                  <div className="k-terminal-body">
                                    <pre
                                      tabIndex={0}
                                      aria-label={item.code.label || item.title}
                                      translate="no"
                                      className="notranslate m-0 max-w-full overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--k-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
                                    >
                                      <code>{item.code.code}</code>
                                    </pre>
                                  </div>
                                </div>
                              )}
                            </article>
                          );
                        })}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default W8DocsHubPage;
