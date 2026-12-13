import { ArrowRight, Check, ChevronDown, Play, Sparkles } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AGENT_BRAND_LIST, AgentLogo } from "../shared/agent-logos";
import { CONSOLE_URL, PRICING_NUMBERS } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import { Badge, navigateWithTransition } from "../shared/ui";
import { ScrollStorytelling } from "./ScrollStorytelling";

const Hero3D = lazy(() => import("./Hero3D"));

export function HomePage() {
  const { t } = useI18n();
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
        document.getElementById("story")?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 60);
    }
  }, [location.hash]);

  const go = (to: string) => navigateWithTransition(navigate, to);

  const proPlanCode = yearly ? "pro_yearly" : "pro_monthly";
  const teamPlanCode = yearly ? "team_yearly" : "team_monthly";

  return (
    <div className="overflow-x-clip">
      {/* Fullscreen 3D Hero */}
      <section className="relative isolate flex min-h-[calc(100vh-4rem)] flex-col justify-center overflow-hidden border-b border-[var(--k-border)]">
        <div className="pointer-events-none absolute inset-0 z-0 opacity-40 brightness-75 md:opacity-100 md:brightness-100">
          <Suspense fallback={<div className="k-mesh-bg h-full w-full" aria-hidden="true" />}>
            <Hero3D />
          </Suspense>
          <div aria-hidden="true" className="absolute inset-0 bg-[#07080c]/55 md:bg-transparent" />
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-gradient-to-b from-[#07080c]/60 via-[#07080c]/68 to-[#07080c] md:from-[#07080c]/30 md:via-[#07080c]/45 md:to-[#07080c]"
          />
        </div>

        <div className="relative z-10 mx-auto max-w-[1120px] px-4 py-20 text-center sm:px-6 lg:py-28">
          <div className="mx-auto rounded-3xl bg-[#07080c]/60 px-4 py-6 backdrop-blur-[3px] md:rounded-none md:bg-transparent md:p-0 md:backdrop-blur-none">
            <div className="mb-6 flex justify-center">
              <Badge tone="accent">
                <Sparkles className="h-3 w-3" />
                {t.hero.badge}
              </Badge>
            </div>

            <h1 className="mx-auto max-w-4xl text-[40px] leading-[1.05] font-semibold tracking-[-0.04em] text-white sm:text-[62px] lg:text-[74px]">
              <span className="block">{t.hero.headlineLine1}</span>
              <span className="block bg-gradient-to-r from-[#2de2c4] via-[#7cefe0] to-[#8b7bff] bg-clip-text text-transparent">
                {t.hero.headlineLine2}
              </span>
            </h1>

            <p className="mx-auto mt-6 max-w-2xl text-[15.5px] leading-relaxed text-[#d7deea] sm:text-[18px]">
              {t.hero.subtitle}
            </p>

            <div className="mt-9 flex flex-wrap items-center justify-center gap-3.5">
              <button
                type="button"
                onClick={() => go(`${CONSOLE_URL}/signup`)}
                className="inline-flex items-center gap-2 rounded-2xl bg-[var(--k-accent)] px-6 py-3.5 text-[14.5px] font-semibold text-[var(--k-accent-fg)] shadow-[0_0_40px_rgba(45,226,196,0.28)] transition-transform hover:scale-[1.02] active:scale-[0.98]"
              >
                {t.hero.ctaPrimary}
                <ArrowRight className="h-4 w-4" />
              </button>
              <a
                href="#story"
                className="inline-flex items-center gap-2 rounded-2xl border border-white/15 bg-white/5 px-6 py-3.5 text-[14.5px] font-medium text-white backdrop-blur-md transition-colors hover:bg-white/10"
              >
                <Play className="h-4 w-4 text-[var(--k-accent)]" />
                {t.hero.ctaSecondary}
              </a>
            </div>

            <p className="mt-5 font-mono text-[12px] text-[#9aa4b6]">{t.hero.footnote}</p>
          </div>

          <div className="mt-14 flex flex-col items-center gap-2 text-[11.5px] font-mono tracking-wider text-[#8b95a7] uppercase">
            <span>{t.hero.scrollHint}</span>
            <span className="h-7 w-px bg-gradient-to-b from-[var(--k-accent)] to-transparent" />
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
                <span style={{ color: brand.accent }}>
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
              onClick={() => setYearly(true)}
              className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-[13px] font-medium transition-colors ${
                yearly
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                  : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
              }`}
            >
              {t.pricing.yearly}
              <span className="rounded-full bg-black/20 px-2 py-0.5 font-mono text-[10.5px]">
                {t.pricing.saveBadge}
              </span>
            </button>
          </div>
        </div>

        <div className="mt-12 grid grid-cols-1 gap-6 lg:grid-cols-3">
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
          <div className="relative flex flex-col rounded-[22px] border border-[var(--k-accent-border)] bg-[var(--k-surface)] p-7 shadow-[0_0_50px_rgba(45,226,196,0.1)]">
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
              className="mt-8 w-full rounded-xl border border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] py-3 text-[13.5px] font-semibold text-[var(--k-violet)] hover:bg-[var(--k-violet)] hover:text-white"
            >
              {t.pricing.startTrial}
            </button>
          </div>
        </div>

        <p className="mt-6 text-center text-[12.5px] text-[var(--k-text-muted)]">
          {t.pricing.dodoNote}
        </p>
      </section>

      {/* FAQ Accordion */}
      <section className="border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] py-24">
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
