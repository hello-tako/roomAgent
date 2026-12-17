import { ArrowRight, Check } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { readReferralCode, rememberReferralCode } from "../api/session-probe";
import { AGENT_BRANDS, AgentLogo, type AgentBrandId } from "../shared/agent-logos";
import { CONSOLE_URL, isSignupEnabled } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import { ConvergenceRoomIcon, ProtocolAcpIcon } from "../shared/kumiro-icons";
import { useReducedMotion } from "../shared/motion/tokens";
import { navigateWithTransition } from "../shared/ui";
import { LiveRoomHeroShowcase } from "./LiveRoomHeroShowcase";

const HomeBelowFold = lazy(() => import("./HomeBelowFold"));

const QUICK_CLIENTS: ReadonlyArray<readonly [AgentBrandId, string, string?]> = [
  ["claude", "Claude Code"],
  ["cursor", "Cursor", "Install in Cursor"],
  ["codex", "Codex"],
  ["gemini", "Gemini CLI"],
  ["copilot", "VS Code", "Install in VS Code"],
];

export function HomePage() {
  const { locale, t } = useI18n();
  const ui =
    locale === "vi"
      ? {
          refundNote: "Hoàn tiền 100% trong 14 ngày",
          quickConnect: "Kết nối nhanh MCP",
          transport: "Streamable HTTP MCP",
          copied: "Đã sao chép",
          copyCmd: "Sao chép lệnh",
        }
      : locale === "ja"
        ? {
            refundNote: "14日間100%返金保証",
            quickConnect: "MCP クイック接続",
            transport: "Streamable HTTP MCP",
            copied: "コピー済み",
            copyCmd: "コマンドをコピー",
          }
        : {
            refundNote: "100% refund within 14 days",
            quickConnect: "Quick-connect MCP",
            transport: "Streamable HTTP MCP",
            copied: "Copied",
            copyCmd: "Copy command",
          };
  const reduced = useReducedMotion();
  const navigate = useNavigate();
  const location = useLocation();
  const [quickAgent, setQuickAgent] = useState<AgentBrandId>("claude");
  const [copiedQuick, setCopiedQuick] = useState(false);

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
  }, [location.hash, reduced]);

  useEffect(() => {
    const refParam = new URLSearchParams(location.search).get("ref");
    if (refParam) rememberReferralCode(refParam);
  }, [location.search]);

  const go = (to: string) => navigateWithTransition(navigate, to);
  const signupOpen = isSignupEnabled();
  const rawRef = new URLSearchParams(location.search).get("ref")?.trim() ?? "";
  const activeRef = (/^[A-Za-z0-9_-]{2,64}$/.test(rawRef) ? rawRef : null) ?? readReferralCode();
  const primaryAuthHref = `${CONSOLE_URL}/${signupOpen ? "signup" : "login"}${
    activeRef ? `?ref=${encodeURIComponent(activeRef)}` : ""
  }`;

  const selectedQuick = QUICK_CLIENTS.find((c) => c[0] === quickAgent) ?? QUICK_CLIENTS[0]!;
  const selectedBrand = AGENT_BRANDS[selectedQuick[0]];
  const quickSnippet = selectedBrand.mcpSnippet("JOIN-94");
  const quickDeepLink = selectedBrand.oneClickDeepLink?.();

  const handleCopyQuick = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(quickSnippet).catch(() => undefined);
    }
    setCopiedQuick(true);
    window.setTimeout(() => setCopiedQuick(false), 1800);
  };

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

        <div className="relative mx-auto grid max-w-[1260px] items-center gap-10 px-4 py-14 sm:px-6 lg:grid-cols-[minmax(0,0.96fr)_minmax(0,1.08fr)] lg:gap-12 lg:py-20">
          <div className="relative z-10 min-w-0">
            <div className="inline-flex items-center gap-2 rounded-full border border-[var(--k-accent-border)] bg-[var(--k-surface)] px-3.5 py-1.5 font-mono text-[11.5px] font-semibold text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
              <ConvergenceRoomIcon size={15} />
              <span>{t.hero.badge}</span>
            </div>

            <h1 className="mt-6 text-[38px] leading-[1.04] font-bold tracking-[-0.045em] text-[var(--k-text)] sm:text-[52px] xl:text-[62px]">
              <span className="block">{t.hero.headlineLine1}</span>
              <span className="k-headline-gradient block">{t.hero.headlineLine2}</span>
            </h1>

            <p className="mt-5 max-w-xl text-[15.5px] leading-[1.65] text-[var(--k-text-secondary)] sm:text-[17.5px]">
              {t.hero.subtitle}
            </p>

            <div className="mt-7 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => go(primaryAuthHref)}
                className="k-btn-primary min-h-12 px-6 py-3 text-[14.5px]"
              >
                {signupOpen ? t.hero.ctaPrimary : t.nav.signIn}
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>
              <Link to="/docs" className="k-btn-secondary min-h-12 px-5 py-3 text-[14px]">
                {t.nav.docs}
              </Link>
              <span className="v8-refund-promise">{ui.refundNote}</span>
            </div>

            <div className="mt-7 overflow-hidden rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-2">
                <div className="flex items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-[0.08em] text-[var(--k-text-muted)] uppercase">
                  <ProtocolAcpIcon size={14} className="text-[var(--k-accent)]" />
                  <span>{ui.quickConnect}</span>
                </div>
                <div
                  role="tablist"
                  aria-label="Agent quick-connect clients"
                  className="flex flex-wrap items-center gap-1"
                >
                  {QUICK_CLIENTS.map(([cid, label]) => (
                    <button
                      key={cid}
                      type="button"
                      role="tab"
                      aria-selected={cid === selectedQuick[0]}
                      onClick={() => {
                        setQuickAgent(cid);
                        setCopiedQuick(false);
                      }}
                      className="k-quick-tab k-btn-compact"
                    >
                      <span style={{ color: AGENT_BRANDS[cid].accent }}>
                        <AgentLogo id={cid} size={13} />
                      </span>
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="p-3">
                <pre
                  tabIndex={0}
                  translate="no"
                  aria-label="Quick-connect MCP command"
                  className="notranslate m-0 overflow-x-auto rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-bg)] px-3 py-2.5 font-mono text-[11.5px] leading-relaxed text-[var(--k-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
                >
                  <code>{quickSnippet}</code>
                </pre>

                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                  <span
                    translate="no"
                    className="notranslate font-mono text-[11px] text-[var(--k-text-muted)]"
                  >
                    {ui.transport}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {quickDeepLink && selectedQuick[2] && (
                      <a
                        href={quickDeepLink}
                        className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-1.5 font-mono text-[11.5px] font-semibold text-[var(--k-accent)] transition-colors hover:bg-[var(--k-accent)] hover:text-[var(--k-accent-fg)]"
                      >
                        <span>{selectedQuick[2]}</span>
                        <ArrowRight className="h-3 w-3" aria-hidden="true" />
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={handleCopyQuick}
                      className="k-btn-secondary k-btn-compact px-3 py-1.5 font-mono text-[11.5px]"
                    >
                      {copiedQuick ? (
                        <>
                          <Check
                            className="h-3.5 w-3.5 text-[var(--k-success)]"
                            aria-hidden="true"
                          />
                          <span className="text-[var(--k-success)]">{ui.copied}</span>
                        </>
                      ) : (
                        <span>{ui.copyCmd}</span>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <p className="mt-4 font-mono text-[11.5px] leading-relaxed text-[var(--k-text-muted)]">
              {t.hero.footnote}
            </p>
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
