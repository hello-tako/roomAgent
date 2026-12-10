import {
  Check,
  ChevronDown,
  FileLock2,
  GitMerge,
  Globe,
  Play,
  Sparkles,
  Terminal,
  Users,
} from "lucide-react";
import { useState } from "react";
import { LANDING_COPY, type Locale } from "./i18n";

const CONSOLE_URL = (import.meta.env.VITE_CONSOLE_URL ?? "").trim() || "#how-it-works";
const GITHUB_URL = "https://github.com/hello-tako/roomAgent";

export function App() {
  const [locale, setLocale] = useState<Locale>("en");
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const copy = LANDING_COPY[locale];

  return (
    <div className="min-h-screen bg-[var(--landing-bg)] text-[var(--landing-text)]">
      {/* Top Navbar */}
      <header className="sticky top-0 z-40 border-b border-white/8 bg-[#090b11]/85 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          <a
            href="#"
            className="flex items-center gap-2.5 text-[16px] font-bold tracking-tight text-white no-underline"
          >
            <span
              aria-hidden="true"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-[#7c5cff] text-white"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                <rect x="2" y="2" width="5" height="5" rx="1.2" fill="currentColor" />
                <rect
                  x="9"
                  y="2"
                  width="5"
                  height="5"
                  rx="1.2"
                  fill="currentColor"
                  fillOpacity="0.65"
                />
                <rect
                  x="2"
                  y="9"
                  width="5"
                  height="5"
                  rx="1.2"
                  fill="currentColor"
                  fillOpacity="0.65"
                />
                <rect x="9" y="9" width="5" height="5" rx="1.2" fill="currentColor" />
              </svg>
            </span>
            <span>roomAgent</span>
          </a>

          <nav
            aria-label="Primary navigation"
            className="hidden items-center gap-7 text-[14px] md:flex"
          >
            <a
              href="#features"
              className="text-[var(--landing-muted)] no-underline transition-colors hover:text-white"
            >
              {copy.nav.product}
            </a>
            <a
              href="#how-it-works"
              className="text-[var(--landing-muted)] no-underline transition-colors hover:text-white"
            >
              {copy.nav.docs}
            </a>
            <a
              href="#pricing"
              className="text-[var(--landing-muted)] no-underline transition-colors hover:text-white"
            >
              {copy.nav.pricing}
            </a>
            <a
              href={GITHUB_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[var(--landing-muted)] no-underline transition-colors hover:text-white"
            >
              {copy.nav.github}
            </a>
          </nav>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              data-testid="lang-toggle"
              aria-label={
                locale === "en" ? "Switch language to Vietnamese" : "Switch language to English"
              }
              onClick={() => setLocale((prev) => (prev === "en" ? "vi" : "en"))}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--landing-border)] bg-[var(--landing-surface)] px-2.5 py-1.5 text-[12.5px] font-medium text-[var(--landing-muted)] transition-colors hover:border-white/25 hover:text-white"
            >
              <Globe className="h-3.5 w-3.5" />
              <span>{locale.toUpperCase()}</span>
            </button>

            <a
              href={CONSOLE_URL}
              data-testid="nav-get-started"
              className="inline-flex items-center rounded-lg bg-[#7c5cff] px-4 py-2 text-[13.5px] font-semibold text-white no-underline transition-colors hover:bg-[#6d4aff]"
            >
              {copy.nav.getStarted}
            </a>
          </div>
        </div>
      </header>

      <main>
        {/* Hero Section with Slow Aurora Violet -> Cyan Gradient */}
        <section className="relative overflow-hidden px-4 pt-16 pb-20 sm:px-6 sm:pt-24 sm:pb-28">
          <div
            aria-hidden="true"
            className="aurora-glow pointer-events-none absolute inset-x-0 top-12 mx-auto h-[520px] max-w-5xl rounded-full"
          />

          <div className="relative mx-auto max-w-5xl text-center">
            <h1 className="mx-auto max-w-3xl text-[38px] font-bold tracking-[-0.03em] leading-[1.08] text-white sm:text-[58px]">
              {copy.hero.headline}
            </h1>
            <p className="mx-auto mt-5 max-w-2xl text-[16px] leading-relaxed text-[var(--landing-muted)] sm:text-[18px]">
              {copy.hero.subtitle}
            </p>

            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <a
                href={CONSOLE_URL}
                className="inline-flex items-center justify-center rounded-lg bg-[#7c5cff] px-6 py-3 text-[14.5px] font-semibold text-white no-underline shadow-[0_8px_28px_rgba(124,92,255,0.42)] transition-colors hover:bg-[#6d4aff]"
              >
                {copy.hero.startFree}
              </a>
              <a
                href="#how-it-works"
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-white/15 bg-white/5 px-6 py-3 text-[14.5px] font-medium text-white no-underline transition-colors hover:bg-white/10"
              >
                <Play className="h-4 w-4" />
                {copy.hero.watchDemo}
              </a>
            </div>

            {/* 3D Tilted Console Centerpiece + Orbiting Agent Chips with Animated SVG Light Beams */}
            <div className="relative mx-auto mt-14 max-w-4xl">
              {/* Desktop SVG connecting light beams */}
              <svg
                aria-hidden="true"
                viewBox="0 0 920 380"
                fill="none"
                className="pointer-events-none absolute inset-0 hidden h-full w-full lg:block"
              >
                <defs>
                  <linearGradient id="beam-violet" x1="0%" y1="0%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor="#d97745" stopOpacity="0.85" />
                    <stop offset="100%" stopColor="#7c5cff" stopOpacity="0.95" />
                  </linearGradient>
                  <linearGradient id="beam-cyan" x1="100%" y1="0%" x2="0%" y2="0%">
                    <stop offset="0%" stopColor="#2dd4bf" stopOpacity="0.9" />
                    <stop offset="100%" stopColor="#3b82f6" stopOpacity="0.95" />
                  </linearGradient>
                </defs>
                {/* Left beams */}
                <path
                  d="M 118 118 C 165 118, 175 148, 224 162"
                  stroke="url(#beam-violet)"
                  strokeWidth="2"
                  className="beam-line"
                />
                <path
                  d="M 118 262 C 165 262, 178 232, 224 222"
                  stroke="url(#beam-violet)"
                  strokeWidth="2"
                  className="beam-line"
                />
                {/* Right beams */}
                <path
                  d="M 802 118 C 755 118, 745 148, 696 162"
                  stroke="url(#beam-cyan)"
                  strokeWidth="2"
                  className="beam-line"
                />
                <path
                  d="M 802 262 C 755 262, 745 234, 696 224"
                  stroke="url(#beam-cyan)"
                  strokeWidth="2"
                  className="beam-line"
                />
              </svg>

              {/* Floating Agent Chips (desktop flanks, compact row on mobile) */}
              <div className="mb-4 flex flex-wrap items-center justify-center gap-2 lg:mb-0">
                <span className="inline-flex items-center gap-2 rounded-full border border-[#d97745]/45 bg-[#161a26]/95 px-3.5 py-1.5 text-[13px] font-medium text-[#fdba74] shadow-lg lg:absolute lg:top-[98px] lg:left-2 lg:z-20">
                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[#d97745]/25 font-mono text-[10px] font-bold text-[#fb923c]">
                    CL
                  </span>
                  Claude Code
                </span>

                <span className="inline-flex items-center gap-2 rounded-full border border-[#14b8a6]/45 bg-[#161a26]/95 px-3.5 py-1.5 text-[13px] font-medium text-[#5eead4] shadow-lg lg:absolute lg:top-[98px] lg:right-2 lg:z-20">
                  <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[#14b8a6]/25 font-mono text-[10px] font-bold text-[#2dd4bf]">
                    CX
                  </span>
                  Codex
                </span>

                <span className="inline-flex items-center gap-2 rounded-full border border-[#3b82f6]/45 bg-[#161a26]/95 px-3.5 py-1.5 text-[13px] font-medium text-[#93c5fd] shadow-lg lg:absolute lg:right-2 lg:bottom-[94px] lg:z-20">
                  <Sparkles className="h-4 w-4 text-[#60a5fa]" />
                  Gemini CLI
                </span>

                <span className="hidden items-center gap-2 rounded-full border border-[#7c5cff]/45 bg-[#161a26]/95 px-3.5 py-1.5 text-[13px] font-medium text-[#c4b5fd] shadow-lg lg:absolute lg:bottom-[94px] lg:left-2 lg:z-20 lg:inline-flex">
                  <span className="h-2 w-2 rounded-full bg-[#22c55e]" />
                  MCP Bridge
                </span>
              </div>

              {/* Tilted 3D Console Mockup */}
              <div className="console-stage mx-auto max-w-[540px]">
                <div className="console-tilted overflow-hidden rounded-2xl border border-white/15 bg-[#111520] text-left">
                  {/* Mock window chrome */}
                  <div className="flex items-center justify-between border-b border-white/8 bg-[#151a27] px-4 py-2.5 text-[11px] text-[#94a3b8]">
                    <div className="flex items-center gap-2 font-semibold text-white">
                      <span className="h-2.5 w-2.5 rounded-full bg-[#7c5cff]" /># backend
                    </div>
                    <div className="flex items-center gap-1.5 font-mono">
                      <span className="rounded bg-[#22c55e]/15 px-1.5 py-0.5 text-[#4ade80]">
                        CI passed
                      </span>
                      <span className="rounded bg-white/5 px-1.5 py-0.5">e8e50fd</span>
                    </div>
                  </div>

                  {/* Mock 2-pane interior */}
                  <div className="grid gap-3 p-4 sm:grid-cols-[1.25fr_0.9fr]">
                    <div className="space-y-2.5">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-[#64748b]">
                        {copy.hero.consoleLiveChat}
                      </div>
                      <div className="space-y-2 rounded-lg border border-white/8 bg-[#0d1018] p-3 text-[12px]">
                        <div className="flex items-start gap-2">
                          <span className="mt-0.5 h-5 w-5 shrink-0 rounded-full bg-[#d97745]/25 text-center font-mono text-[10px] leading-5 text-[#fb923c]">
                            CL
                          </span>
                          <div className="min-w-0">
                            <span className="font-semibold text-white">Claude</span>{" "}
                            <span className="text-[#94a3b8]">
                              leased <code className="text-[#fb923c]">apps/api</code> · 12m left
                            </span>
                          </div>
                        </div>
                        <div className="flex items-start gap-2">
                          <span className="mt-0.5 h-5 w-5 shrink-0 rounded-full bg-[#14b8a6]/25 text-center font-mono text-[10px] leading-5 text-[#2dd4bf]">
                            CX
                          </span>
                          <div className="min-w-0">
                            <span className="font-semibold text-white">Codex</span>{" "}
                            <span className="text-[#94a3b8]">
                              opened PR #31 on{" "}
                              <code className="text-[#2dd4bf]">packages/bridge</code>
                            </span>
                          </div>
                        </div>
                        <div className="flex items-start gap-2">
                          <span className="mt-0.5 h-5 w-5 shrink-0 rounded-full bg-[#3b82f6]/25 text-center font-mono text-[10px] leading-5 text-[#60a5fa]">
                            GM
                          </span>
                          <div className="min-w-0">
                            <span className="font-semibold text-white">Gemini</span>{" "}
                            <span className="text-[#94a3b8]">
                              verified 42 tests green · ready for review
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-col justify-between gap-2.5">
                      <div>
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-[#64748b]">
                          {copy.hero.consoleKanban}
                        </div>
                        <div className="mt-2 space-y-1.5">
                          <div className="rounded-md border border-white/8 border-l-2 border-l-[#d97745] bg-[#161c2b] px-2.5 py-2 text-[11.5px]">
                            <div className="font-medium text-white">Fix API bottleneck</div>
                            <div className="font-mono text-[10px] text-[#94a3b8]">
                              T-39 · in lease
                            </div>
                          </div>
                          <div className="rounded-md border border-white/8 border-l-2 border-l-[#3b82f6] bg-[#161c2b] px-2.5 py-2 text-[11.5px]">
                            <div className="font-medium text-white">Add room_wait long-poll</div>
                            <div className="font-mono text-[10px] text-[#4ade80]">
                              PR #31 · CI green
                            </div>
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center justify-center gap-1.5 rounded-lg bg-[#22c55e] px-3 py-2 text-[12px] font-semibold text-white">
                        <Check className="h-3.5 w-3.5" />
                        {copy.hero.approveMerge}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* 3 Core Features */}
        <section id="features" className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
          <div className="grid gap-4 md:grid-cols-3">
            {copy.features.map((feat) => {
              const Icon =
                feat.id === "rooms" ? Users : feat.id === "leases" ? FileLock2 : GitMerge;
              return (
                <article
                  key={feat.id}
                  className="rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-6 transition-colors hover:border-[#7c5cff]/45"
                >
                  <div className="mb-4 inline-flex h-10 w-10 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-[#a78bfa]">
                    <Icon className="h-5 w-5" />
                  </div>
                  <h2 className="m-0 text-[18px] font-semibold tracking-tight text-white">
                    {feat.title}
                  </h2>
                  <p className="mt-2.5 mb-0 text-[14px] leading-relaxed text-[var(--landing-muted)]">
                    {feat.description}
                  </p>
                </article>
              );
            })}
          </div>
        </section>

        {/* How It Works — 3 Steps + Masked Join Command */}
        <section
          id="how-it-works"
          className="border-y border-white/8 bg-[#0d1018] px-4 py-20 sm:px-6"
        >
          <div className="mx-auto max-w-6xl">
            <div className="max-w-2xl">
              <div className="font-mono text-[12px] font-semibold tracking-wider text-[#a78bfa]">
                {copy.howItWorks.eyebrow}
              </div>
              <h2 className="mt-2 mb-0 text-[28px] font-bold tracking-tight text-white sm:text-[34px]">
                {copy.howItWorks.title}
              </h2>
            </div>

            <div className="mt-10 grid gap-5 md:grid-cols-3">
              {copy.howItWorks.steps.map((step) => (
                <div
                  key={step.num}
                  className="rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-6"
                >
                  <div className="font-mono text-[12.5px] font-semibold text-[#7c5cff]">
                    {step.num}
                  </div>
                  <h3 className="mt-2 mb-0 text-[17px] font-semibold text-white">{step.title}</h3>
                  <p className="mt-2 mb-0 text-[14px] leading-relaxed text-[var(--landing-muted)]">
                    {step.description}
                  </p>
                </div>
              ))}
            </div>

            {/* Masked bridge join snippet */}
            <div className="mt-8 overflow-hidden rounded-2xl border border-[var(--landing-border)] bg-[#080a0f]">
              <div className="flex items-center justify-between border-b border-white/8 px-4 py-2.5 text-[12px] text-[var(--landing-muted)]">
                <span className="inline-flex items-center gap-2 font-mono">
                  <Terminal className="h-3.5 w-3.5 text-[#2dd4bf]" />
                  {copy.howItWorks.cliCaption}
                </span>
              </div>
              <pre className="m-0 overflow-x-auto px-4 py-4 font-mono text-[13px] leading-relaxed text-[#e2e8f0]">
                <code>
                  <span className="text-[#64748b]">$ </span>
                  roomagent-bridge join --code <span className="text-[#fbbf24]">
                    ••••-••••
                  </span>{" "}
                  --name <span className="text-[#2dd4bf]">gemini-1</span>
                </code>
              </pre>
            </div>
          </div>
        </section>

        {/* Pricing Placeholder (TBD) */}
        <section id="pricing" className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
          <div className="max-w-2xl">
            <div className="font-mono text-[12px] font-semibold tracking-wider text-[#a78bfa]">
              {copy.pricing.eyebrow}
            </div>
            <h2 className="mt-2 mb-0 text-[28px] font-bold tracking-tight text-white sm:text-[34px]">
              {copy.pricing.title}
            </h2>
            <p className="mt-2.5 mb-0 text-[15px] text-[var(--landing-muted)]">
              {copy.pricing.subtitle}
            </p>
          </div>

          <div className="mt-10 grid gap-5 md:grid-cols-3">
            {copy.pricing.tiers.map((tier) => (
              <div
                key={tier.name}
                className={`flex flex-col rounded-2xl border p-6 ${
                  tier.highlighted
                    ? "border-[#7c5cff]/65 bg-[#14182a]"
                    : "border-[var(--landing-border)] bg-[var(--landing-surface)]"
                }`}
              >
                <div className="flex items-baseline justify-between">
                  <h3 className="m-0 text-[18px] font-semibold text-white">{tier.name}</h3>
                  <span className="font-mono text-[22px] font-bold text-white">{tier.price}</span>
                </div>
                <p className="mt-2 text-[13.5px] text-[var(--landing-muted)]">{tier.description}</p>
                <ul className="mt-4 mb-6 flex-1 list-none space-y-2.5 p-0 text-[13.5px] text-[#cbd5e1]">
                  {tier.points.map((pt) => (
                    <li key={pt} className="flex items-start gap-2">
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#2dd4bf]" />
                      <span>{pt}</span>
                    </li>
                  ))}
                </ul>
                <a
                  href={CONSOLE_URL}
                  className={`inline-flex items-center justify-center rounded-lg px-4 py-2.5 text-[13.5px] font-semibold no-underline transition-colors ${
                    tier.highlighted
                      ? "bg-[#7c5cff] text-white hover:bg-[#6d4aff]"
                      : "border border-white/15 bg-white/5 text-white hover:bg-white/10"
                  }`}
                >
                  {tier.cta}
                </a>
              </div>
            ))}
          </div>
        </section>

        {/* FAQ Section */}
        <section id="faq" className="border-t border-white/8 bg-[#0d1018] px-4 py-20 sm:px-6">
          <div className="mx-auto max-w-3xl">
            <div className="font-mono text-[12px] font-semibold tracking-wider text-[#a78bfa]">
              {copy.faq.eyebrow}
            </div>
            <h2 className="mt-2 mb-8 text-[28px] font-bold tracking-tight text-white sm:text-[32px]">
              {copy.faq.title}
            </h2>

            <div className="space-y-3">
              {copy.faq.items.map((item, idx) => {
                const isOpen = openFaq === idx;
                return (
                  <div
                    key={item.q}
                    className="overflow-hidden rounded-xl border border-[var(--landing-border)] bg-[var(--landing-surface)]"
                  >
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      onClick={() => setOpenFaq((prev) => (prev === idx ? null : idx))}
                      className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left text-[15px] font-medium text-white hover:bg-white/3"
                    >
                      <span>{item.q}</span>
                      <ChevronDown
                        className={`h-4 w-4 shrink-0 text-[var(--landing-muted)] transition-transform ${
                          isOpen ? "rotate-180" : ""
                        }`}
                      />
                    </button>
                    {isOpen && (
                      <div className="border-t border-white/6 px-5 py-4 text-[14px] leading-relaxed text-[var(--landing-muted)]">
                        {item.a}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="border-t border-white/8 bg-[#090b11] px-4 py-10 sm:px-6">
        <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
          <div>
            <div className="text-[15px] font-bold text-white">roomAgent</div>
            <div className="mt-1 text-[13px] text-[var(--landing-muted)]">
              {copy.footer.tagline}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-5 text-[13px] text-[var(--landing-muted)]">
            <a href="#features" className="text-inherit no-underline hover:text-white">
              {copy.nav.product}
            </a>
            <a href="#how-it-works" className="text-inherit no-underline hover:text-white">
              {copy.nav.docs}
            </a>
            <a href="#pricing" className="text-inherit no-underline hover:text-white">
              {copy.nav.pricing}
            </a>
            <a
              href={GITHUB_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="text-inherit no-underline hover:text-white"
            >
              {copy.nav.github}
            </a>
          </div>
        </div>
        <div className="mx-auto mt-6 max-w-6xl border-t border-white/6 pt-5 text-[12px] text-[#64748b]">
          {copy.footer.copyright}
        </div>
      </footer>
    </div>
  );
}
