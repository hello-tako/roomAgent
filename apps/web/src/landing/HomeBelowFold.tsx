import { ArrowRight, Check, ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { PLANS, formatUsd } from "../../../../packages/domain/src/plans";
import { readReferralCode, rememberReferralCode } from "../api/session-probe";
import { KumiroLogoMark } from "../shared/brand";
import { CONSOLE_URL, isSignupEnabled, PRICING_NUMBERS } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import { Badge, navigateWithTransition } from "../shared/ui";
import { LandingBelowFold } from "./ScrollStorytelling";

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
    <div
      data-testid={`home-pricing-card-${variant}`}
      className={isPro ? "k-pricing-pro" : "k-card-optical flex flex-col rounded-[22px] p-7"}
    >
      {isPro && <div className="k-prism-rule absolute inset-x-0 top-0 h-1" aria-hidden="true" />}
      <div className="flex items-center justify-between gap-2">
        <span className="text-[18px] font-bold text-[var(--k-text)]">{name}</span>
        {isPro && <Badge tone="accent">{popularLabel}</Badge>}
      </div>
      <p className="mt-1.5 text-[13.5px] text-[var(--k-text-muted)]">{desc}</p>
      <div className="mt-6 flex items-baseline gap-1.5">
        <span className="font-mono text-[44px] font-bold tracking-tight text-[var(--k-text)] tabular-nums">
          {formatUsd(price)}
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

const REF_CODE_RE = /^[A-Za-z0-9_-]{2,64}$/;

export default function HomeBelowFold() {
  const { locale, t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();
  const [yearly, setYearly] = useState(true);
  const [openFaq, setOpenFaq] = useState<number | null>(0);

  useEffect(() => {
    const refParam = new URLSearchParams(location.search).get("ref");
    if (refParam) rememberReferralCode(refParam);
  }, [location.search]);

  const signupOpen = isSignupEnabled();
  const rawRef = new URLSearchParams(location.search).get("ref")?.trim() ?? "";
  const activeRef = (REF_CODE_RE.test(rawRef) ? rawRef : null) ?? readReferralCode();
  const pricingAuthHref = (plan?: string) => {
    const qs = new URLSearchParams();
    if (plan) qs.set("plan", plan);
    if (activeRef) qs.set("ref", activeRef);
    const query = qs.toString();
    return `${CONSOLE_URL}/${signupOpen ? "signup" : "login"}${query ? `?${query}` : ""}`;
  };

  const ui =
    locale === "vi"
      ? {
          popular: "Phổ biến",
          freeSubnote: `${PLANS.free.currency} · Không cần thẻ`,
          teamMinSeats: `Tối thiểu ${PLANS.team.minSeats} seat`,
        }
      : locale === "ja"
        ? {
            popular: "人気",
            freeSubnote: `${PLANS.free.currency} · カード不要`,
            teamMinSeats: `最小${PLANS.team.minSeats}シート`,
          }
        : {
            popular: "Popular",
            freeSubnote: `${PLANS.free.currency} · No card required`,
            teamMinSeats: `Min ${PLANS.team.minSeats} seats`,
          };

  const go = (to: string) => navigateWithTransition(navigate, to);

  return (
    <>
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
            ? `Yearly: Pro ${formatUsd(PRICING_NUMBERS.proYearlyUsd)}/year, Team ${formatUsd(PRICING_NUMBERS.teamYearlyUsd)}/seat/year`
            : `Monthly: Pro ${formatUsd(PRICING_NUMBERS.proMonthlyUsd)}/month, Team ${formatUsd(PRICING_NUMBERS.teamMonthlyUsd)}/seat/month`}
        </div>

        <div key={String(yearly)} className="v8-reveal mt-12 grid grid-cols-1 gap-6 lg:grid-cols-3">
          <PricingCard
            variant="free"
            name={t.pricing.plans.free.name}
            desc={t.pricing.plans.free.desc}
            price={yearly ? PLANS.free.yearlyPriceUsd : PLANS.free.monthlyPriceUsd}
            unit={t.pricing.perMonth}
            subnote={ui.freeSubnote}
            features={t.pricing.plans.free.features}
            cta={signupOpen ? t.pricing.startFree : t.nav.signIn}
            onSelect={() => go(pricingAuthHref())}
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
            cta={signupOpen ? t.pricing.startTrial : t.nav.signIn}
            onSelect={() => go(pricingAuthHref(yearly ? "pro_yearly" : "pro_monthly"))}
          />
          <PricingCard
            variant="team"
            name={t.pricing.plans.team.name}
            desc={t.pricing.plans.team.desc}
            price={yearly ? PRICING_NUMBERS.teamYearlyUsd : PRICING_NUMBERS.teamMonthlyUsd}
            unit={yearly ? t.pricing.perSeatYear : t.pricing.perSeatMonth}
            subnote={`${t.pricing.trialNote} · ${ui.teamMinSeats}`}
            features={t.pricing.plans.team.features}
            cta={signupOpen ? t.pricing.startTrial : t.nav.signIn}
            onSelect={() => go(pricingAuthHref(yearly ? "team_yearly" : "team_monthly"))}
          />
        </div>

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
                onClick={() => go(pricingAuthHref())}
                className="k-btn-primary min-h-12 px-7 py-3.5 text-[14.5px]"
              >
                {signupOpen ? t.finalCta.cta : t.nav.signIn}
                <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </button>
              <Link to="/pricing" className="k-btn-secondary min-h-12 px-6 py-3.5 text-[14px]">
                {t.nav.pricing}
              </Link>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
