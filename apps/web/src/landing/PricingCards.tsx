import { ArrowRight, Check, Minus, Plus } from "lucide-react";
import {
  PLANS,
  clampSeats,
  computePlanTotalCents,
  formatUsd,
  type PlanTier,
} from "../../../../packages/domain/src/plans";
import { PRICING_NUMBERS } from "../shared/constants";
import { useI18n, type Locale } from "../shared/i18n";
import {
  ConvergenceRoomIcon,
  OrchestratorNodeIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { Badge } from "../shared/ui";

export type PricingCardsVariant = "compact" | "full";

export interface PricingCardsProps {
  variant: PricingCardsVariant;
  yearly: boolean;
  teamSeats: number;
  onTeamSeatsChange: (seats: number) => void;
  signupOpen: boolean;
  buildHref: (planCode?: string, seats?: number) => string;
  onSelect: (href: string) => void;
  testIdPrefix?: string;
}

const TIERS: readonly PlanTier[] = ["free", "pro", "team"];
const MIN_SEATS = PLANS.team.minSeats;
const TRIAL_DAYS = PRICING_NUMBERS.trialDays;
const ICONS = { free: ConvergenceRoomIcon, pro: OrchestratorNodeIcon, team: ZeroTrustHitlIcon };
const TONE = {
  free: "text-[var(--k-text-muted)]",
  pro: "text-[var(--k-accent)]",
  team: "text-[var(--k-violet)]",
};
const COMPACT_BTN = {
  free: "k-btn-secondary mt-5 w-full py-2.5 text-[13px]",
  pro: "k-btn-primary mt-5 w-full py-2.5 text-[13px]",
  team: "k-pricing-team-btn",
};
const FULL_BTN =
  "mt-4 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl px-4 py-2 text-[13.5px] font-semibold transition-colors";
const FULL_PRO_BTN = `${FULL_BTN} bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]`;
const FULL_STD_BTN = `${FULL_BTN} border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] text-[var(--k-text)] hover:border-[var(--k-accent)] hover:bg-[var(--k-surface)]`;
const STEP_BTN =
  "k-btn-compact inline-flex h-8 w-8 items-center justify-center text-[var(--k-text-secondary)] transition-colors hover:bg-[var(--k-hover)] hover:text-[var(--k-text)] disabled:cursor-not-allowed disabled:opacity-40";

interface Copy {
  rec: string;
  gov: string;
  freeNote: Record<PricingCardsVariant, string>;
  trial: string;
  min: string;
  desc: Record<PlanTier, string>;
  seatGroup: string;
  dec: string;
  inc: string;
  seat: string;
  yr: string;
  mo: string;
}

const COPY: Record<Locale, Copy> = {
  en: {
    rec: "Recommended",
    gov: "Governance",
    freeNote: {
      compact: `${PLANS.free.currency} | No card needed`,
      full: "No credit card required",
    },
    trial: `${TRIAL_DAYS}-day free trial | Cancel anytime`,
    min: `Min ${MIN_SEATS} seats`,
    desc: {
      free: "Try your first room with personal assistants or coding agents.",
      pro: "For power users running multiple assistants and coding agents daily.",
      team: "For teams needing shared governance, roles, and audit logs.",
    },
    seatGroup: "Team seat count",
    dec: "Decrease Team seats",
    inc: "Increase Team seats",
    seat: " seats",
    yr: "yr",
    mo: "mo",
  },
  vi: {
    rec: "Phổ biến",
    gov: "Quản trị",
    freeNote: { compact: `${PLANS.free.currency} | Không cần thẻ`, full: "Không cần thẻ tín dụng" },
    trial: `Dùng thử ${TRIAL_DAYS} ngày | Hủy bất cứ lúc nào`,
    min: `Tối thiểu ${MIN_SEATS} seat`,
    desc: {
      free: "Trải nghiệm phòng đầu tiên với trợ lý cá nhân hoặc agent lập trình.",
      pro: "Dành cho cá nhân chạy nhiều trợ lý và agent lập trình mỗi ngày.",
      team: "Dành cho nhóm cần phân quyền, phê duyệt và nhật ký kiểm toán.",
    },
    seatGroup: "Số seat gói Team",
    dec: "Giảm số seat Team",
    inc: "Tăng số seat Team",
    seat: " seat",
    yr: "năm",
    mo: "tháng",
  },
  ja: {
    rec: "おすすめ",
    gov: "ガバナンス",
    freeNote: { compact: `${PLANS.free.currency} | カード不要`, full: "クレジットカード不要" },
    trial: `${TRIAL_DAYS}日間無料トライアル | いつでも解約可能`,
    min: `最小${MIN_SEATS}シート`,
    desc: {
      free: "パーソナルAIや開発エージェントで最初のルームを試す方向け。",
      pro: "複数のアシスタントと開発エージェントを毎日使う方向け。",
      team: "権限制御・承認フロー・監査ログが必要なチーム向け。",
    },
    seatGroup: "Teamシート数",
    dec: "Teamシート数を減らす",
    inc: "Teamシート数を増やす",
    seat: "シート",
    yr: "年",
    mo: "月",
  },
};

function priceUsd(tier: PlanTier, yearly: boolean): number {
  if (tier === "free") return yearly ? PLANS.free.yearlyPriceUsd : PLANS.free.monthlyPriceUsd;
  if (tier === "pro") return yearly ? PRICING_NUMBERS.proYearlyUsd : PRICING_NUMBERS.proMonthlyUsd;
  return yearly ? PRICING_NUMBERS.teamYearlyUsd : PRICING_NUMBERS.teamMonthlyUsd;
}

export function PricingCards(p: PricingCardsProps) {
  const { locale, t } = useI18n();
  const c = COPY[locale] ?? COPY.en;
  const full = p.variant === "full";
  const prefix = p.testIdPrefix ?? (full ? "pricing-card" : "home-pricing-card");
  const seats = clampSeats("team", p.teamSeats);
  const unitTeam = priceUsd("team", p.yearly);
  const totalTeam = computePlanTotalCents("team", p.yearly ? "yearly" : "monthly", seats) / 100;
  const period = p.yearly ? c.yr : c.mo;
  const seatSummary = `${seats}${c.seat} × ${formatUsd(unitTeam)}/${period} = ${formatUsd(totalTeam)}/${period}`;
  const units: Record<PlanTier, string> = {
    free: t.pricing.perMonth,
    pro: p.yearly ? t.pricing.perYear : t.pricing.perMonth,
    team: p.yearly ? t.pricing.perSeatYear : t.pricing.perSeatMonth,
  };
  const gridCls = full
    ? "grid grid-cols-1 gap-5 lg:grid-cols-3 lg:items-stretch"
    : "mt-7 grid grid-cols-1 gap-5 lg:grid-cols-3";

  return (
    <div className={gridCls}>
      {TIERS.map((tier) => {
        const plan = PLANS[tier];
        const Icon = ICONS[tier];
        const isFree = tier === "free";
        const isPro = tier === "pro";
        const isTeam = tier === "team";
        const note = isFree ? c.freeNote[p.variant] : isTeam ? `${c.trial} | ${c.min}` : c.trial;
        const planCode = isFree ? undefined : `${tier}_${p.yearly ? "yearly" : "monthly"}`;
        const href = p.buildHref(planCode, isTeam ? seats : undefined);
        const cta = p.signupOpen
          ? isFree
            ? t.pricing.startFree
            : t.pricing.startTrial
          : t.nav.signIn;
        const badge = isPro ? c.rec : full && isTeam ? c.gov : null;
        const cardCls = full
          ? `flex min-w-0 flex-col rounded-[20px] px-5 py-4 ${isPro ? "k-specular-featured" : "k-specular-card"}`
          : isPro
            ? "k-pricing-pro"
            : "k-card-optical flex min-w-0 flex-col rounded-[20px] p-5";
        const iconCls = isPro
          ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
          : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]";
        const priceCls = full
          ? "text-[36px] font-semibold tracking-[-0.04em]"
          : "text-[38px] font-bold tracking-tight";
        const noteCls = full
          ? "mt-1 font-mono text-[11px] text-[var(--k-text-muted)]"
          : `mt-1.5 font-mono text-[11px] font-medium ${TONE[tier]}`;
        const listCls = full
          ? "mt-3 flex-1 space-y-1.5 text-[12.5px] text-[var(--k-text-secondary)]"
          : "mt-4 flex-1 space-y-2 text-[12.5px] leading-snug text-[var(--k-text-secondary)]";
        const btnCls = full ? (isPro ? FULL_PRO_BTN : FULL_STD_BTN) : COMPACT_BTN[tier];

        return (
          <div key={tier} data-testid={`${prefix}-${tier}`} className={cardCls}>
            {!full && isPro && (
              <div className="k-prism-rule absolute inset-x-0 top-0 h-1" aria-hidden="true" />
            )}

            <div className="flex items-center justify-between gap-2">
              {full ? (
                <div className="flex items-center gap-2.5">
                  <span
                    className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${iconCls}`}
                  >
                    <Icon size={17} />
                  </span>
                  <h2 className="text-[19px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    {t.pricing.plans[tier].name}
                  </h2>
                </div>
              ) : (
                <span className="text-[17px] font-bold text-[var(--k-text)]">{plan.name}</span>
              )}
              {badge && <Badge tone={isPro ? "accent" : "violet"}>{badge}</Badge>}
            </div>

            <p
              className={`${full ? "mt-2" : "mt-1"} text-[13px] leading-snug text-[var(--k-text-muted)]`}
            >
              {c.desc[tier]}
            </p>

            <div className={full ? "mt-3 border-y border-[var(--k-border-subtle)] py-2.5" : "mt-4"}>
              <div className="flex items-baseline gap-1.5">
                <span
                  className={`font-mono leading-none text-[var(--k-text)] tabular-nums ${priceCls}`}
                >
                  {formatUsd(priceUsd(tier, p.yearly))}
                </span>
                <span
                  className={`text-[12.5px] text-[var(--k-text-muted)] ${full ? "font-medium" : ""}`}
                >
                  {units[tier]}
                </span>
              </div>
              <div className={noteCls}>{note}</div>
              {isTeam && (
                <div className="mt-2 flex items-center justify-between gap-2">
                  <div
                    role="group"
                    aria-label={c.seatGroup}
                    className="inline-flex shrink-0 items-center overflow-hidden rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)]"
                  >
                    <button
                      type="button"
                      data-testid="pricing-team-seat-dec"
                      aria-label={c.dec}
                      disabled={seats <= plan.minSeats}
                      onClick={() => p.onTeamSeatsChange(clampSeats("team", seats - 1))}
                      className={STEP_BTN}
                    >
                      <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <span
                      data-testid="pricing-team-seat-count"
                      aria-live="polite"
                      className="min-w-[2.25rem] border-x border-[var(--k-border)] px-1 text-center font-mono text-[12px] font-semibold text-[var(--k-text)] tabular-nums"
                    >
                      {seats}
                    </span>
                    <button
                      type="button"
                      data-testid="pricing-team-seat-inc"
                      aria-label={c.inc}
                      disabled={seats >= plan.maxSeats}
                      onClick={() => p.onTeamSeatsChange(clampSeats("team", seats + 1))}
                      className={STEP_BTN}
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                  <span
                    data-testid="pricing-team-seat-total"
                    className="min-w-0 flex-1 truncate text-right font-mono text-[11px] font-medium text-[var(--k-violet)] tabular-nums"
                  >
                    {seatSummary}
                  </span>
                </div>
              )}
            </div>

            <ul className={listCls}>
              {t.pricing.plans[tier].features.map((feat) => (
                <li key={feat} className="flex items-start gap-2">
                  {full ? (
                    <span
                      aria-hidden="true"
                      className={`mt-0.5 inline-flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full text-[var(--k-accent)] ${isPro ? "bg-[var(--k-accent-soft)]" : "bg-[var(--k-bg-elevated)]"}`}
                    >
                      <Check className="h-3 w-3" />
                    </span>
                  ) : (
                    <Check
                      aria-hidden="true"
                      className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${isTeam ? "text-[var(--k-violet)]" : "text-[var(--k-accent)]"}`}
                    />
                  )}
                  <span className="min-w-0 leading-snug">{feat.replaceAll(" · ", " | ")}</span>
                </li>
              ))}
            </ul>

            <button
              type="button"
              data-testid={`pricing-cta-${tier}`}
              onClick={() => p.onSelect(href)}
              className={btnCls}
            >
              <span>{cta}</span>
              {full && <ArrowRight className="h-4 w-4" aria-hidden="true" />}
            </button>
          </div>
        );
      })}
    </div>
  );
}
