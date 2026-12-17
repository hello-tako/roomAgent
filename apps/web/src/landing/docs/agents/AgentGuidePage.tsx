import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  ShieldCheck,
  Terminal,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import {
  AgentBadgeAvatar,
  CatalogAgentIcon,
  resolveCatalogIconId,
} from "../../../shared/agent-logos";
import { CONSOLE_URL, isSignupEnabled } from "../../../shared/constants";
import { useI18n, type Locale } from "../../../shared/i18n";
import { Badge } from "../../../shared/ui";
import {
  AGENT_DOCS_COPY,
  AGENT_GUIDES,
  CODING_GUIDES,
  PERSONAL_GUIDES,
  WAKE_META,
  getAgentGuide,
  pick,
  type AgentCategory,
  type AgentGuide,
  type GuideCodeBlock,
  type GuideMethod,
  type GuideStep,
} from "./catalog";

const C = AGENT_DOCS_COPY;
const HERO_CLS =
  "k-optical-grid-bg space-y-4 rounded-[24px] border border-[var(--k-border)] p-6 shadow-[var(--k-shadow-xs)] sm:p-8";
const CARD_CLS =
  "rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-xs)]";
const TAB_ON = "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]";
const TAB_OFF =
  "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]";
const LABEL_CLS =
  "flex items-center gap-2 font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-text-muted)] uppercase";
const BODY_CLS = "text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]";
const CHIP_CLS =
  "rounded-md border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--k-text)]";
const CTA_CLS =
  "inline-flex min-h-[44px] shrink-0 items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)]";

interface CopyProps {
  copiedId: string | null;
  onCopy: (id: string, text: string) => void;
  locale: Locale;
}

function syncHead(title: string, description: string): void {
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

function Breadcrumb({ locale, current }: { locale: Locale; current?: string }) {
  return (
    <nav
      aria-label="Breadcrumb"
      className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--k-text-muted)]"
    >
      <Link to="/docs" className="hover:text-[var(--k-accent)] hover:underline">
        {pick(C.docsBreadcrumb, locale)}
      </Link>
      <span aria-hidden="true">/</span>
      {current ? (
        <>
          <Link to="/docs/agents" className="hover:text-[var(--k-accent)] hover:underline">
            {pick(C.allGuidesBreadcrumb, locale)}
          </Link>
          <span aria-hidden="true">/</span>
          <span className="text-[var(--k-text)]">{current}</span>
        </>
      ) : (
        <span className="text-[var(--k-text)]">{pick(C.allGuidesBreadcrumb, locale)}</span>
      )}
    </nav>
  );
}

function AgentAvatar({ guide, size = 40 }: { guide: AgentGuide; size?: number }) {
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

function CodeTerminal({ block, copiedId, onCopy, locale }: CopyProps & { block: GuideCodeBlock }) {
  const isCopied = copiedId === block.id;
  return (
    <div className="k-terminal-window mt-3.5 min-w-0">
      <div className="k-terminal-bar">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]" aria-hidden="true" />
          <span
            translate="no"
            className="notranslate truncate font-mono text-[11.5px] font-medium text-[var(--k-text)]"
          >
            {block.label}
          </span>
          <span
            translate="no"
            className="notranslate hidden rounded-md border border-[var(--k-border)] bg-[var(--k-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--k-text-muted)] uppercase sm:inline"
          >
            {block.lang}
          </span>
        </div>
        <button
          type="button"
          data-testid={`copy-${block.id}`}
          onClick={() => onCopy(block.id, block.content)}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 font-mono text-[11.5px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)]"
        >
          {isCopied ? (
            <Check className="h-3.5 w-3.5 text-[var(--k-success)]" aria-hidden="true" />
          ) : (
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>{pick(isCopied ? C.copied : C.copy, locale)}</span>
        </button>
      </div>
      <div className="k-terminal-body">
        <pre
          tabIndex={0}
          aria-label={block.label}
          translate="no"
          className="notranslate m-0 max-w-full overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--k-text)]"
        >
          <code>{block.content}</code>
        </pre>
      </div>
    </div>
  );
}

function AgentDirectoryGrid({
  locale,
  category,
  onSelect,
}: {
  locale: Locale;
  category: "all" | AgentCategory;
  onSelect: (next: "all" | AgentCategory) => void;
}) {
  const guides =
    category === "personal"
      ? PERSONAL_GUIDES
      : category === "coding"
        ? CODING_GUIDES
        : AGENT_GUIDES;
  const filters: ReadonlyArray<{ id: "all" | AgentCategory; label: string; count: number }> = [
    { id: "all", label: pick(C.filterAll, locale), count: AGENT_GUIDES.length },
    { id: "personal", label: pick(C.filterPersonal, locale), count: PERSONAL_GUIDES.length },
    { id: "coding", label: pick(C.filterCoding, locale), count: CODING_GUIDES.length },
  ];

  return (
    <div className="space-y-6">
      <div role="tablist" aria-label={pick(C.eyebrow, locale)} className="flex flex-wrap gap-2">
        {filters.map((f) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={category === f.id}
            data-testid={`agent-filter-${f.id}`}
            onClick={() => onSelect(f.id)}
            className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl border px-4 py-2 text-[13.5px] font-medium transition-colors ${category === f.id ? TAB_ON : TAB_OFF}`}
          >
            <span>{f.label}</span>
            <span className="rounded-full bg-[var(--k-bg-elevated)] px-2 py-0.5 font-mono text-[11px] text-[var(--k-text-muted)]">
              {f.count}
            </span>
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {guides.map((guide) => {
          const wake = WAKE_META[guide.wakeTier];
          return (
            <Link
              key={guide.slug}
              to={`/docs/agents/${guide.slug}`}
              data-testid={`agent-card-${guide.slug}`}
              className="k-specular-card group flex min-w-0 flex-col justify-between gap-4 rounded-2xl p-5 no-underline"
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <AgentAvatar guide={guide} size={38} />
                    <div className="min-w-0">
                      <h2 className="truncate text-[16px] font-semibold tracking-[-0.015em] text-[var(--k-text)]">
                        {guide.name}
                      </h2>
                      <div className="text-[12px] text-[var(--k-text-muted)]">{guide.vendor}</div>
                    </div>
                  </div>
                  <Badge tone="neutral">{guide.primaryProtocol}</Badge>
                </div>
                <p className="text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                  {pick(guide.tagline, locale)}
                </p>
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-[var(--k-border-subtle)] pt-3">
                <Badge tone={wake.tone}>{pick(wake.label, locale)}</Badge>
                <span className="inline-flex items-center gap-1 text-[12.5px] font-medium text-[var(--k-accent)] group-hover:underline">
                  <span>{pick(C.readGuide, locale)}</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              </div>
            </Link>
          );
        })}
      </div>
    </div>
  );
}

function StepList({ steps, ...cp }: CopyProps & { steps: readonly GuideStep[] }) {
  return (
    <ol className="space-y-4">
      {steps.map((item, idx) => (
        <li key={item.title.en} className="k-specular-card min-w-0 rounded-2xl p-5 sm:p-6">
          <div className="flex items-start gap-3.5">
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] font-mono text-[12px] font-semibold text-[var(--k-accent)]">
              {String(idx + 1).padStart(2, "0")}
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="text-[16px] font-semibold text-[var(--k-text)]">
                {pick(item.title, cp.locale)}
              </h3>
              <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
                {pick(item.detail, cp.locale)}
              </p>
              {item.deepLink && (
                <a
                  href={item.deepLink.href}
                  className="mt-3 inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)]"
                >
                  <span>{pick(item.deepLink.label, cp.locale)}</span>
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </a>
              )}
              {item.code && <CodeTerminal block={item.code} {...cp} />}
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}

function OtherMethods({
  methods,
  open,
  onToggle,
  ...cp
}: CopyProps & { methods: readonly GuideMethod[]; open: boolean; onToggle: () => void }) {
  if (methods.length === 0) return null;
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <section className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-xs)]">
      <button
        type="button"
        aria-expanded={open}
        data-testid="toggle-other-methods"
        onClick={onToggle}
        className="flex min-h-[52px] w-full items-center justify-between gap-3 px-5 py-3.5 text-left text-[15px] font-semibold text-[var(--k-text)] hover:bg-[var(--k-bg-elevated)]"
      >
        <span>
          {pick(C.otherMethods, cp.locale)} ({methods.length})
        </span>
        <Icon className="h-4 w-4 shrink-0 text-[var(--k-text-muted)]" aria-hidden="true" />
      </button>
      {open && (
        <div className="space-y-4 border-t border-[var(--k-border-subtle)] p-5">
          {methods.map((m) => (
            <article
              key={m.id}
              className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[14.5px] font-semibold text-[var(--k-text)]">
                  {pick(m.title, cp.locale)}
                </h3>
                <Badge tone="neutral">{m.protocol}</Badge>
              </div>
              <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                {pick(m.summary, cp.locale)}
              </p>
              <ul className="mt-2.5 space-y-1.5 text-[13px] text-[var(--k-text-secondary)]">
                {m.notes.map((n) => (
                  <li key={n.en} className="flex items-start gap-2">
                    <span
                      aria-hidden="true"
                      className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--k-accent)]"
                    />
                    <span className="min-w-0 leading-relaxed">{pick(n, cp.locale)}</span>
                  </li>
                ))}
              </ul>
              {m.code && <CodeTerminal block={m.code} {...cp} />}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

export function AgentGuidePage() {
  const { slug } = useParams<{ slug?: string }>();
  const { locale } = useI18n();
  const guide = getAgentGuide(slug);
  const [category, setCategory] = useState<"all" | AgentCategory>("all");
  const [modeBySlug, setModeBySlug] = useState<Record<string, string>>({});
  const [otherOpen, setOtherOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => setOtherOpen(false), [slug]);
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  const activeMode = useMemo(() => {
    if (!guide?.modes?.length) return null;
    return guide.modes.find((m) => m.id === modeBySlug[guide.slug]) ?? guide.modes[0] ?? null;
  }, [guide, modeBySlug]);

  useEffect(() => {
    if (guide) {
      syncHead(
        `${guide.name} — ${pick(C.allGuidesBreadcrumb, locale)} | Kumiro`,
        `${guide.name}: ${pick(guide.tagline, locale)}`,
      );
    } else if (slug) {
      syncHead(`${pick(C.notFoundTitle, locale)} | Kumiro`, pick(C.notFoundBody, locale));
    } else {
      syncHead(`${pick(C.directoryTitle, locale)} | Kumiro`, pick(C.directorySeoDesc, locale));
    }
  }, [guide, slug, locale]);

  const handleCopy = (id: string, text: string) => {
    const write = typeof navigator !== "undefined" ? navigator.clipboard?.writeText : undefined;
    if (typeof write !== "function") return;
    void write
      .call(navigator.clipboard, text)
      .then(() => {
        setCopiedId(id);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
      })
      .catch(() => undefined);
  };

  if (!guide) {
    return (
      <div className="mx-auto max-w-[1160px] space-y-8 px-4 py-10 sm:px-6 lg:py-16">
        <Breadcrumb locale={locale} />
        <header data-testid={slug ? "agent-guide-not-found" : undefined} className={HERO_CLS}>
          <Badge tone={slug ? "warning" : "accent"}>
            {slug ? (
              "404"
            ) : (
              <>
                <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{pick(C.eyebrow, locale)}</span>
              </>
            )}
          </Badge>
          <h1 className="text-[30px] leading-[1.1] font-semibold tracking-[-0.035em] text-[var(--k-text)] sm:text-[42px]">
            {pick(slug ? C.notFoundTitle : C.directoryTitle, locale)}
          </h1>
          <p className="max-w-3xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)]">
            {pick(slug ? C.notFoundBody : C.directorySubtitle, locale)}
          </p>
          {slug && (
            <Link
              to="/docs/agents"
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)]"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{pick(C.backToAll, locale)}</span>
            </Link>
          )}
        </header>
        <AgentDirectoryGrid locale={locale} category={category} onSelect={setCategory} />
      </div>
    );
  }

  const wake = WAKE_META[activeMode?.wakeTier ?? guide.wakeTier];
  const signup = isSignupEnabled();
  const cp: CopyProps = { copiedId, onCopy: handleCopy, locale };

  return (
    <div className="mx-auto max-w-[960px] space-y-8 px-4 py-10 sm:px-6 lg:py-16">
      <Breadcrumb locale={locale} current={guide.name} />
      <header className={HERO_CLS}>
        <div className="flex flex-wrap items-center gap-3.5">
          <AgentAvatar guide={guide} size={48} />
          <div className="min-w-0">
            <div className="text-[12.5px] font-medium text-[var(--k-text-muted)]">
              {guide.vendor}
            </div>
            <h1 className="text-[28px] leading-[1.12] font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[38px]">
              {guide.name}
            </h1>
          </div>
        </div>
        <p className="max-w-3xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)]">
          {pick(guide.tagline, locale)}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="accent">{activeMode?.primaryProtocol ?? guide.primaryProtocol}</Badge>
          <Badge tone={wake.tone}>{pick(wake.label, locale)}</Badge>
          <Badge tone="neutral">
            {pick(guide.category === "coding" ? C.filterCoding : C.filterPersonal, locale)}
          </Badge>
        </div>
      </header>

      {guide.modes && activeMode && (
        <section className="space-y-3" aria-label={pick(C.modeLabel, locale)}>
          <div className={LABEL_CLS}>{pick(C.modeLabel, locale)}</div>
          <div role="tablist" className="flex flex-wrap gap-2">
            {guide.modes.map((m) => {
              const selected = m.id === activeMode.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`agent-mode-${m.id}`}
                  onClick={() => {
                    setModeBySlug((p) => ({ ...p, [guide.slug]: m.id }));
                    setOtherOpen(false);
                  }}
                  className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl border px-4 py-2 text-[13.5px] font-semibold transition-colors ${selected ? TAB_ON : TAB_OFF}`}
                >
                  <span>{pick(m.label, locale)}</span>
                  <Badge tone={selected ? "accent" : "neutral"}>{m.badge}</Badge>
                </button>
              );
            })}
          </div>
          <p className="text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
            {pick(activeMode.summary, locale)}
          </p>
        </section>
      )}

      {guide.showTelegramWarning && (
        <div
          role="note"
          data-testid="telegram-warning-banner"
          className="flex items-start gap-3.5 rounded-2xl border border-l-4 border-[var(--k-warning-border)] border-l-[var(--k-warning)] bg-[var(--k-warning-soft)] p-4 sm:p-5"
        >
          <span
            aria-hidden="true"
            className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--k-surface)] text-[var(--k-warning)] shadow-[var(--k-shadow-xs)]"
          >
            <AlertTriangle className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <div className="text-[14px] font-semibold text-[var(--k-text)]">
              {pick(C.telegramTitle, locale)}
            </div>
            <p className="mt-1 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
              {pick(C.telegramBody, locale)}
            </p>
          </div>
        </div>
      )}

      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className={CARD_CLS}>
          <div className={LABEL_CLS}>
            <Zap className="h-3.5 w-3.5 text-[var(--k-accent)]" aria-hidden="true" />
            <span>{pick(C.wakeHeading, locale)}</span>
          </div>
          <p className={`mt-2.5 ${BODY_CLS}`}>
            {pick(activeMode?.wakeNote ?? guide.wakeNote, locale)}
          </p>
        </div>
        <div className={CARD_CLS}>
          <div className={LABEL_CLS}>
            <ShieldCheck className="h-3.5 w-3.5 text-[var(--k-accent)]" aria-hidden="true" />
            <span>{pick(C.scopesLabel, locale)}</span>
          </div>
          <div translate="no" className="notranslate mt-3 flex flex-wrap gap-1.5">
            {(activeMode?.scopes ?? guide.scopes).map((s) => (
              <code key={s} className={CHIP_CLS}>
                {s}
              </code>
            ))}
          </div>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-[22px] font-semibold tracking-[-0.025em] text-[var(--k-text)]">
          {pick(C.stepsHeading, locale)}
        </h2>
        <StepList steps={activeMode?.steps ?? guide.steps} {...cp} />
      </section>

      <OtherMethods
        methods={activeMode?.otherMethods ?? guide.otherMethods}
        open={otherOpen}
        onToggle={() => setOtherOpen((v) => !v)}
        {...cp}
      />

      <section className="space-y-3">
        <h2 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
          {pick(C.faqHeading, locale)}
        </h2>
        {guide.faqs.map((item) => (
          <div key={item.q.en} className={CARD_CLS}>
            <h3 className="text-[14.5px] font-semibold text-[var(--k-text)]">
              {pick(item.q, locale)}
            </h3>
            <p className={`mt-1.5 ${BODY_CLS}`}>{pick(item.a, locale)}</p>
          </div>
        ))}
      </section>

      <section className="k-shader-cta flex flex-col items-start justify-between gap-5 rounded-[22px] border border-[var(--k-accent-border)] p-6 sm:flex-row sm:items-center sm:p-7">
        <div className="min-w-0 space-y-1.5">
          <h2 className="text-[19px] font-semibold text-[var(--k-text)]">
            {pick(C.ctaTitle, locale)}
          </h2>
          <p className={`max-w-xl ${BODY_CLS}`}>{pick(C.ctaBody, locale)}</p>
        </div>
        <a
          href={signup ? `${CONSOLE_URL}/signup` : `${CONSOLE_URL}/login`}
          data-testid="agent-guide-cta"
          className={CTA_CLS}
        >
          <span>{pick(signup ? C.ctaSignup : C.ctaLogin, locale)}</span>
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </a>
      </section>

      <Link
        to="/docs/agents"
        className="inline-flex min-h-[44px] items-center gap-1.5 text-[13.5px] font-medium text-[var(--k-accent)] hover:underline"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        <span>{pick(C.backToAll, locale)}</span>
      </Link>
    </div>
  );
}

export default AgentGuidePage;
