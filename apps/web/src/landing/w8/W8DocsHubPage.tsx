import { AlertTriangle, BookOpen, Check, Copy, Search, Terminal, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useI18n } from "../../shared/i18n";
import { Badge } from "../../shared/ui";
import { useLandingSeo } from "../seo";
import { getW8Copy, type DocsCardItem, type DocsSectionCopy } from "./w8-copy";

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

export function W8DocsHubPage() {
  const { locale } = useI18n();
  const copy = getW8Copy(locale).docs;
  const [query, setQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useLandingSeo({ pathname: "/docs", lang: locale });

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
      <div className="mx-auto max-w-[1200px] px-4 py-12 sm:px-6 lg:py-20">
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12 lg:gap-10">
          {/* Desktop Sidebar */}
          <aside className="hidden min-w-0 lg:col-span-3 lg:block">
            <div className="lg:sticky lg:top-24">
              <div className="font-mono text-[11px] tracking-[0.12em] text-[var(--k-text-muted)] uppercase">
                {copy.onThisPage}
              </div>
              <nav aria-label={copy.onThisPage} className="mt-3 flex flex-col gap-1">
                {copy.sections.map((sec) => (
                  <a
                    key={sec.id}
                    href={`#${sec.id}`}
                    className="inline-flex min-h-[44px] items-center rounded-xl px-3 py-2 text-[13.5px] text-[var(--k-text-secondary)] transition-colors hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                  >
                    {sec.navLabel}
                  </a>
                ))}
              </nav>
            </div>
          </aside>

          {/* Main Docs Content */}
          <div className="min-w-0 space-y-10 lg:col-span-9">
            <header className="space-y-5">
              <Badge tone="accent">
                <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{copy.eyebrow}</span>
              </Badge>
              <h1 className="text-[32px] leading-[1.12] font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[44px]">
                {copy.title}
              </h1>
              <p className="max-w-3xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)]">
                {copy.subtitle}
              </p>

              {/* Search Bar */}
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <div className="relative min-w-0 flex-1">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-text-muted)]"
                    aria-hidden="true"
                  />
                  <input
                    data-testid="w8-docs-search"
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    aria-label={copy.searchLabel}
                    placeholder={copy.searchPlaceholder}
                    className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] py-2.5 pr-11 pl-10 text-[14px] text-[var(--k-text)] placeholder:text-[var(--k-text-muted)] focus:border-[var(--k-accent)] focus:outline-none"
                  />
                  {query && (
                    <button
                      type="button"
                      onClick={() => setQuery("")}
                      aria-label={copy.clearSearch}
                      className="absolute top-1/2 right-1 inline-flex min-h-[44px] min-w-[44px] -translate-y-1/2 items-center justify-center rounded-lg text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </button>
                  )}
                </div>
                {normalizedQuery && (
                  <div className="shrink-0 font-mono text-[12px] text-[var(--k-text-muted)]">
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
                    className="inline-flex min-h-[44px] items-center rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 text-[12.5px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
                  >
                    {sec.navLabel}
                  </a>
                ))}
              </nav>
            </header>

            {filteredSections.length === 0 ? (
              <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-6 text-center sm:p-8">
                <h2 className="text-[18px] font-semibold text-[var(--k-text)]">
                  {copy.noResultsTitle}
                </h2>
                <p className="mt-2 text-[14px] text-[var(--k-text-secondary)]">
                  {copy.noResultsBody}
                </p>
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="mt-4 inline-flex min-h-[44px] items-center rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)]"
                >
                  {copy.clearSearch}
                </button>
              </div>
            ) : (
              <div className="space-y-12">
                {filteredSections.map((sec) => (
                  <section
                    key={sec.id}
                    id={sec.id}
                    className="scroll-mt-24 space-y-5 border-t border-[var(--k-border)] pt-8 first:border-t-0 first:pt-0"
                  >
                    <div>
                      <div className="font-mono text-[11px] tracking-[0.12em] text-[var(--k-accent)] uppercase">
                        {sec.eyebrow}
                      </div>
                      <h2 className="mt-1.5 text-[24px] font-semibold tracking-[-0.02em] text-[var(--k-text)] sm:text-[28px]">
                        {sec.title}
                      </h2>
                      <p className="mt-2 text-[14.5px] leading-relaxed text-[var(--k-text-secondary)]">
                        {sec.intro}
                      </p>
                    </div>

                    {sec.steps && (
                      <ol className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                        {sec.steps.map((step) => (
                          <li
                            key={step.num}
                            className="min-w-0 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4"
                          >
                            <div className="font-mono text-[11.5px] font-semibold text-[var(--k-accent)]">
                              {step.num}
                            </div>
                            <div className="mt-1 text-[14.5px] font-semibold text-[var(--k-text)]">
                              {step.title}
                            </div>
                            <p className="mt-1 text-[13px] leading-relaxed text-[var(--k-text-muted)]">
                              {step.detail}
                            </p>
                          </li>
                        ))}
                      </ol>
                    )}

                    {sec.callout && (
                      <div className="flex items-start gap-3 rounded-2xl border border-[#fbbf2444] bg-[var(--k-warning-soft)] p-4">
                        <AlertTriangle
                          className="mt-0.5 h-5 w-5 shrink-0 text-[var(--k-warning)]"
                          aria-hidden="true"
                        />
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

                    <div className="grid grid-cols-1 gap-4">
                      {sec.items.map((item) => (
                        <article
                          key={item.id}
                          className="min-w-0 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="text-[16.5px] font-semibold text-[var(--k-text)]">
                              {item.title}
                            </h3>
                            {item.badge && <Badge tone="neutral">{item.badge}</Badge>}
                          </div>
                          <p className="mt-2 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
                            {item.summary}
                          </p>
                          {item.bullets && (
                            <ul className="mt-3 space-y-1.5 text-[13.5px] text-[var(--k-text-secondary)]">
                              {item.bullets.map((b) => (
                                <li key={b} className="flex items-start gap-2">
                                  <span
                                    aria-hidden="true"
                                    className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--k-accent)]"
                                  />
                                  <span className="min-w-0 break-words">{b}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                          {item.code && (
                            <div className="mt-4 min-w-0 rounded-xl border border-[var(--k-border-strong)] bg-[#05060a] p-4">
                              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                                <span
                                  translate="no"
                                  className="notranslate inline-flex items-center gap-2 font-mono text-[11.5px] text-[var(--k-text-muted)]"
                                >
                                  <Terminal
                                    className="h-3.5 w-3.5 text-[var(--k-accent)]"
                                    aria-hidden="true"
                                  />
                                  {item.code.label}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleCopy(item.code!.id, item.code!.code)}
                                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-[var(--k-border)] px-3 py-1.5 font-mono text-[11.5px] text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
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
                                    {copiedId === item.code.id ? copy.copiedLabel : copy.copyLabel}
                                  </span>
                                </button>
                              </div>
                              <pre
                                translate="no"
                                className="notranslate m-0 max-w-full overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--k-accent)]"
                              >
                                <code>{item.code.code}</code>
                              </pre>
                            </div>
                          )}
                        </article>
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default W8DocsHubPage;
