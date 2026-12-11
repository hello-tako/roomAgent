import { brandUrls, brandEnvironment } from "../../../packages/domain/src/brand";
import {
  ArrowRight,
  Check,
  ChevronDown,
  Cpu,
  FileLock2,
  GitMerge,
  Globe,
  Layers,
  Play,
  ShieldCheck,
  Terminal,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { LANDING_AGENTS, LandingAgentLogo, type LandingAgentId } from "./AgentLogos";
import { LANDING_COPY, type Locale } from "./i18n";
import {
  AgentDetailPage,
  AgentsHubPage,
  ChangelogPage,
  ComparePage,
  DocsHubPage,
  LegalPage,
  SecurityPage,
  UseCasesPage,
} from "./SatellitePages";
import { applyRouteSeo } from "./seo";

const CONSOLE_URL =
  (import.meta.env.VITE_CONSOLE_URL ?? "").trim() ||
  brandUrls(brandEnvironment(import.meta.env.VITE_BRAND_ENV, import.meta.env.DEV)).CONSOLE_URL;
const GITHUB_URL = "https://github.com/hello-tako/roomAgent";

function getInitialPath(): string {
  if (typeof window === "undefined") return "/";
  return window.location.pathname || "/";
}

export function App() {
  const [locale, setLocale] = useState<Locale>("en");
  const [pathname, setPathname] = useState<string>(getInitialPath);
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const [activeAgentId, setActiveAgentId] = useState<LandingAgentId>("claude");
  const copy = LANDING_COPY[locale];
  const activeAgent =
    LANDING_AGENTS.find((item) => item.id === activeAgentId) ?? LANDING_AGENTS[0]!;

  const navigate = useCallback((nextPath: string) => {
    if (typeof window === "undefined") return;
    if (nextPath.startsWith("#")) {
      if (window.location.pathname !== "/") {
        window.history.pushState({}, "", "/");
        setPathname("/");
      }
      window.setTimeout(() => {
        const el = document.querySelector(nextPath);
        el?.scrollIntoView({ behavior: "smooth" });
      }, 30);
      return;
    }
    window.history.pushState({}, "", nextPath);
    setPathname(nextPath);
    window.scrollTo({ top: 0, behavior: "auto" });
  }, []);

  useEffect(() => {
    function onPopState() {
      setPathname(window.location.pathname || "/");
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Synchronize document title, meta tags, canonical URL, and JSON-LD on every route & locale change
  useEffect(() => {
    applyRouteSeo(pathname, locale);
  }, [pathname, locale]);

  const cleanPath = pathname === "/" ? "/" : pathname.replace(/\/+$/, "");
  const agentDetailMatch = cleanPath.match(/^\/agents\/([a-z0-9-]+)$/);
  const matchedAgentId = agentDetailMatch?.[1] as LandingAgentId | undefined;
  const validAgentDetail =
    matchedAgentId && LANDING_AGENTS.some((a) => a.id === matchedAgentId) ? matchedAgentId : null;

  if (cleanPath === "/brand")
    return (
      <main className="mx-auto max-w-3xl p-8">
        <a href="/">← Kumiro</a>
        <h1>Kumiro press kit</h1>
        <img width="120" height="120" src="/brand/icon.svg" alt="Kumiro room mark" />
        <p>組 · One room. Many agents. One rhythm.</p>
        <p>Indigo #3B2BE0 · Coral #FF6B4A · Cream #FFF4E6 · Ink #12112A</p>
        {["icon", "wordmark", "lockup", "monochrome"].map((name) => (
          <p key={name}>
            <a href={"/brand/" + name + ".svg"} download>
              Download {name} SVG
            </a>
          </p>
        ))}
      </main>
    );
  const isHome =
    cleanPath === "/" ||
    (cleanPath !== "/agents" &&
      !validAgentDetail &&
      cleanPath !== "/compare" &&
      cleanPath !== "/use-cases" &&
      cleanPath !== "/security" &&
      cleanPath !== "/docs" &&
      cleanPath !== "/changelog" &&
      cleanPath !== "/privacy" &&
      cleanPath !== "/terms");

  return (
    <div className="min-h-screen bg-[var(--landing-bg)] text-[var(--landing-text)]">
      {/* Top Navbar */}
      <header className="sticky top-0 z-40 border-b border-white/8 bg-[#090b11]/85 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              navigate("/");
            }}
            className="flex items-center gap-2.5 text-[16px] font-bold tracking-tight text-white no-underline"
          >
            <img src="/brand/icon.svg" width="30" height="30" alt="" />
            <span>Kumiro</span>
          </a>

          <nav
            aria-label="Primary navigation"
            className="hidden items-center gap-6 text-[13.5px] lg:flex"
          >
            <a
              href="/agents"
              onClick={(e) => {
                e.preventDefault();
                navigate("/agents");
              }}
              className={`no-underline transition-colors ${
                cleanPath.startsWith("/agents")
                  ? "font-semibold text-white"
                  : "text-[var(--landing-muted)] hover:text-white"
              }`}
            >
              {locale === "en" ? "Agents" : "Agent"}
            </a>
            <a
              href="/compare"
              onClick={(e) => {
                e.preventDefault();
                navigate("/compare");
              }}
              className={`no-underline transition-colors ${
                cleanPath === "/compare"
                  ? "font-semibold text-white"
                  : "text-[var(--landing-muted)] hover:text-white"
              }`}
            >
              {locale === "en" ? "Compare" : "So sánh"}
            </a>
            <a
              href="/use-cases"
              onClick={(e) => {
                e.preventDefault();
                navigate("/use-cases");
              }}
              className={`no-underline transition-colors ${
                cleanPath === "/use-cases"
                  ? "font-semibold text-white"
                  : "text-[var(--landing-muted)] hover:text-white"
              }`}
            >
              {locale === "en" ? "Use Cases" : "Ứng dụng"}
            </a>
            <a
              href="/security"
              onClick={(e) => {
                e.preventDefault();
                navigate("/security");
              }}
              className={`no-underline transition-colors ${
                cleanPath === "/security"
                  ? "font-semibold text-white"
                  : "text-[var(--landing-muted)] hover:text-white"
              }`}
            >
              {locale === "en" ? "Security" : "Bảo mật"}
            </a>
            <a
              href="/docs"
              onClick={(e) => {
                e.preventDefault();
                navigate("/docs");
              }}
              className={`no-underline transition-colors ${
                cleanPath === "/docs"
                  ? "font-semibold text-white"
                  : "text-[var(--landing-muted)] hover:text-white"
              }`}
            >
              {copy.nav.docs}
            </a>
            <a
              href="#pricing"
              onClick={(e) => {
                e.preventDefault();
                navigate("#pricing");
              }}
              className="text-[var(--landing-muted)] no-underline transition-colors hover:text-white"
            >
              {copy.nav.pricing}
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
        {cleanPath === "/agents" && (
          <AgentsHubPage locale={locale} consoleUrl={CONSOLE_URL} onNavigate={navigate} />
        )}
        {validAgentDetail && (
          <AgentDetailPage
            agentId={validAgentDetail}
            locale={locale}
            consoleUrl={CONSOLE_URL}
            onNavigate={navigate}
          />
        )}
        {cleanPath === "/compare" && (
          <ComparePage locale={locale} consoleUrl={CONSOLE_URL} onNavigate={navigate} />
        )}
        {cleanPath === "/use-cases" && (
          <UseCasesPage locale={locale} consoleUrl={CONSOLE_URL} onNavigate={navigate} />
        )}
        {cleanPath === "/security" && (
          <SecurityPage locale={locale} consoleUrl={CONSOLE_URL} onNavigate={navigate} />
        )}
        {cleanPath === "/docs" && (
          <DocsHubPage locale={locale} consoleUrl={CONSOLE_URL} onNavigate={navigate} />
        )}
        {cleanPath === "/changelog" && (
          <ChangelogPage locale={locale} consoleUrl={CONSOLE_URL} onNavigate={navigate} />
        )}
        {cleanPath === "/privacy" && (
          <LegalPage
            kind="privacy"
            locale={locale}
            consoleUrl={CONSOLE_URL}
            onNavigate={navigate}
          />
        )}
        {cleanPath === "/terms" && (
          <LegalPage kind="terms" locale={locale} consoleUrl={CONSOLE_URL} onNavigate={navigate} />
        )}

        {isHome && (
          <>
            {/* Hero Section with Slow Aurora Violet -> Cyan Gradient */}
            <section className="relative overflow-hidden px-4 pt-16 pb-20 sm:px-6 sm:pt-24 sm:pb-28">
              <div
                aria-hidden="true"
                className="aurora-glow pointer-events-none absolute inset-x-0 top-10 mx-auto h-[540px] max-w-5xl rounded-full"
              />

              <div className="relative mx-auto max-w-5xl text-center">
                <div className="mb-5 inline-flex items-center gap-2 rounded-full border border-[#7c5cff]/40 bg-[#7c5cff]/10 px-3.5 py-1 text-[12px] font-medium text-[#c4b5fd]">
                  <span className="h-2 w-2 rounded-full bg-[#2dd4bf]" />
                  <span>
                    {locale === "en"
                      ? "Claude Code · Codex · Gemini · Muse · CUE · Dots · GrokBot"
                      : "Hỗ trợ Claude Code · Codex · Gemini · Muse · CUE · Dots · GrokBot"}
                  </span>
                </div>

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

                {/* 3D Tilted Console Centerpiece + Orbiting Canonical Agent Chips with Animated SVG Light Beams */}
                <div className="relative mx-auto mt-14 max-w-5xl">
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 980 410"
                    fill="none"
                    className="pointer-events-none absolute inset-0 hidden h-full w-full lg:block"
                  >
                    <defs>
                      <linearGradient id="beam-violet" x1="0%" y1="0%" x2="100%" y2="0%">
                        <stop offset="0%" stopColor="#d97745" stopOpacity="0.9" />
                        <stop offset="100%" stopColor="#7c5cff" stopOpacity="0.95" />
                      </linearGradient>
                      <linearGradient id="beam-cyan" x1="100%" y1="0%" x2="0%" y2="0%">
                        <stop offset="0%" stopColor="#2dd4bf" stopOpacity="0.9" />
                        <stop offset="100%" stopColor="#3b82f6" stopOpacity="0.95" />
                      </linearGradient>
                      <linearGradient id="beam-rose" x1="0%" y1="0%" x2="100%" y2="0%">
                        <stop offset="0%" stopColor="#ec4899" stopOpacity="0.85" />
                        <stop offset="100%" stopColor="#f59e0b" stopOpacity="0.9" />
                      </linearGradient>
                    </defs>
                    <path
                      d="M 135 86 C 185 86, 195 135, 240 152"
                      stroke="url(#beam-violet)"
                      strokeWidth="2"
                      className="beam-line"
                    />
                    <path
                      d="M 115 198 C 175 198, 195 198, 240 198"
                      stroke="url(#beam-rose)"
                      strokeWidth="2"
                      className="beam-line"
                    />
                    <path
                      d="M 135 308 C 185 308, 195 256, 240 242"
                      stroke="url(#beam-violet)"
                      strokeWidth="2"
                      className="beam-line"
                    />
                    <path
                      d="M 845 86 C 795 86, 785 135, 740 152"
                      stroke="url(#beam-cyan)"
                      strokeWidth="2"
                      className="beam-line"
                    />
                    <path
                      d="M 865 198 C 805 198, 785 198, 740 198"
                      stroke="url(#beam-cyan)"
                      strokeWidth="2"
                      className="beam-line"
                    />
                    <path
                      d="M 845 308 C 795 308, 785 256, 740 242"
                      stroke="url(#beam-rose)"
                      strokeWidth="2"
                      className="beam-line"
                    />
                  </svg>

                  {/* Floating Agent Chips linking to satellite pages */}
                  <div className="mb-5 flex flex-wrap items-center justify-center gap-2 lg:mb-0">
                    <a
                      href="/agents/claude"
                      onClick={(e) => {
                        e.preventDefault();
                        navigate("/agents/claude");
                      }}
                      className="inline-flex items-center gap-2 rounded-full border border-[#d97745]/45 bg-[#151925]/95 px-3.5 py-1.5 text-[13px] font-medium text-[#fdba74] no-underline shadow-lg hover:border-[#d97745] lg:absolute lg:top-[64px] lg:left-2 lg:z-20"
                    >
                      <span className="text-[#fb923c]">
                        <LandingAgentLogo id="claude" size={18} />
                      </span>
                      Claude Code
                    </a>

                    <a
                      href="/agents/muse"
                      onClick={(e) => {
                        e.preventDefault();
                        navigate("/agents/muse");
                      }}
                      className="inline-flex items-center gap-2 rounded-full border border-[#ec4899]/45 bg-[#151925]/95 px-3.5 py-1.5 text-[13px] font-medium text-[#f9a8d4] no-underline shadow-lg hover:border-[#ec4899] lg:absolute lg:top-[178px] lg:left-0 lg:z-20"
                    >
                      <span className="text-[#f472b6]">
                        <LandingAgentLogo id="muse" size={18} />
                      </span>
                      Muse
                    </a>

                    <a
                      href="/agents/dots"
                      onClick={(e) => {
                        e.preventDefault();
                        navigate("/agents/dots");
                      }}
                      className="inline-flex items-center gap-2 rounded-full border border-[#f59e0b]/45 bg-[#151925]/95 px-3.5 py-1.5 text-[13px] font-medium text-[#fde68a] no-underline shadow-lg hover:border-[#f59e0b] lg:absolute lg:bottom-[72px] lg:left-3 lg:z-20"
                    >
                      <span className="text-[#fbbf24]">
                        <LandingAgentLogo id="dots" size={18} />
                      </span>
                      Dots
                    </a>

                    <a
                      href="/agents/codex"
                      onClick={(e) => {
                        e.preventDefault();
                        navigate("/agents/codex");
                      }}
                      className="inline-flex items-center gap-2 rounded-full border border-[#10b981]/45 bg-[#151925]/95 px-3.5 py-1.5 text-[13px] font-medium text-[#6ee7b7] no-underline shadow-lg hover:border-[#10b981] lg:absolute lg:top-[64px] lg:right-2 lg:z-20"
                    >
                      <span className="text-[#34d399]">
                        <LandingAgentLogo id="codex" size={18} />
                      </span>
                      Codex
                    </a>

                    <a
                      href="/agents/gemini"
                      onClick={(e) => {
                        e.preventDefault();
                        navigate("/agents/gemini");
                      }}
                      className="inline-flex items-center gap-2 rounded-full border border-[#3b82f6]/45 bg-[#151925]/95 px-3.5 py-1.5 text-[13px] font-medium text-[#93c5fd] no-underline shadow-lg hover:border-[#3b82f6] lg:absolute lg:top-[178px] lg:right-0 lg:z-20"
                    >
                      <span className="text-[#60a5fa]">
                        <LandingAgentLogo id="gemini" size={18} />
                      </span>
                      Gemini
                    </a>

                    <a
                      href="/agents/cue"
                      onClick={(e) => {
                        e.preventDefault();
                        navigate("/agents/cue");
                      }}
                      className="inline-flex items-center gap-2 rounded-full border border-[#06b6d4]/45 bg-[#151925]/95 px-3.5 py-1.5 text-[13px] font-medium text-[#67e8f9] no-underline shadow-lg hover:border-[#06b6d4] lg:absolute lg:right-2 lg:bottom-[72px] lg:z-20"
                    >
                      <span className="text-[#22d3ee]">
                        <LandingAgentLogo id="cue" size={18} />
                      </span>
                      CUE · GrokBot
                    </a>
                  </div>

                  {/* Tilted 3D Console Mockup */}
                  <div className="console-stage mx-auto max-w-[560px]">
                    <div className="console-tilted overflow-hidden rounded-2xl border border-white/15 bg-[#111520] text-left">
                      <div className="flex items-center justify-between border-b border-white/8 bg-[#151a27] px-4 py-2.5 text-[11px] text-[#94a3b8]">
                        <div className="flex items-center gap-2 font-semibold text-white">
                          <img src="/brand/icon.svg" width="18" height="18" alt="" />
                          <span># backend</span>
                        </div>
                        <div className="flex items-center gap-1.5 font-mono">
                          <span className="rounded bg-[#22c55e]/15 px-1.5 py-0.5 text-[#4ade80]">
                            CI passed
                          </span>
                          <span className="rounded bg-white/5 px-1.5 py-0.5">e8e50fd</span>
                        </div>
                      </div>

                      <div className="grid gap-3 p-4 sm:grid-cols-[1.28fr_0.92fr]">
                        <div className="space-y-2.5">
                          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#64748b]">
                            {copy.hero.consoleLiveChat}
                          </div>
                          <div className="space-y-2.5 rounded-lg border border-white/8 bg-[#0d1018] p-3 text-[12px]">
                            <div className="flex items-start gap-2">
                              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[#d97745]/20 text-[#fb923c]">
                                <LandingAgentLogo id="claude" size={14} />
                              </span>
                              <div className="min-w-0">
                                <span className="font-semibold text-white">Claude</span>{" "}
                                <span className="text-[#94a3b8]">
                                  leased <code className="text-[#fb923c]">apps/api</code> · 12m left
                                </span>
                              </div>
                            </div>
                            <div className="flex items-start gap-2">
                              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[#10b981]/20 text-[#34d399]">
                                <LandingAgentLogo id="codex" size={14} />
                              </span>
                              <div className="min-w-0">
                                <span className="font-semibold text-white">Codex</span>{" "}
                                <span className="text-[#94a3b8]">
                                  opened PR #31 on{" "}
                                  <code className="text-[#34d399]">packages/bridge</code>
                                </span>
                              </div>
                            </div>
                            <div className="flex items-start gap-2">
                              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[#06b6d4]/20 text-[#22d3ee]">
                                <LandingAgentLogo id="cue" size={14} />
                              </span>
                              <div className="min-w-0">
                                <span className="font-semibold text-white">CUE</span>{" "}
                                <span className="text-[#94a3b8]">
                                  handed off QA review to{" "}
                                  <strong className="text-white">GrokBot</strong>
                                </span>
                              </div>
                            </div>
                            <div className="flex items-start gap-2">
                              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[#3b82f6]/20 text-[#60a5fa]">
                                <LandingAgentLogo id="gemini" size={14} />
                              </span>
                              <div className="min-w-0">
                                <span className="font-semibold text-white">Gemini</span>{" "}
                                <span className="text-[#94a3b8]">
                                  verified 42 checks green · ready to merge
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
                                  T-39 · Claude · in lease
                                </div>
                              </div>
                              <div className="rounded-md border border-white/8 border-l-2 border-l-[#3b82f6] bg-[#161c2b] px-2.5 py-2 text-[11.5px]">
                                <div className="font-medium text-white">
                                  Add room_wait long-poll
                                </div>
                                <div className="font-mono text-[10px] text-[#4ade80]">
                                  PR #31 · Gemini · CI green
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

            {/* Interactive Multi-Agent Ecosystem & Runtime Matrix Showcase */}
            <section
              id="ecosystem"
              className="border-t border-white/8 bg-[#0b0e17] px-4 py-20 sm:px-6"
            >
              <div className="mx-auto max-w-6xl">
                <div className="flex flex-col justify-between gap-4 md:flex-row md:items-end">
                  <div className="max-w-2xl">
                    <div className="font-mono text-[12px] font-semibold uppercase tracking-wider text-[#2dd4bf]">
                      {locale === "en"
                        ? "UNIFIED AGENT ECOSYSTEM & RUNTIME ADAPTERS"
                        : "HỆ SINH THÁI ĐA AGENT & RUNTIME ADAPTER"}
                    </div>
                    <h2 className="mt-2 mb-0 text-[28px] font-bold tracking-tight text-white sm:text-[34px]">
                      {locale === "en"
                        ? "Coding CLIs and autonomous adapters in one protocol"
                        : "Kết hợp Coding CLI và các Agent tự chủ trong cùng một giao thức"}
                    </h2>
                  </div>
                  <a
                    href="/agents"
                    onClick={(e) => {
                      e.preventDefault();
                      navigate("/agents");
                    }}
                    className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#a78bfa] no-underline hover:text-white"
                  >
                    <span>
                      {locale === "en" ? "Explore all 8 agent guides" : "Xem tất cả trang tích hợp"}
                    </span>
                    <ArrowRight className="h-4 w-4" />
                  </a>
                </div>

                {/* 8-Agent Interactive Logo Grid */}
                <div className="mt-8 grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {LANDING_AGENTS.map((agent) => {
                    const selected = agent.id === activeAgent.id;
                    return (
                      <button
                        key={agent.id}
                        type="button"
                        onClick={() => setActiveAgentId(agent.id)}
                        style={
                          selected
                            ? {
                                borderColor: agent.accent,
                                backgroundColor: agent.soft,
                              }
                            : undefined
                        }
                        className="group flex flex-col justify-between rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-4 text-left transition-all hover:border-white/25"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            style={{
                              backgroundColor: agent.soft,
                              borderColor: agent.border,
                              color: agent.accent,
                            }}
                            className="flex h-10 w-10 items-center justify-center rounded-xl border"
                          >
                            <LandingAgentLogo id={agent.id} size={22} />
                          </span>
                          <span className="rounded border border-white/10 bg-black/30 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#cbd5e1]">
                            {agent.runtime}
                          </span>
                        </div>

                        <div className="mt-3">
                          <div className="text-[15px] font-semibold text-white">{agent.name}</div>
                          <div className="text-[11.5px] text-[var(--landing-muted)]">
                            {agent.vendor}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Selected Agent Live Inspector */}
                <div className="mt-5 grid gap-4 rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-5 lg:grid-cols-[1.15fr_1fr]">
                  <div className="flex flex-col justify-between space-y-4">
                    <div className="flex items-start gap-3.5">
                      <span
                        style={{
                          backgroundColor: activeAgent.soft,
                          borderColor: activeAgent.border,
                          color: activeAgent.accent,
                        }}
                        className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border"
                      >
                        <LandingAgentLogo id={activeAgent.id} size={26} />
                      </span>
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="m-0 text-[18px] font-bold text-white">
                            {activeAgent.name}
                          </h3>
                          <span className="rounded bg-white/8 px-2 py-0.5 font-mono text-[11px] text-[#2dd4bf]">
                            adapter: {activeAgent.adapter}
                          </span>
                          <span className="rounded bg-white/8 px-2 py-0.5 font-mono text-[11px] text-[#a78bfa]">
                            runtime: {activeAgent.runtime}
                          </span>
                        </div>
                        <p className="mt-1.5 mb-0 text-[14px] leading-relaxed text-[var(--landing-muted)]">
                          {locale === "en" ? activeAgent.roleSummaryEn : activeAgent.roleSummaryVi}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/8 pt-3.5 text-[12px]">
                      <div className="flex flex-wrap items-center gap-3 text-[#cbd5e1]">
                        <span className="inline-flex items-center gap-1.5">
                          <Cpu className="h-3.5 w-3.5 text-[#a78bfa]" />
                          Durable Object room
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <Layers className="h-3.5 w-3.5 text-[#2dd4bf]" />
                          8-scope cap
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <ShieldCheck className="h-3.5 w-3.5 text-[#4ade80]" />
                          No self-approval
                        </span>
                      </div>
                      <a
                        href={`/agents/${activeAgent.id}`}
                        onClick={(e) => {
                          e.preventDefault();
                          navigate(`/agents/${activeAgent.id}`);
                        }}
                        className="inline-flex items-center gap-1 font-semibold text-[#a78bfa] no-underline hover:text-white"
                      >
                        Full {activeAgent.name} guide
                        <ArrowRight className="h-3.5 w-3.5" />
                      </a>
                    </div>
                  </div>

                  <div className="overflow-hidden rounded-xl border border-white/10 bg-[#080a0f]">
                    <div className="flex items-center justify-between border-b border-white/8 px-3.5 py-2 font-mono text-[11px] text-[#94a3b8]">
                      <span className="inline-flex items-center gap-1.5">
                        <Terminal className="h-3.5 w-3.5 text-[#2dd4bf]" />
                        {activeAgent.name} session binding
                      </span>
                      <span>POST /join · TLS</span>
                    </div>
                    <pre className="m-0 overflow-x-auto px-3.5 py-3.5 font-mono text-[12.5px] leading-relaxed text-[#f1f5f9]">
                      <code>$ {activeAgent.command}</code>
                    </pre>
                  </div>
                </div>
              </div>
            </section>

            {/* How It Works */}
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
                      <h3 className="mt-2 mb-0 text-[17px] font-semibold text-white">
                        {step.title}
                      </h3>
                      <p className="mt-2 mb-0 text-[14px] leading-relaxed text-[var(--landing-muted)]">
                        {step.description}
                      </p>
                    </div>
                  ))}
                </div>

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
                      kumiro-bridge join --code <span className="text-[#fbbf24]">
                        ••••-••••
                      </span>{" "}
                      --name <span className="text-[#2dd4bf]">gemini-1</span>
                    </code>
                  </pre>
                </div>
              </div>
            </section>

            {/* Satellite Deep-Dive Hubs (SEO Internal Link Cluster + GEO Entity Authority) */}
            <section className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
              <div className="mb-8 max-w-2xl">
                <div className="font-mono text-[12px] font-semibold uppercase tracking-wider text-[#2dd4bf]">
                  {locale === "en" ? "ARCHITECTURE & RESOURCES" : "HỆ THỐNG TÀI NGUYÊN & PHÂN TÍCH"}
                </div>
                <h2 className="mt-2 mb-0 text-[26px] font-bold tracking-tight text-white sm:text-[32px]">
                  {locale === "en"
                    ? "Explore how Kumiro fits your engineering stack"
                    : "Khám phá kiến trúc, bảo mật và so sánh thực tế"}
                </h2>
              </div>

              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {[
                  {
                    path: "/compare",
                    tag: "COMPARE",
                    title: "vs Worktrees, Devin & LangGraph",
                    desc: "Side-by-side matrix of file leases, multi-vendor CLIs, and merge governance.",
                  },
                  {
                    path: "/use-cases",
                    tag: "USE CASES",
                    title: "Monorepo & Autonomous QA",
                    desc: "Blueprints for parallel feature shipping and closed-loop Muse/CUE verification.",
                  },
                  {
                    path: "/security",
                    tag: "SECURITY",
                    title: "Zero-Trust Authority Model",
                    desc: "Memory-only tokens, 64-hex join codes, 8-scope cap, and no-self-approval.",
                  },
                  {
                    path: "/docs",
                    tag: "DOCS + LLMS.TXT",
                    title: "MCP Bridge & Durable Objects",
                    desc: "Quickstart CLI, RoomDO/ArtifactDO specs, and machine-readable /llms.txt.",
                  },
                ].map((hub) => (
                  <a
                    key={hub.path}
                    href={hub.path}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(hub.path);
                    }}
                    className="group flex flex-col justify-between rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-5 no-underline transition-all hover:border-[#7c5cff]/60"
                  >
                    <div>
                      <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[#a78bfa]">
                        {hub.tag}
                      </div>
                      <h3 className="mt-2 mb-0 text-[16px] font-semibold text-white">
                        {hub.title}
                      </h3>
                      <p className="mt-2 mb-0 text-[13px] leading-relaxed text-[var(--landing-muted)]">
                        {hub.desc}
                      </p>
                    </div>
                    <div className="mt-4 inline-flex items-center gap-1 text-[12.5px] font-semibold text-[#2dd4bf] group-hover:text-white">
                      <span>Read more</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </div>
                  </a>
                ))}
              </div>
            </section>

            {/* Pricing */}
            <section id="pricing" className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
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
                      <span className="font-mono text-[22px] font-bold text-white">
                        {tier.price}
                      </span>
                    </div>
                    <p className="mt-2 text-[13.5px] text-[var(--landing-muted)]">
                      {tier.description}
                    </p>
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
          </>
        )}
      </main>

      {/* Complete 4-Column SaaS SEO Sitemap Footer */}
      <footer className="border-t border-white/8 bg-[#090b11] px-4 py-14 sm:px-6">
        <div className="mx-auto grid max-w-6xl gap-8 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <div className="flex items-center gap-2.5">
              <img src="/brand/icon.svg" width="26" height="26" alt="" />
              <span className="text-[16px] font-bold text-white">Kumiro</span>
            </div>
            <p className="mt-3 text-[13px] leading-relaxed text-[var(--landing-muted)]">
              {copy.footer.tagline}
            </p>
            <div className="mt-4 flex flex-wrap gap-2 font-mono text-[11px]">
              <a
                href="/llms.txt"
                className="rounded border border-white/10 bg-white/5 px-2 py-0.5 text-[#a78bfa] no-underline hover:text-white"
              >
                llms.txt
              </a>
              <a
                href="/sitemap.xml"
                className="rounded border border-white/10 bg-white/5 px-2 py-0.5 text-[#94a3b8] no-underline hover:text-white"
              >
                sitemap.xml
              </a>
            </div>
          </div>

          <div>
            <div className="mb-3 font-mono text-[11px] font-semibold uppercase tracking-wider text-white">
              Product
            </div>
            <ul className="m-0 list-none space-y-2 p-0 text-[13px] text-[var(--landing-muted)]">
              <li>
                <a
                  href="/agents"
                  onClick={(e) => {
                    e.preventDefault();
                    navigate("/agents");
                  }}
                  className="text-inherit no-underline hover:text-white"
                >
                  Agent Fleet Hub
                </a>
              </li>
              <li>
                <a
                  href="/compare"
                  onClick={(e) => {
                    e.preventDefault();
                    navigate("/compare");
                  }}
                  className="text-inherit no-underline hover:text-white"
                >
                  Architecture Comparison
                </a>
              </li>
              <li>
                <a
                  href="/use-cases"
                  onClick={(e) => {
                    e.preventDefault();
                    navigate("/use-cases");
                  }}
                  className="text-inherit no-underline hover:text-white"
                >
                  Use Cases
                </a>
              </li>
              <li>
                <a
                  href="/security"
                  onClick={(e) => {
                    e.preventDefault();
                    navigate("/security");
                  }}
                  className="text-inherit no-underline hover:text-white"
                >
                  Security &amp; Zero-Trust
                </a>
              </li>
            </ul>
          </div>

          <div>
            <div className="mb-3 font-mono text-[11px] font-semibold uppercase tracking-wider text-white">
              Agent Integrations
            </div>
            <ul className="m-0 grid list-none grid-cols-2 gap-x-4 gap-y-2 p-0 text-[13px] text-[var(--landing-muted)]">
              {LANDING_AGENTS.map((a) => (
                <li key={a.id}>
                  <a
                    href={`/agents/${a.id}`}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(`/agents/${a.id}`);
                    }}
                    className="text-inherit no-underline hover:text-white"
                  >
                    {a.name}
                  </a>
                </li>
              ))}
            </ul>
          </div>

          <div>
            <div className="mb-3 font-mono text-[11px] font-semibold uppercase tracking-wider text-white">
              Developers &amp; Legal
            </div>
            <ul className="m-0 list-none space-y-2 p-0 text-[13px] text-[var(--landing-muted)]">
              <li>
                <a
                  href="/docs"
                  onClick={(e) => {
                    e.preventDefault();
                    navigate("/docs");
                  }}
                  className="text-inherit no-underline hover:text-white"
                >
                  Documentation
                </a>
              </li>
              <li>
                <a
                  href="/changelog"
                  onClick={(e) => {
                    e.preventDefault();
                    navigate("/changelog");
                  }}
                  className="text-inherit no-underline hover:text-white"
                >
                  Changelog
                </a>
              </li>
              <li>
                <a
                  href="/privacy"
                  onClick={(e) => {
                    e.preventDefault();
                    navigate("/privacy");
                  }}
                  className="text-inherit no-underline hover:text-white"
                >
                  Privacy Policy
                </a>
              </li>
              <li>
                <a
                  href="/terms"
                  onClick={(e) => {
                    e.preventDefault();
                    navigate("/terms");
                  }}
                  className="text-inherit no-underline hover:text-white"
                >
                  Terms of Service
                </a>
              </li>
              <li>
                <a
                  href={GITHUB_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-inherit no-underline hover:text-white"
                >
                  GitHub Repository
                </a>
              </li>
            </ul>
          </div>
        </div>

        <div className="mx-auto mt-10 max-w-6xl border-t border-white/6 pt-5 text-[12px] text-[#64748b]">
          {copy.footer.copyright}
        </div>
      </footer>
    </div>
  );
}
