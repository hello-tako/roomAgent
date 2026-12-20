import { ArrowRight, CheckCircle2 } from "lucide-react";
import { useEffect } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { AGENT_BRAND_LIST, AgentBadgeAvatar } from "../shared/agent-logos";
import { BRAND_URLS, CONSOLE_URL } from "../shared/constants";
import { useI18n, type Locale } from "../shared/i18n";
import {
  PackIcon,
  ProtocolMcpIcon,
  SequenceStreamIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { Badge, navigateWithTransition } from "../shared/ui";

export const PERSONA_IDS = ["dev", "creator", "commerce", "research", "support", "agency"] as const;

export type PersonaId = (typeof PERSONA_IDS)[number];

const OG_LOCALE_BY_LOCALE: Record<Locale, string> = {
  en: "en_US",
  vi: "vi_VN",
  ja: "ja_JP",
};

const HREFLANG_CODES = ["en", "vi", "ja", "x-default"] as const;

function isPersonaId(value: string | undefined): value is PersonaId {
  return typeof value === "string" && (PERSONA_IDS as readonly string[]).includes(value);
}

function getHeadContainer(): (ParentNode & { appendChild?: (node: Node) => Node }) | null {
  if (typeof document === "undefined") return null;
  return document.head ?? null;
}

export function upsertMeta(attr: "name" | "property", key: string, content: string): void {
  if (typeof document === "undefined") return;
  const selector = `meta[${attr}="${key}"]`;
  const head = getHeadContainer();
  let el =
    (typeof head?.querySelector === "function"
      ? head.querySelector<HTMLMetaElement>(selector)
      : typeof document.querySelector === "function"
        ? document.querySelector<HTMLMetaElement>(selector)
        : null) ?? null;
  if (!el) {
    if (typeof document.createElement !== "function" || typeof head?.appendChild !== "function") {
      return;
    }
    el = document.createElement("meta");
    el.setAttribute(attr, key);
    head.appendChild(el);
  }
  el.setAttribute("content", content);
}

export function upsertLink(selector: string, attrs: Record<string, string>): void {
  if (typeof document === "undefined") return;
  const head = getHeadContainer();
  let el =
    (typeof head?.querySelector === "function"
      ? head.querySelector<HTMLLinkElement>(selector)
      : typeof document.querySelector === "function"
        ? document.querySelector<HTMLLinkElement>(selector)
        : null) ?? null;
  if (!el) {
    if (typeof document.createElement !== "function" || typeof head?.appendChild !== "function") {
      return;
    }
    el = document.createElement("link");
    head.appendChild(el);
  }
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v);
  }
}

export function syncPersonaSeoHead(options: {
  persona: PersonaId;
  fullTitle: string;
  summary: string;
  locale: Locale;
  siteUrl?: string;
}): void {
  if (typeof document === "undefined") return;
  const siteOrigin = (options.siteUrl ?? BRAND_URLS.SITE_URL).replace(/\/$/, "");
  const canonicalUrl = `${siteOrigin}/for/${options.persona}`;
  const ogImageUrl = `${siteOrigin}/brand/og-image.png`;
  const ogLocale = OG_LOCALE_BY_LOCALE[options.locale] ?? OG_LOCALE_BY_LOCALE.en;

  const head = getHeadContainer() as
    | (ParentNode & {
        appendChild?: (node: Node) => Node;
        removeChild?: (node: Node) => Node;
      })
    | null;
  if (typeof document.querySelectorAll === "function") {
    document.querySelectorAll("script[data-kumiro-seo]").forEach((node) => {
      if (typeof node.remove === "function") {
        node.remove();
      } else if (node.parentNode) {
        node.parentNode.removeChild(node);
      } else if (typeof head?.removeChild === "function") {
        head.removeChild(node);
      }
    });
  }

  document.title = options.fullTitle;
  upsertMeta("name", "description", options.summary);
  upsertLink('link[rel="canonical"]', { rel: "canonical", href: canonicalUrl });

  upsertMeta("property", "og:title", options.fullTitle);
  upsertMeta("property", "og:description", options.summary);
  upsertMeta("property", "og:url", canonicalUrl);
  upsertMeta("property", "og:type", "website");
  upsertMeta("property", "og:site_name", "Kumiro");
  upsertMeta("property", "og:image", ogImageUrl);
  upsertMeta("property", "og:locale", ogLocale);

  upsertMeta("name", "twitter:card", "summary_large_image");
  upsertMeta("name", "twitter:title", options.fullTitle);
  upsertMeta("name", "twitter:description", options.summary);
  upsertMeta("name", "twitter:image", ogImageUrl);

  for (const hreflang of HREFLANG_CODES) {
    upsertLink(`link[rel="alternate"][hreflang="${hreflang}"]`, {
      rel: "alternate",
      hreflang,
      href: canonicalUrl,
    });
  }
}

/**
 * Persona-specific landing pages mounted at `/for/:persona`.
 * Uses truthful workflow descriptions from i18n and official MCP agent metadata.
 */
export function W6PersonaRoute() {
  const { persona } = useParams<{ persona: string }>();
  const { locale, t } = useI18n();
  const navigate = useNavigate();

  const valid = isPersonaId(persona) ? persona : null;
  const pack = t.w6.personas;
  const active = valid ? pack[valid] : null;

  useEffect(() => {
    if (!active || !valid) return;
    syncPersonaSeoHead({
      persona: valid,
      fullTitle: `${pack.headingPrefix} ${active.title} · Kumiro`,
      summary: active.summary,
      locale,
    });
  }, [active, locale, pack.headingPrefix, valid]);

  if (!valid || !active) {
    return <Navigate to="/" replace />;
  }

  const go = (to: string) => navigateWithTransition(navigate, to);
  const previewAgents = AGENT_BRAND_LIST.slice(0, 4);

  return (
    <div className="overflow-x-clip">
      {/* Optical Persona Header Band */}
      <section className="k-optical-band">
        <div className="mx-auto max-w-[1160px] px-4 pt-10 pb-14 sm:px-6 sm:pt-12 sm:pb-18">
          {/* Refined Persona Pill Switcher */}
          <nav
            aria-label="Persona switcher"
            className="mb-10 flex flex-wrap items-center gap-2 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-2 shadow-[var(--k-shadow-xs)]"
          >
            {PERSONA_IDS.map((id) => {
              const isCurrent = id === valid;
              const entry = pack[id];
              return (
                <Link
                  key={id}
                  to={`/for/${id}`}
                  aria-current={isCurrent ? "page" : undefined}
                  className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl border px-3.5 py-2 text-[13px] font-medium transition-colors ${
                    isCurrent
                      ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                      : "border-transparent bg-transparent text-[var(--k-text-secondary)] hover:border-[var(--k-border)] hover:bg-[var(--k-bg-elevated)] hover:text-[var(--k-text)]"
                  }`}
                >
                  <PackIcon id={id} size={15} />
                  <span>{entry.title}</span>
                </Link>
              );
            })}
          </nav>

          {/* Asymmetric Hero + Illustrative Persona Control-Room Preview Strip */}
          <div className="grid grid-cols-1 items-center gap-10 lg:grid-cols-12">
            <div className="min-w-0 lg:col-span-7">
              <div className="flex flex-wrap items-center gap-3.5">
                <span
                  aria-hidden="true"
                  className="inline-flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                >
                  <PackIcon id={valid} size={26} />
                </span>
                <Badge tone="accent">
                  <ZeroTrustHitlIcon size={13} />
                  <span>
                    {locale === "vi"
                      ? "Gói giải pháp ngành"
                      : locale === "ja"
                        ? "業界別ソリューション"
                        : "Industry Solution"}
                  </span>
                </Badge>
              </div>

              <h1 className="mt-6 text-[32px] leading-[1.1] font-semibold tracking-[-0.04em] text-[var(--k-text)] sm:text-[48px]">
                <span className="block text-[17px] font-medium tracking-normal text-[var(--k-text-secondary)] sm:text-[19px]">
                  {pack.headingPrefix}
                </span>
                <span className="mt-1 block">{active.title}</span>
              </h1>

              <p className="mt-5 max-w-2xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)] sm:text-[17.5px]">
                {active.summary}
              </p>

              <div className="mt-8 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => go(`${CONSOLE_URL}/signup`)}
                  className="inline-flex min-h-[46px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-3 text-[14px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
                >
                  <span>{pack.ctaStart}</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </button>
                <Link
                  to="/pricing"
                  className="inline-flex min-h-[46px] items-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-5 py-3 text-[14px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)] hover:bg-[var(--k-bg-elevated)]"
                >
                  {pack.ctaPricing}
                </Link>
              </div>
            </div>

            {/* Persona Control-Room Preview Strip (built strictly from localized active.steps) */}
            <div className="min-w-0 lg:col-span-5">
              <div className="k-specular-featured rounded-[22px]">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-4 py-3">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                    >
                      <PackIcon id={valid} size={15} />
                    </span>
                    <span className="truncate text-[13px] font-semibold text-[var(--k-text)]">
                      {active.title}
                    </span>
                  </div>
                  <span
                    translate="no"
                    className="notranslate shrink-0 rounded-full border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-2.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--k-accent)]"
                  >
                    MCP · {valid.toUpperCase()}
                  </span>
                </div>

                <div className="p-4 sm:p-5">
                  <div className="mb-4 flex items-center justify-between gap-2 rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-bg)] px-3 py-2.5">
                    <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--k-text-muted)] uppercase">
                      {pack.workflowTitle}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {previewAgents.map((brand, idx) => (
                        <AgentBadgeAvatar
                          key={brand.id}
                          brandId={brand.id}
                          size={24}
                          status={idx < 2 ? "working" : "online"}
                        />
                      ))}
                    </div>
                  </div>

                  <ol className="space-y-2.5">
                    {active.steps.map((step, idx) => (
                      <li
                        key={`${valid}-preview-${idx + 1}`}
                        className="flex min-w-0 items-start gap-2.5 rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-surface-warm)] px-3 py-2.5"
                      >
                        <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--k-accent-soft)] font-mono text-[10.5px] font-semibold text-[var(--k-accent)]">
                          {String(idx + 1).padStart(2, "0")}
                        </span>
                        <span className="min-w-0 text-[12.5px] leading-snug text-[var(--k-text-secondary)]">
                          {step}
                        </span>
                      </li>
                    ))}
                  </ol>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <div className="mx-auto max-w-[1160px] px-4 py-12 sm:px-6 lg:py-16">
        {/* Numbered Workflow Cards */}
        <section
          aria-label={pack.workflowTitle}
          className="rounded-[24px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-5 sm:p-8"
        >
          <div className="flex items-center gap-2 font-mono text-[11.5px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
            <SequenceStreamIcon size={15} />
            <span>{pack.workflowTitle}</span>
          </div>
          <ol className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
            {active.steps.map((step, index) => (
              <li
                key={`${valid}-step-${index + 1}`}
                className="k-specular-card flex min-w-0 items-start gap-4 rounded-2xl p-5"
              >
                <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] font-mono text-[12.5px] font-semibold text-[var(--k-accent)]">
                  {String(index + 1).padStart(2, "0")}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[14.5px] leading-relaxed text-[var(--k-text)]">{step}</p>
                </div>
                <CheckCircle2
                  className="mt-1 h-4 w-4 shrink-0 text-[var(--k-accent)]"
                  aria-hidden="true"
                />
              </li>
            ))}
          </ol>
        </section>

        {/* Connected Agent Grid using AgentBadgeAvatar */}
        <section
          aria-label={pack.agentsTitle}
          className="mt-10 rounded-[24px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-5 sm:p-8"
        >
          <div className="flex items-center gap-2 font-mono text-[11.5px] font-semibold tracking-[0.12em] text-[var(--k-text-muted)] uppercase">
            <ProtocolMcpIcon size={15} className="text-[var(--k-accent)]" />
            <span>{pack.agentsTitle}</span>
          </div>
          <ul className="mt-5 grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            {AGENT_BRAND_LIST.map((brand) => (
              <li
                key={brand.id}
                className="k-specular-card flex min-w-0 items-center gap-3.5 rounded-2xl px-4 py-3.5"
              >
                <AgentBadgeAvatar brandId={brand.id} size={38} status="online" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[14px] font-semibold text-[var(--k-text)]">
                    {brand.name}
                  </div>
                  <div className="truncate font-mono text-[11px] text-[var(--k-text-muted)]">
                    {brand.vendor}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

export default W6PersonaRoute;
