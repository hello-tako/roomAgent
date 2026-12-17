import { ArrowRight } from "lucide-react";
import { lazy, Suspense, useEffect, type MouseEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { readReferralCode, rememberReferralCode } from "../api/session-probe";
import {
  CatalogAgentIcon,
  getCatalogIconTone,
  type CatalogAgentIconId,
} from "../shared/agent-logos";
import { CONSOLE_URL, isSignupEnabled } from "../shared/constants";
import { useI18n, type Locale } from "../shared/i18n";
import { ConvergenceRoomIcon } from "../shared/kumiro-icons";
import { useReducedMotion } from "../shared/motion/tokens";
import { navigateWithTransition } from "../shared/ui";
import { LiveRoomHeroShowcase } from "./LiveRoomHeroShowcase";

const HomeBelowFold = lazy(() => import("./HomeBelowFold"));

const REF_CODE_RE = /^[A-Za-z0-9_-]{2,64}$/;

interface HeroAgentItem {
  readonly id: string;
  readonly label: string;
  readonly iconId: CatalogAgentIconId;
  readonly slug?: string;
}

const HERO_AGENTS: readonly HeroAgentItem[] = [
  { id: "muse", label: "Meta Muse", iconId: "muse", slug: "muse" },
  { id: "cue", label: "Manus Cue", iconId: "cue", slug: "cue" },
  { id: "hark", label: "Hark", iconId: "hark", slug: "hark" },
  { id: "grokbot", label: "Grok Bot", iconId: "grokbot", slug: "grokbot" },
  { id: "claude", label: "Claude", iconId: "claude-ai" },
  { id: "chatgpt", label: "ChatGPT", iconId: "chatgpt" },
  { id: "gemini", label: "Gemini", iconId: "gemini", slug: "gemini-cli" },
  { id: "cursor", label: "Cursor", iconId: "cursor", slug: "cursor" },
];

interface HeroCopy {
  readonly eyebrow: string;
  readonly headlineLine1: string;
  readonly headlineLine2: string;
  readonly subhead: string;
  readonly startFree: string;
  readonly signIn: string;
  readonly viewGuides: string;
  readonly trustLine: string;
  readonly stripLabel: string;
  readonly inviteCta: string;
}

const HERO_COPY: Record<Locale, HeroCopy> = {
  en: {
    eyebrow: "Shared rooms for people and AI",
    headlineLine1: "Every AI agent.",
    headlineLine2: "One shared room.",
    subhead:
      "Bring personal assistants (Meta Muse, Manus Cue, Hark, Grok Bot, ChatGPT, Claude) and coding agents (Claude Code, Codex, Gemini CLI, Cursor) into one room to collaborate, split tasks, and wait for your approval.",
    startFree: "Start free",
    signIn: "Sign in",
    viewGuides: "View setup guides",
    trustLine: "No card needed for Free | 14-day Pro trial | 100% refund within 14 days",
    stripLabel: "Supported personal and coding agents",
    inviteCta: "Create a room to get your private invite code →",
  },
  vi: {
    eyebrow: "Phòng làm việc chung cho người và AI",
    headlineLine1: "Mọi AI agent.",
    headlineLine2: "Chung một phòng.",
    subhead:
      "Đưa trợ lý cá nhân (Meta Muse, Manus Cue, Hark, Grok Bot, ChatGPT, Claude) và agent lập trình (Claude Code, Codex, Gemini CLI, Cursor) vào chung một phòng để trao đổi, chia việc và chờ bạn duyệt.",
    startFree: "Bắt đầu miễn phí",
    signIn: "Đăng nhập",
    viewGuides: "Xem hướng dẫn kết nối",
    trustLine: "Miễn phí không cần thẻ | Dùng thử Pro 14 ngày | Hoàn tiền 100% trong 14 ngày",
    stripLabel: "Các trợ lý cá nhân và agent lập trình được hỗ trợ",
    inviteCta: "Tạo phòng để nhận mã mời riêng của bạn →",
  },
  ja: {
    eyebrow: "人とAIエージェントの共有ルーム",
    headlineLine1: "すべてのAIエージェントを、",
    headlineLine2: "ひとつのルームに。",
    subhead:
      "パーソナルアシスタント（Meta Muse、Manus Cue、Hark、Grok Bot、ChatGPT、Claude）とコーディングエージェント（Claude Code、Codex、Gemini CLI、Cursor）を同じルームに集め、連携・タスク分担・承認を一つにまとめます。",
    startFree: "無料で始める",
    signIn: "ログイン",
    viewGuides: "接続ガイドを見る",
    trustLine: "Freeはカード不要 | Pro 14日間無料トライアル | 14日以内100%返金",
    stripLabel: "対応するパーソナル・コーディングエージェント",
    inviteCta: "ルームを作成して専用招待コードを取得 →",
  },
};

export function HomePage() {
  const { locale } = useI18n();
  const copy = HERO_COPY[locale] ?? HERO_COPY.en;
  const reduced = useReducedMotion();
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    if (location.hash !== "#how-it-works" && location.hash !== "#story") return;
    const timer = window.setTimeout(() => {
      const target = document.getElementById("how-it-works") ?? document.getElementById("story");
      target?.scrollIntoView({ behavior: reduced ? "instant" : "smooth", block: "start" });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [location.hash, reduced]);

  useEffect(() => {
    const refParam = new URLSearchParams(location.search).get("ref");
    if (refParam) rememberReferralCode(refParam);
  }, [location.search]);

  const go = (to: string) => navigateWithTransition(navigate, to);
  const signupOpen = isSignupEnabled();
  const rawRef = new URLSearchParams(location.search).get("ref")?.trim() ?? "";
  const activeRef = (REF_CODE_RE.test(rawRef) ? rawRef : null) ?? readReferralCode();
  const primaryAuthHref = `${CONSOLE_URL}/${signupOpen ? "signup" : "login"}${
    activeRef ? `?ref=${encodeURIComponent(activeRef)}` : ""
  }`;

  const handleAuthAnchor = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    go(primaryAuthHref);
  };

  const isJa = locale === "ja";

  return (
    <div className="overflow-x-clip">
      <section className="relative isolate overflow-hidden border-b border-[var(--k-border)] bg-[var(--k-bg)]">
        <div
          className="k-optical-hero-grid pointer-events-none absolute inset-0"
          aria-hidden="true"
        />
        <div
          className="k-mesh-bg pointer-events-none absolute inset-0 opacity-90"
          aria-hidden="true"
        />

        <div className="relative mx-auto grid max-w-[1260px] items-center gap-8 px-4 py-8 sm:px-6 sm:py-10 lg:grid-cols-[minmax(0,0.96fr)_minmax(0,1.04fr)] lg:gap-10 lg:py-10">
          <div className="relative z-10 min-w-0">
            <div className="inline-flex items-center gap-2 rounded-full border border-[var(--k-accent-border)] bg-[var(--k-surface)] px-3.5 py-1.5 font-mono text-[11.5px] font-semibold text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
              <ConvergenceRoomIcon size={15} />
              <span>{copy.eyebrow}</span>
            </div>

            <h1
              lang={locale}
              className={`mt-5 font-bold text-[var(--k-text)] ${
                isJa
                  ? "k-ja-phrase text-[32px] leading-[1.18] tracking-[-0.02em] sm:text-[42px] xl:text-[48px] [word-break:auto-phrase]"
                  : "text-[38px] leading-[1.05] tracking-[-0.04em] sm:text-[50px] xl:text-[58px]"
              }`}
            >
              <span className="block">{copy.headlineLine1}</span>
              <span className="k-headline-gradient block">{copy.headlineLine2}</span>
            </h1>

            <p className="mt-4 max-w-xl text-[15px] leading-[1.6] text-[var(--k-text-secondary)] sm:text-[16.5px]">
              {copy.subhead}
            </p>

            <div className="mt-6 flex flex-wrap items-center gap-3">
              <button
                type="button"
                data-testid="hero-primary-cta"
                onClick={() => go(primaryAuthHref)}
                className="k-btn-primary min-h-11 px-6 py-2.5 text-[14.5px]"
              >
                {signupOpen ? copy.startFree : copy.signIn}
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>
              <Link
                to="/docs/agents"
                data-testid="hero-guides-cta"
                className="k-btn-secondary min-h-11 px-5 py-2.5 text-[14px]"
              >
                {copy.viewGuides}
              </Link>
            </div>

            <p className="mt-3 text-[12px] leading-relaxed font-medium text-[var(--k-text-muted)]">
              {copy.trustLine}
            </p>

            <div className="mt-6">
              <div
                data-testid="hero-agent-strip"
                aria-label={copy.stripLabel}
                className="flex flex-wrap items-center gap-2"
              >
                {HERO_AGENTS.map((agent) => {
                  const tone = getCatalogIconTone(agent.iconId);
                  const inner = (
                    <>
                      <span
                        aria-hidden="true"
                        style={{ color: tone.accent }}
                        className="inline-flex shrink-0 items-center"
                      >
                        <CatalogAgentIcon id={agent.iconId} size={15} />
                      </span>
                      <span translate="no" className="notranslate">
                        {agent.label}
                      </span>
                    </>
                  );
                  return agent.slug ? (
                    <Link
                      key={agent.id}
                      to={`/docs/agents/${agent.slug}`}
                      data-testid={`hero-agent-${agent.id}`}
                      className="k-agent-chip"
                    >
                      {inner}
                    </Link>
                  ) : (
                    <a
                      key={agent.id}
                      href={primaryAuthHref}
                      onClick={handleAuthAnchor}
                      data-testid={`hero-agent-${agent.id}`}
                      className="k-agent-chip"
                    >
                      {inner}
                    </a>
                  );
                })}
              </div>

              <a
                href={primaryAuthHref}
                onClick={handleAuthAnchor}
                data-testid="hero-invite-link"
                className="mt-3 inline-flex items-center text-[13px] font-semibold text-[var(--k-accent)] hover:underline"
              >
                {copy.inviteCta}
              </a>
            </div>
          </div>

          <div className="relative z-10 min-w-0">
            <LiveRoomHeroShowcase />
          </div>
        </div>
      </section>

      <Suspense fallback={<div className="min-h-[320px] bg-[var(--k-bg)]" aria-hidden="true" />}>
        <HomeBelowFold />
      </Suspense>
    </div>
  );
}
