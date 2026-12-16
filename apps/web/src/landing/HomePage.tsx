import { m } from "motion/react";
import { ArrowRight, Check, ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { AGENT_BRANDS, AgentLogo, type AgentBrandId } from "../shared/agent-logos";
import { KumiroLogoMark } from "../shared/brand";
import { CONSOLE_URL, PRICING_NUMBERS } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import { ConvergenceRoomIcon, ProtocolAcpIcon } from "../shared/kumiro-icons";
import { useReducedMotion } from "../shared/motion/tokens";
import { Badge, navigateWithTransition } from "../shared/ui";
import { LiveRoomHeroShowcase } from "./LiveRoomHeroShowcase";
import { LandingBelowFold } from "./ScrollStorytelling";

const QUICK_CLIENTS: ReadonlyArray<readonly [AgentBrandId, string, string?]> = [
  ["claude", "Claude Code"],
  ["cursor", "Cursor", "Install in Cursor"],
  ["codex", "Codex"],
  ["gemini", "Gemini CLI"],
  ["copilot", "VS Code", "Install in VS Code"],
];

function PricingCard({
  name,
  desc,
  price,
  unit,
  subnote,
  features,
  cta,
  onSelect,
  variant,
  popularLabel = "Popular",
}: {
  name: string;
  desc: string;
  price: number;
  unit: string;
  subnote: string;
  features: string[];
  cta: string;
  onSelect: () => void;
  variant: "free" | "pro" | "team";
  popularLabel?: string;
}) {
  const isPro = variant === "pro";
  const isTeam = variant === "team";

  return (
    <div className={isPro ? "k-pricing-pro" : "k-card-optical flex flex-col rounded-[22px] p-7"}>
      {isPro && <div className="k-prism-rule absolute inset-x-0 top-0 h-1" aria-hidden="true" />}
      <div className="flex items-center justify-between gap-2">
        <span className="text-[18px] font-bold text-[var(--k-text)]">{name}</span>
        {isPro && <Badge tone="accent">{popularLabel}</Badge>}
      </div>
      <p className="mt-1.5 text-[13.5px] text-[var(--k-text-muted)]">{desc}</p>
      <div className="mt-6 flex items-baseline gap-1.5">
        <span className="font-mono text-[44px] font-bold tracking-tight text-[var(--k-text)] tabular-nums">
          ${price}
        </span>
        <span className="text-[13px] text-[var(--k-text-muted)]">{unit}</span>
      </div>
      <div
        className={`mt-1 font-mono text-[11.5px] font-medium ${
          isPro
            ? "text-[var(--k-accent)]"
            : isTeam
              ? "text-[var(--k-violet)]"
              : "text-[var(--k-text-muted)]"
        }`}
      >
        {subnote}
      </div>
      <ul className="mt-6 flex-1 space-y-3 text-[13.5px] text-[var(--k-text-secondary)]">
        {features.map((feat) => (
          <li key={feat} className="flex items-start gap-2.5">
            <Check
              className={`mt-0.5 h-4 w-4 shrink-0 ${
                isTeam ? "text-[var(--k-violet)]" : "text-[var(--k-accent)]"
              }`}
              aria-hidden="true"
            />
            <span>{feat}</span>
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={onSelect}
        className={
          isPro
            ? "k-btn-primary mt-8 w-full py-3 text-[13.5px]"
            : isTeam
              ? "k-pricing-team-btn"
              : "k-btn-secondary mt-8 w-full py-3 text-[13.5px]"
        }
      >
        {cta}
      </button>
    </div>
  );
}

export function HomePage() {
  const { locale, t } = useI18n();
  const ui =
    locale === "vi"
      ? {
          popular: "Phổ biến",
          refundNote: "Hoàn tiền 100% trong 14 ngày",
          quickConnect: "Kết nối nhanh MCP",
          transport: "Streamable HTTP MCP",
          copied: "Đã sao chép",
          copyCmd: "Sao chép lệnh",
          freeSubnote: "USD · Không cần thẻ",
        }
      : locale === "ja"
        ? {
            popular: "人気",
            refundNote: "14日間100%返金保証",
            quickConnect: "MCP クイック接続",
            transport: "Streamable HTTP MCP",
            copied: "コピー済み",
            copyCmd: "コマンドをコピー",
            freeSubnote: "USD · カード不要",
          }
        : {
            popular: "Popular",
            refundNote: "100% refund within 14 days",
            quickConnect: "Quick-connect MCP",
            transport: "Streamable HTTP MCP",
            copied: "Copied",
            copyCmd: "Copy command",
            freeSubnote: "USD · No card required",
          };
  const reduced = useReducedMotion();
  const navigate = useNavigate();
  const location = useLocation();
  const [yearly, setYearly] = useState(true);
  const [openFaq, setOpenFaq] = useState<number | null>(0);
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

  const go = (to: string) => navigateWithTransition(navigate, to);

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
                onClick={() => go(`${CONSOLE_URL}/signup`)}
                className="k-btn-primary min-h-12 px-6 py-3 text-[14.5px]"
              >
                {t.hero.ctaPrimary}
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

      <LandingBelowFold />

      <section
        id="pricing"
        className="relative z-0 mx-auto max-w-[1240px] scroll-mt-20 px-4 py-24 sm:px-6"
      >
        <div className="text-center">
          <div className="k-eyebrow-row">{t.pricing.eyebrow}</div>
          <h2 className="k-sec-h2">{t.pricing.title}</h2>
          <p className="mx-auto mt-3 max-w-2xl text-[15px] leading-relaxed text-[var(--k-text-secondary)]">
            {t.pricing.subtitle}
          </p>

          <div className="mt-8 inline-flex items-center gap-1 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-1 shadow-[var(--k-shadow-xs)]">
            <button
              type="button"
              aria-pressed={!yearly}
              onClick={() => setYearly(false)}
              className={`k-btn-compact rounded-xl px-4 py-2 text-[13px] font-semibold transition-colors ${
                !yearly
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]"
                  : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
              }`}
            >
              {t.pricing.monthly}
            </button>
            <button
              type="button"
              aria-pressed={yearly}
              onClick={() => setYearly(true)}
              className={`k-btn-compact inline-flex items-center gap-2 rounded-xl px-4 py-2 text-[13px] font-semibold transition-colors ${
                yearly
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]"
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
          initial={{ opacity: reduced ? 1 : 0.72 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.18 }}
          className="mt-12 grid grid-cols-1 gap-6 lg:grid-cols-3"
        >
          <PricingCard
            variant="free"
            name={t.pricing.plans.free.name}
            desc={t.pricing.plans.free.desc}
            price={0}
            unit={t.pricing.perMonth}
            subnote={ui.freeSubnote}
            features={t.pricing.plans.free.features}
            cta={t.pricing.startFree}
            onSelect={() => go(`${CONSOLE_URL}/signup`)}
          />
          <PricingCard
            variant="pro"
            popularLabel={ui.popular}
            name={t.pricing.plans.pro.name}
            desc={t.pricing.plans.pro.desc}
            price={yearly ? PRICING_NUMBERS.proYearlyUsd : PRICING_NUMBERS.proMonthlyUsd}
            unit={yearly ? t.pricing.perYear : t.pricing.perMonth}
            subnote={t.pricing.trialNote}
            features={t.pricing.plans.pro.features}
            cta={t.pricing.startTrial}
            onSelect={() =>
              go(`${CONSOLE_URL}/signup?plan=${yearly ? "pro_yearly" : "pro_monthly"}`)
            }
          />
          <PricingCard
            variant="team"
            name={t.pricing.plans.team.name}
            desc={t.pricing.plans.team.desc}
            price={yearly ? PRICING_NUMBERS.teamYearlyUsd : PRICING_NUMBERS.teamMonthlyUsd}
            unit={yearly ? t.pricing.perSeatYear : t.pricing.perSeatMonth}
            subnote={t.pricing.trialNote}
            features={t.pricing.plans.team.features}
            cta={t.pricing.startTrial}
            onSelect={() =>
              go(`${CONSOLE_URL}/signup?plan=${yearly ? "team_yearly" : "team_monthly"}`)
            }
          />
        </m.div>

        <p className="mt-6 text-center font-mono text-[12px] text-[var(--k-text-muted)]">
          {t.pricing.dodoNote}
        </p>
      </section>

      <section
        id="faq"
        className="border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] py-24"
      >
        <div className="mx-auto max-w-[840px] px-4 sm:px-6">
          <div className="text-center">
            <div className="k-eyebrow-row">{t.faq.eyebrow}</div>
            <h2 className="k-sec-h2">{t.faq.title}</h2>
          </div>

          <div className="mt-10 space-y-3">
            {t.faq.items.map((item, idx) => {
              const isOpen = openFaq === idx;
              return (
                <div key={item.q} className="k-faq-card" data-open={isOpen ? "true" : "false"}>
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setOpenFaq(isOpen ? null : idx)}
                    className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left text-[15px] font-semibold text-[var(--k-text)]"
                  >
                    <span>{item.q}</span>
                    <ChevronDown
                      className={`h-4 w-4 shrink-0 text-[var(--k-text-muted)] transition-transform ${
                        isOpen ? "rotate-180 text-[var(--k-accent)]" : ""
                      }`}
                      aria-hidden="true"
                    />
                  </button>
                  {isOpen && (
                    <div className="border-t border-[var(--k-border)] bg-[var(--k-bg)] px-5 py-4 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
                      {item.a}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-[1240px] px-4 py-24 sm:px-6">
        <div className="k-shader-cta relative isolate overflow-hidden rounded-[28px] border border-[var(--k-accent-border)] px-6 py-16 text-center shadow-[var(--k-shadow-float)] sm:px-12">
          <div
            className="k-grid-bg pointer-events-none absolute inset-0 opacity-60"
            aria-hidden="true"
          />
          <div className="relative z-10 flex flex-col items-center">
            <KumiroLogoMark size={44} />
            <h2 className="k-sec-h2 mt-5 max-w-2xl">{t.finalCta.title}</h2>
            <p className="mt-4 max-w-xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)]">
              {t.finalCta.subtitle}
            </p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => go(`${CONSOLE_URL}/signup`)}
                className="k-btn-primary min-h-12 px-7 py-3.5 text-[14.5px]"
              >
                {t.finalCta.cta}
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>
              <Link to="/pricing" className="k-btn-secondary min-h-12 px-6 py-3.5 text-[14px]">
                {t.nav.pricing}
              </Link>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
