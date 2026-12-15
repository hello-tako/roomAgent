import { ArrowRight, CheckCircle2, Layers } from "lucide-react";
import { useEffect } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { AGENT_BRAND_LIST, AgentLogo } from "../shared/agent-logos";
import { CONSOLE_URL } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import { Badge, navigateWithTransition } from "../shared/ui";

export const PERSONA_IDS = ["dev", "creator", "commerce", "research", "support", "agency"] as const;

export type PersonaId = (typeof PERSONA_IDS)[number];

function isPersonaId(value: string | undefined): value is PersonaId {
  return typeof value === "string" && (PERSONA_IDS as readonly string[]).includes(value);
}

/**
 * Persona-specific landing pages mounted at `/for/:persona`.
 * Uses truthful workflow descriptions from i18n and official MCP agent metadata.
 */
export function W6PersonaRoute() {
  const { persona } = useParams<{ persona: string }>();
  const { t } = useI18n();
  const navigate = useNavigate();

  const valid = isPersonaId(persona) ? persona : null;
  const pack = t.w6.personas;
  const active = valid ? pack[valid] : null;

  useEffect(() => {
    if (!active || !valid) return;
    document.title = `${pack.headingPrefix} ${active.title} · Kumiro`;
    const meta = document.querySelector('meta[name="description"]');
    if (meta) meta.setAttribute("content", active.summary);
    const canonical = document.querySelector('link[rel="canonical"]');
    if (canonical && typeof window !== "undefined") {
      canonical.setAttribute("href", `${window.location.origin}/for/${valid}`);
    }
  }, [active, pack.headingPrefix, valid]);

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
                    backgroundColor: brand.accentSoft,
                    borderColor: `${brand.accent}44`,
                    color: brand.accent,
                  }}
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border"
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
