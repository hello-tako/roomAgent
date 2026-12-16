import { Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { BRAND_URLS } from "../../shared/constants";
import { useI18n } from "../../shared/i18n";
import { SequenceStreamIcon } from "../../shared/kumiro-icons";
import { Badge } from "../../shared/ui";
import { getW8Copy, type ChangelogCategory, type ChangelogEntryItem } from "./w8-copy";

type EntryCategory = Exclude<ChangelogCategory, "all">;

function normalizeCategory(raw: unknown): EntryCategory {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (val === "feature" || val === "improvement" || val === "reliability" || val === "docs") {
    return val;
  }
  if (val === "feat" || val === "new") return "feature";
  if (val === "fix" || val === "security") return "reliability";
  return "improvement";
}

function categoryTone(cat: EntryCategory): "accent" | "violet" | "success" | "neutral" {
  switch (cat) {
    case "feature":
      return "accent";
    case "docs":
      return "violet";
    case "reliability":
      return "success";
    default:
      return "neutral";
  }
}

export function W8ChangelogPage() {
  const { locale } = useI18n();
  const copy = getW8Copy(locale).changelog;

  const [activeCategory, setActiveCategory] = useState<ChangelogCategory>("all");
  const [liveEntries, setLiveEntries] = useState<ChangelogEntryItem[] | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const staticBulletsByKey = new Map<string, string[]>();
    for (const staticEntry of copy.entries) {
      if (staticEntry.bullets.length > 0) {
        staticBulletsByKey.set(staticEntry.id, staticEntry.bullets);
        if (staticEntry.slug) {
          staticBulletsByKey.set(staticEntry.slug, staticEntry.bullets);
        }
      }
    }

    const load = async () => {
      try {
        const res = await fetch(`${BRAND_URLS.API_URL}/v1/changelog/public`, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!res.ok) return;
        const json = (await res.json()) as
          | Array<Record<string, unknown>>
          | { entries?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>> };
        const rawList = Array.isArray(json)
          ? json
          : Array.isArray(json.entries)
            ? json.entries
            : Array.isArray(json.items)
              ? json.items
              : [];
        if (rawList.length === 0) return;
        const normalized: ChangelogEntryItem[] = rawList.map((item, idx) => {
          const localizedTitle =
            (locale === "vi" && typeof item.title_vi === "string" && item.title_vi) ||
            (locale === "ja" && typeof item.title_ja === "string" && item.title_ja) ||
            (typeof item.title_en === "string" && item.title_en) ||
            (typeof item.title === "string" && item.title) ||
            "Release update";
          const localizedSummary =
            (locale === "vi" && typeof item.summary_vi === "string" && item.summary_vi) ||
            (locale === "ja" && typeof item.summary_ja === "string" && item.summary_ja) ||
            (typeof item.summary_en === "string" && item.summary_en) ||
            (typeof item.summary === "string" && item.summary) ||
            "";
          const rawDate =
            typeof item.published_at === "string"
              ? item.published_at.slice(0, 10)
              : typeof item.date === "string"
                ? item.date
                : "2026-12-15";
          const entryId = typeof item.id === "string" ? item.id : `entry-${idx}`;
          const entrySlug = typeof item.slug === "string" ? item.slug : entryId;
          const rawBullets = Array.isArray(item.bullets)
            ? item.bullets.filter((b): b is string => typeof b === "string" && b.trim().length > 0)
            : [];
          const bullets =
            rawBullets.length > 0
              ? rawBullets
              : (staticBulletsByKey.get(entryId) ?? staticBulletsByKey.get(entrySlug) ?? []);

          return {
            id: entryId,
            slug: entrySlug,
            version:
              typeof item.version_tag === "string"
                ? item.version_tag
                : typeof item.version === "string"
                  ? item.version
                  : `v0.${rawList.length - idx}.0`,
            date: rawDate,
            category: normalizeCategory(item.category),
            title: localizedTitle,
            summary: localizedSummary,
            bullets,
          };
        });
        setLiveEntries(normalized);
      } catch {
        // Fallback silently to curated static changelog entries.
      }
    };
    void load();
    return () => controller.abort();
  }, [copy.entries, locale]);

  const entries = liveEntries ?? copy.entries;
  const isLive = liveEntries !== null;

  const filteredEntries = useMemo(() => {
    if (activeCategory === "all") return entries;
    return entries.filter((entry) => entry.category === activeCategory);
  }, [activeCategory, entries]);

  const categoryCounts = useMemo(() => {
    const counts: Record<ChangelogCategory, number> = {
      all: entries.length,
      feature: 0,
      improvement: 0,
      reliability: 0,
      docs: 0,
    };
    for (const entry of entries) {
      counts[entry.category] += 1;
    }
    return counts;
  }, [entries]);

  const categoryLabelMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const f of copy.filters) map[f.id] = f.label;
    return map;
  }, [copy.filters]);

  return (
    <div className="overflow-x-clip">
      {/* Optical Release Header Band */}
      <section className="k-optical-band">
        <div className="mx-auto max-w-[940px] px-4 py-12 sm:px-6 lg:py-16">
          <header className="space-y-4">
            <div className="flex flex-wrap items-center gap-2.5">
              <Badge tone="violet">
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{copy.eyebrow}</span>
              </Badge>
              <Badge tone={isLive ? "accent" : "neutral"}>
                <SequenceStreamIcon size={13} />
                <span>{isLive ? copy.sourceLiveLabel : copy.sourceFallbackLabel}</span>
              </Badge>
            </div>

            <h1 className="text-[32px] leading-[1.1] font-semibold tracking-[-0.035em] text-[var(--k-text)] sm:text-[44px]">
              {copy.title}
            </h1>
            <p className="max-w-2xl text-[15px] leading-relaxed text-[var(--k-text-secondary)]">
              {copy.subtitle}
            </p>

            {/* Crisp Category Filter Pills */}
            <div role="group" aria-label={copy.eyebrow} className="flex flex-wrap gap-2 pt-2">
              {copy.filters.map((filter) => {
                const active = activeCategory === filter.id;
                const count = categoryCounts[filter.id];
                return (
                  <button
                    key={filter.id}
                    type="button"
                    data-testid={`changelog-filter-${filter.id}`}
                    aria-pressed={active}
                    onClick={() => setActiveCategory(filter.id)}
                    className={`inline-flex min-h-[44px] items-center gap-2 rounded-full border px-4 py-2 text-[13px] font-medium transition-colors ${
                      active
                        ? "border-[var(--k-accent)] bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]"
                        : "border-[var(--k-border-strong)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
                    }`}
                  >
                    <span>{filter.label}</span>
                    <span
                      className={`rounded-full px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums ${
                        active
                          ? "bg-[var(--k-accent-hover)] text-[var(--k-accent-fg)]"
                          : "bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)]"
                      }`}
                    >
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>
          </header>
        </div>
      </section>

      <div className="mx-auto max-w-[940px] px-4 py-10 sm:px-6 lg:py-14">
        {filteredEntries.length === 0 ? (
          <div className="k-specular-card rounded-2xl p-6 text-[14px] text-[var(--k-text-secondary)]">
            {copy.emptyFilterText}
          </div>
        ) : (
          <div className="k-timeline-rail space-y-6 pl-6 sm:pl-8">
            {filteredEntries.map((entry) => (
              <article
                key={entry.id}
                className="k-specular-card relative min-w-0 rounded-2xl p-5 sm:p-6"
              >
                {/* Cobalt Optical Timeline Node Dot */}
                <span
                  aria-hidden="true"
                  className="absolute top-7 -left-[30px] h-3 w-3 rounded-full bg-[var(--k-accent)] ring-4 ring-[var(--k-bg)] sm:-left-[38px]"
                />

                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      translate="no"
                      className="notranslate rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-2.5 py-0.5 font-mono text-[12.5px] font-semibold text-[var(--k-accent)]"
                    >
                      {entry.version}
                    </span>
                    <Badge tone={categoryTone(entry.category)}>
                      {categoryLabelMap[entry.category] ?? entry.category}
                    </Badge>
                  </div>
                  <span className="rounded-md bg-[var(--k-bg-elevated)] px-2.5 py-1 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                    {entry.date}
                  </span>
                </div>

                <h2 className="mt-3 text-[19px] font-semibold tracking-[-0.02em] text-[var(--k-text)] sm:text-[21px]">
                  {entry.title}
                </h2>
                {entry.summary && (
                  <p className="mt-2 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
                    {entry.summary}
                  </p>
                )}

                {entry.bullets.length > 0 && (
                  <ul className="mt-4 space-y-2.5 border-t border-[var(--k-border-subtle)] pt-4 text-[13.5px] text-[var(--k-text-secondary)]">
                    {entry.bullets.map((b) => (
                      <li key={b} className="flex items-start gap-2.5">
                        <span
                          aria-hidden="true"
                          className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--k-accent)]"
                        />
                        <span className="min-w-0 leading-relaxed break-words">{b}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default W8ChangelogPage;
