import { ArrowRight, CheckCircle2, Layers } from "lucide-react";
import { useEffect } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { AGENT_BRAND_LIST, AgentLogo, type AgentBrandId } from "../shared/agent-logos";
import { BRAND_URLS, CONSOLE_URL } from "../shared/constants";
import { useI18n, type Locale } from "../shared/i18n";
import { Badge, navigateWithTransition } from "../shared/ui";

const PERSONA_AGENT_STYLE: Record<AgentBrandId, { fg: string; soft: string }> = {
  claude: { fg: "var(--k-agent-claude)", soft: "var(--k-agent-claude-soft)" },
  codex: { fg: "var(--k-agent-codex)", soft: "var(--k-agent-codex-soft)" },
  gemini: { fg: "var(--k-agent-gemini)", soft: "var(--k-agent-gemini-soft)" },
  cursor: { fg: "var(--k-agent-cursor)", soft: "var(--k-agent-cursor-soft)" },
  copilot: { fg: "var(--k-agent-grok)", soft: "var(--k-agent-grok-soft)" },
  windsurf: { fg: "var(--k-agent-kimi)", soft: "var(--k-agent-kimi-soft)" },
  mcp: { fg: "var(--k-agent-custom)", soft: "var(--k-agent-custom-soft)" },
};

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

  return (
    <div className="overflow-x-clip">
      <section className="mx-auto max-w-[1120px] px-4 pt-12 pb-16 sm:px-6 sm:pt-16 sm:pb-20">
        <nav aria-label="Persona switcher" className="mb-8 flex flex-wrap items-center gap-2">
          {PERSONA_IDS.map((id) => {
            const isCurrent = id === valid;
            const entry = pack[id];
            return (
              <Link
                key={id}
                to={`/for/${id}`}
                aria-current={isCurrent ? "page" : undefined}
                className={`inline-flex min-h-[44px] items-center rounded-xl border px-3.5 py-2 text-[13px] font-medium transition-colors ${
                  isCurrent
                    ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                    : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
                }`}
              >
                {entry.title}
              </Link>
            );
          })}
        </nav>

        <div className="max-w-3xl min-w-0">
          <Badge tone="accent">
            <Layers className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{pack.headingPrefix}</span>
          </Badge>

          <h1 className="mt-5 text-[32px] leading-[1.12] font-semibold tracking-[-0.04em] text-[var(--k-text)] sm:text-[46px]">
            <span className="block text-[var(--k-text-secondary)] text-[18px] font-medium tracking-normal sm:text-[20px]">
              {pack.headingPrefix}
            </span>
            <span className="mt-1 block">{active.title}</span>
          </h1>

          <p className="mt-5 text-[15.5px] leading-relaxed text-[var(--k-text-secondary)] sm:text-[17.5px]">
            {active.summary}
          </p>

          <div className="mt-8 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => go(`${CONSOLE_URL}/signup`)}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-5 py-3 text-[14px] font-semibold text-[var(--k-accent-fg)] transition-opacity hover:opacity-90"
            >
              <span>{pack.ctaStart}</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
            <Link
              to="/pricing"
              className="inline-flex min-h-[44px] items-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-5 py-3 text-[14px] font-medium text-[var(--k-text)] transition-colors hover:bg-[var(--k-hover)]"
            >
              {pack.ctaPricing}
            </Link>
          </div>
        </div>

        <section
          aria-label={pack.workflowTitle}
          className="mt-12 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-5 sm:p-8"
        >
          <div className="font-mono text-[11.5px] tracking-[0.12em] text-[var(--k-accent)] uppercase">
            {pack.workflowTitle}
          </div>
          <ol className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-2">
            {active.steps.map((step, index) => (
              <li
                key={`${valid}-step-${index + 1}`}
                className="flex min-w-0 items-start gap-3.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4"
              >
                <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] font-mono text-[12px] font-semibold text-[var(--k-accent)]">
                  {String(index + 1).padStart(2, "0")}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[14px] leading-relaxed text-[var(--k-text)]">{step}</p>
                </div>
                <CheckCircle2
                  className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-accent)]"
                  aria-hidden="true"
                />
              </li>
            ))}
          </ol>
        </section>

        <section
          aria-label={pack.agentsTitle}
          className="mt-10 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-5 sm:p-8"
        >
          <div className="font-mono text-[11.5px] tracking-[0.12em] text-[var(--k-text-muted)] uppercase">
            {pack.agentsTitle}
          </div>
          <ul className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {AGENT_BRAND_LIST.map((brand) => (
              <li
                key={brand.id}
                className="flex min-w-0 items-center gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3.5 py-3"
              >
                <span
                  style={{
                    backgroundColor: PERSONA_AGENT_STYLE[brand.id].soft,
                    color: PERSONA_AGENT_STYLE[brand.id].fg,
                  }}
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[var(--k-border)]"
                >
                  <AgentLogo id={brand.id} size={18} />
                </span>
                <div className="min-w-0">
                  <div className="truncate text-[13.5px] font-semibold text-[var(--k-text)]">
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
      </section>
    </div>
  );
}

export default W6PersonaRoute;
