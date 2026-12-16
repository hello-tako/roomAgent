import { m } from "motion/react";
import { ArrowRight, Check, ChevronDown, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AGENT_BRAND_LIST, AgentLogo, type AgentBrandId } from "../shared/agent-logos";
import { CONSOLE_URL, PRICING_NUMBERS } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import { Badge, navigateWithTransition } from "../shared/ui";
import { ScrollStorytelling } from "./ScrollStorytelling";
import { HeroScene } from "./HeroScene";
import { useReducedMotion } from "../shared/motion/tokens";

const LIGHT_AGENT_TONE: Record<AgentBrandId, string> = {
  claude: "var(--k-agent-claude)",
  codex: "var(--k-agent-codex)",
  gemini: "var(--k-agent-gemini)",
  cursor: "var(--k-agent-cursor)",
  copilot: "var(--k-agent-grok)",
  windsurf: "var(--k-agent-kimi)",
  mcp: "var(--k-agent-custom)",
};

export function HomePage() {
  const { t } = useI18n();
  const reduced = useReducedMotion();
  const navigate = useNavigate();
  const location = useLocation();
  const [yearly, setYearly] = useState(true);
  const [openFaq, setOpenFaq] = useState<number | null>(0);

  useEffect(() => {
    document.title = "Kumiro — Real-Time Control Room for AI Coding Agents";
    const meta = document.querySelector('meta[name="description"]');
    if (meta) {
      meta.setAttribute(
        "content",
        "Connect Claude Code, Codex, Gemini CLI, and Cursor over MCP to split tasks, lease files without conflicts, and ship verified GitHub PRs.",
      );
    }
  }, []);

  useEffect(() => {
    if (location.hash === "#story") {
      window.setTimeout(() => {
        document
          .getElementById("story")
          ?.scrollIntoView({ behavior: reduced ? "instant" : "smooth", block: "start" });
      }, 60);
    }
  }, [location.hash]);

  const go = (to: string) => navigateWithTransition(navigate, to);

  const proPlanCode = yearly ? "pro_yearly" : "pro_monthly";
  const teamPlanCode = yearly ? "team_yearly" : "team_monthly";

  return (
    <div className="overflow-x-clip">
      {/* V7 split hero: content first, the room visualization second. */}
      <section className="relative isolate overflow-hidden border-b border-[var(--k-border)] bg-[var(--k-bg-warm)]">
        <div
          className="k-mesh-bg pointer-events-none absolute inset-0 opacity-80"
          aria-hidden="true"
        />
        <div className="relative mx-auto grid max-w-[1280px] items-center gap-8 px-5 py-16 sm:px-8 lg:min-h-[640px] lg:grid-cols-[1fr_1fr] lg:gap-12 lg:py-20">
          <div className="relative z-10 max-w-2xl">
            <Badge tone="accent">
              <Sparkles className="h-3 w-3" />
              {t.hero.badge}
            </Badge>

            <h1 className="mt-6 text-[40px] leading-[1.06] font-semibold tracking-[-0.045em] text-[var(--k-text)] sm:text-[56px] xl:text-[68px]">
              <span className="block">{t.hero.headlineLine1}</span>
              <span className="block bg-gradient-to-r from-[var(--k-indigo)] to-[var(--k-indigo-700)] bg-clip-text text-transparent">
                {t.hero.headlineLine2}
              </span>
            </h1>

            <p className="mt-6 max-w-xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)] sm:text-[18px]">
              {t.hero.subtitle}
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => go(`${CONSOLE_URL}/signup`)}
                className="inline-flex min-h-12 items-center gap-2 rounded-xl bg-[var(--k-accent)] px-6 py-3.5 text-[14.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
              >
                {t.hero.ctaPrimary}
                <ArrowRight className="h-4 w-4" />
              </button>
              <span className="v8-refund-promise">100% refund within 14 days</span>
            </div>

            <p className="mt-5 text-[12px] leading-relaxed text-[var(--k-text-muted)]">
              {t.hero.footnote}
            </p>
          </div>

          <div className="relative min-h-[300px] overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] shadow-[var(--k-shadow-card)] sm:min-h-[400px] lg:min-h-[480px]">
            <HeroScene />
            <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-[var(--k-bg-elevated)] to-transparent px-4 pt-16 pb-4">
              <div className="flex flex-wrap justify-center gap-2">
                {AGENT_BRAND_LIST.map((brand) => (
                  <div
                    key={brand.id}
                    className="flex items-center gap-2 rounded-lg border border-[var(--k-border)] bg-[var(--k-surface-glass)] px-3 py-2 text-[12px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)]"
                  >
                    <span style={{ color: LIGHT_AGENT_TONE[brand.id] }}>
                      <AgentLogo id={brand.id} size={16} />
                    </span>
                    {brand.name}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Infinite Agent Logo Marquee */}
      <section className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] py-8">
        <div className="mx-auto max-w-[1200px] px-4 text-center sm:px-6">
          <p className="font-mono text-[11.5px] tracking-[0.12em] text-[var(--k-text-muted)] uppercase">
            {t.marqueeLabel}
          </p>
        </div>
        <div className="relative mt-6 overflow-hidden">
          <div className="k-marquee-track gap-4">
            {[...AGENT_BRAND_LIST, ...AGENT_BRAND_LIST].map((brand, idx) => (
              <div
                key={`${brand.id}-${idx}`}
                className="flex shrink-0 items-center gap-2.5 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-5 py-3"
              >
                <span style={{ color: LIGHT_AGENT_TONE[brand.id] }}>
                  <AgentLogo id={brand.id} size={20} />
                </span>
                <span className="text-[13.5px] font-medium whitespace-nowrap text-[var(--k-text)]">
                  {brand.name}
                </span>
                <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                  {brand.vendor}
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 5-Chapter GSAP + ScrollTrigger Storytelling */}
      <ScrollStorytelling />

      {/* Bento Grid */}
      <section className="border-y border-[var(--k-border)] bg-[var(--k-bg-elevated)] py-24">
        <div className="mx-auto max-w-[1200px] px-4 sm:px-6">
          <div className="max-w-2xl">
            <div className="font-mono text-[11.5px] tracking-[0.12em] text-[var(--k-accent)] uppercase">
              {t.bento.eyebrow}
            </div>
            <h2 className="mt-3 text-[32px] leading-tight font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[42px]">
              {t.bento.title}
            </h2>
          </div>

          <div className="mt-12 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {t.bento.items.map((item, idx) => (
              <div
                key={item.tag}
                className={`group rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6 transition-colors hover:border-[var(--k-accent-border)] ${
                  idx === 0 ? "lg:col-span-2" : idx === 3 ? "lg:col-span-2" : ""
                }`}
              >
                <Badge tone={idx % 2 === 0 ? "accent" : "violet"}>{item.tag}</Badge>
                <h3 className="mt-4 text-[19px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                  {item.title}
                </h3>
                <p className="mt-2 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
                  {item.body}
                </p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Pricing Section */}
      <section
        id="pricing"
        className="relative z-0 mx-auto max-w-[1200px] scroll-mt-20 px-4 py-24 sm:px-6"
      >
        <div className="text-center">
          <div className="font-mono text-[11.5px] tracking-[0.12em] text-[var(--k-accent)] uppercase">
            {t.pricing.eyebrow}
          </div>
          <h2 className="mt-3 text-[32px] font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[42px]">
            {t.pricing.title}
          </h2>
          <p className="mx-auto mt-3 max-w-2xl text-[15px] text-[var(--k-text-secondary)]">
            {t.pricing.subtitle}
          </p>

          <div className="mt-8 inline-flex items-center gap-1 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-1">
            <button
              type="button"
              aria-pressed={!yearly}
              onClick={() => setYearly(false)}
              className={`rounded-xl px-4 py-2 text-[13px] font-medium transition-colors ${
                !yearly
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                  : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
              }`}
            >
              {t.pricing.monthly}
            </button>
            <button
              type="button"
              aria-pressed={yearly}
              onClick={() => setYearly(true)}
              className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-[13px] font-medium transition-colors ${
                yearly
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                  : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
              }`}
            >
              {t.pricing.yearly}
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] ${
                  yearly
                    ? "bg-[var(--k-accent-hover)] text-[var(--k-accent-fg)]"
                    : "bg-[var(--k-active)] text-[var(--k-accent)]"
                }`}
              >
                {t.pricing.saveBadge}
              </span>
            </button>
          </div>
        </div>

        <div role="status" className="sr-only">
          {yearly
            ? "Yearly: Pro $80/year, Team $200/seat/year"
            : "Monthly: Pro $8/month, Team $20/seat/month"}
        </div>
        <m.div
          key={String(yearly)}
          initial={{ opacity: reduced ? 1 : 0.65 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.2 }}
          className="mt-12 grid grid-cols-1 gap-6 lg:grid-cols-3"
        >
          {/* Free */}
          <div className="flex flex-col rounded-[22px] border border-[var(--k-border)] bg-[var(--k-surface)] p-7">
            <div className="text-[18px] font-semibold text-[var(--k-text)]">
              {t.pricing.plans.free.name}
            </div>
            <p className="mt-1.5 text-[13.5px] text-[var(--k-text-muted)]">
              {t.pricing.plans.free.desc}
            </p>
            <div className="mt-6 flex items-baseline gap-1.5">
              <span className="font-mono text-[42px] font-semibold tracking-tight text-[var(--k-text)]">
                $0
              </span>
              <span className="text-[13px] text-[var(--k-text-muted)]">{t.pricing.perMonth}</span>
            </div>
            <ul className="mt-7 flex-1 space-y-3 text-[13.5px] text-[var(--k-text-secondary)]">
              {t.pricing.plans.free.features.map((feat) => (
                <li key={feat} className="flex items-start gap-2.5">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-accent)]" />
                  <span>{feat}</span>
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => go(`${CONSOLE_URL}/signup`)}
              className="mt-8 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-3 text-[13.5px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)]"
            >
              {t.pricing.startFree}
            </button>
          </div>

          {/* Pro */}
          <div className="relative flex flex-col rounded-[22px] border border-[var(--k-accent-border)] bg-[var(--k-surface)] p-7 shadow-[var(--k-shadow-card)]">
            <div className="flex items-center justify-between">
              <span className="text-[18px] font-semibold text-[var(--k-text)]">
                {t.pricing.plans.pro.name}
              </span>
              <Badge tone="accent">Popular</Badge>
            </div>
            <p className="mt-1.5 text-[13.5px] text-[var(--k-text-muted)]">
              {t.pricing.plans.pro.desc}
            </p>
            <div className="mt-6 flex items-baseline gap-1.5">
              <span className="font-mono text-[42px] font-semibold tracking-tight text-[var(--k-text)]">
                ${yearly ? PRICING_NUMBERS.proYearlyUsd : PRICING_NUMBERS.proMonthlyUsd}
              </span>
              <span className="text-[13px] text-[var(--k-text-muted)]">
                {yearly ? t.pricing.perYear : t.pricing.perMonth}
              </span>
            </div>
            <div className="mt-1 font-mono text-[11.5px] text-[var(--k-accent)]">
              {t.pricing.trialNote}
            </div>
            <ul className="mt-6 flex-1 space-y-3 text-[13.5px] text-[var(--k-text-secondary)]">
              {t.pricing.plans.pro.features.map((feat) => (
                <li key={feat} className="flex items-start gap-2.5">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-accent)]" />
                  <span>{feat}</span>
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => go(`${CONSOLE_URL}/signup?plan=${proPlanCode}`)}
              className="mt-8 w-full rounded-xl bg-[var(--k-accent)] py-3 text-[13.5px] font-semibold text-[var(--k-accent-fg)] transition-opacity hover:opacity-90"
            >
              {t.pricing.startTrial}
            </button>
          </div>

          {/* Team */}
          <div className="flex flex-col rounded-[22px] border border-[var(--k-border)] bg-[var(--k-surface)] p-7">
            <div className="text-[18px] font-semibold text-[var(--k-text)]">
              {t.pricing.plans.team.name}
            </div>
            <p className="mt-1.5 text-[13.5px] text-[var(--k-text-muted)]">
              {t.pricing.plans.team.desc}
            </p>
            <div className="mt-6 flex items-baseline gap-1.5">
              <span className="font-mono text-[42px] font-semibold tracking-tight text-[var(--k-text)]">
                ${yearly ? PRICING_NUMBERS.teamYearlyUsd : PRICING_NUMBERS.teamMonthlyUsd}
              </span>
              <span className="text-[13px] text-[var(--k-text-muted)]">
                {yearly ? t.pricing.perSeatYear : t.pricing.perSeatMonth}
              </span>
            </div>
            <div className="mt-1 font-mono text-[11.5px] text-[var(--k-violet)]">
              {t.pricing.trialNote}
            </div>
            <ul className="mt-6 flex-1 space-y-3 text-[13.5px] text-[var(--k-text-secondary)]">
              {t.pricing.plans.team.features.map((feat) => (
                <li key={feat} className="flex items-start gap-2.5">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-violet)]" />
                  <span>{feat}</span>
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => go(`${CONSOLE_URL}/signup?plan=${teamPlanCode}`)}
              className="mt-8 w-full rounded-xl border border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] py-3 text-[13.5px] font-semibold text-[var(--k-violet)] hover:bg-[var(--k-violet)] hover:text-[var(--k-accent-fg)]"
            >
              {t.pricing.startTrial}
            </button>
          </div>
        </m.div>

        <p className="mt-6 text-center text-[12.5px] text-[var(--k-text-muted)]">
          {t.pricing.dodoNote}
        </p>
      </section>

      {/* FAQ Accordion */}
      <section
        id="faq"
        className="border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] py-24"
      >
        <div className="mx-auto max-w-[820px] px-4 sm:px-6">
          <div className="text-center">
            <div className="font-mono text-[11.5px] tracking-[0.12em] text-[var(--k-accent)] uppercase">
              {t.faq.eyebrow}
            </div>
            <h2 className="mt-3 text-[30px] font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[38px]">
              {t.faq.title}
            </h2>
          </div>

          <div className="mt-10 space-y-3">
            {t.faq.items.map((item, idx) => {
              const isOpen = openFaq === idx;
              return (
                <div
                  key={item.q}
                  className="overflow-hidden rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)]"
                >
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setOpenFaq(isOpen ? null : idx)}
                    className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left text-[15px] font-medium text-[var(--k-text)]"
                  >
                    <span>{item.q}</span>
                    <ChevronDown
                      className={`h-4 w-4 shrink-0 text-[var(--k-text-muted)] transition-transform ${
                        isOpen ? "rotate-180 text-[var(--k-accent)]" : ""
                      }`}
                    />
                  </button>
                  {isOpen && (
                    <div className="border-t border-[var(--k-border)] px-5 py-4 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
                      {item.a}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Final Shader CTA */}
      <section className="mx-auto max-w-[1200px] px-4 py-24 sm:px-6">
        <div className="k-shader-cta rounded-[28px] border border-[var(--k-accent-border)] px-6 py-16 text-center sm:px-12">
          <h2 className="mx-auto max-w-2xl text-[32px] leading-tight font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[44px]">
            {t.finalCta.title}
          </h2>
          <p className="mx-auto mt-4 max-w-xl text-[15.5px] text-[var(--k-text-secondary)]">
            {t.finalCta.subtitle}
          </p>
          <div className="mt-8 flex justify-center">
            <button
              type="button"
              onClick={() => go(`${CONSOLE_URL}/signup`)}
              className="inline-flex items-center gap-2 rounded-2xl bg-[var(--k-accent)] px-7 py-3.5 text-[14.5px] font-semibold text-[var(--k-accent-fg)] transition-transform hover:scale-[1.02]"
            >
              {t.finalCta.cta}
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
