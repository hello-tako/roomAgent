import {
  ArrowLeft,
  ArrowRight,
  Check,
  CreditCard,
  Info,
  Loader2,
  Minus,
  Plus,
  ShieldCheck,
} from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  PLANS,
  clampSeats,
  computePlanTotalCents,
  formatStorageBytes,
  formatUsd,
  type BillingInterval,
  type PlanTier,
} from "../../../../packages/domain/src/plans";
import {
  createUnifiedCheckout,
  getUnifiedBilling,
  hasBlockingPaidSubscription,
  isSafeDodoRedirectUrl,
  type UnifiedBillingSummary,
} from "../api/billing";
import { ApiError, errorText, getSession, safePlan, safeRef } from "../api/kumiro";
import { onUnauthorized, readReferralCode, rememberReferralCode } from "../api/session";
import { KumiroWordmark } from "../shared/brand";
import { CONSOLE_URL } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import { ZeroTrustHitlIcon } from "../shared/kumiro-icons";
import { ThemeToggle } from "../shared/theme";
import { Badge, useToast } from "../shared/ui";

type PaidPlanTier = Exclude<PlanTier, "free">;

function parseRequestedPlan(
  rawPlan: string | null,
  rawInterval: string | null,
): { tier: PaidPlanTier; interval: BillingInterval } {
  const safe = safePlan(rawPlan);
  const candidate = (safe ?? rawPlan ?? "").trim().toLowerCase();
  const tier: PaidPlanTier = candidate === "team" || candidate.startsWith("team_") ? "team" : "pro";
  const interval: BillingInterval =
    candidate.endsWith("_yearly") ||
    candidate.endsWith("_year") ||
    rawInterval?.trim().toLowerCase() === "yearly" ||
    rawInterval?.trim().toLowerCase() === "year"
      ? "yearly"
      : "monthly";
  return { tier, interval };
}

export function CheckoutPage() {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();

  const requested = parseRequestedPlan(params.get("plan"), params.get("interval"));
  const requestedSeatsParam = params.get("seats");
  const activeRef = safeRef(params.get("ref")) ?? safeRef(readReferralCode());
  const parseClampedSeats = (forTier: PaidPlanTier, raw: string | null): number => {
    if (forTier !== "team") return 1;
    if (raw === null || raw.trim() === "") return PLANS.team.minSeats;
    const parsed = Number(raw);
    return clampSeats("team", Number.isFinite(parsed) ? parsed : PLANS.team.minSeats);
  };

  const tier: PaidPlanTier = requested.tier;
  const [interval, setIntervalState] = useState<BillingInterval>(requested.interval);
  const [seats, setSeats] = useState<number>(() =>
    parseClampedSeats(requested.tier, requestedSeatsParam),
  );

  useEffect(() => {
    setIntervalState(requested.interval);
    setSeats(parseClampedSeats(requested.tier, requestedSeatsParam));
  }, [requested.interval, requested.tier, requestedSeatsParam]);

  const [orgId, setOrgId] = useState<string | null>(null);
  const [billing, setBilling] = useState<UnifiedBillingSummary | null>(null);
  const [checkingBilling, setCheckingBilling] = useState(true);
  const [billingError, setBillingError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [busy, setBusy] = useState(false);
  const redirectedRef = useRef(false);

  const plan = PLANS[tier];
  const effectiveSeats = plan.seatBased ? clampSeats(tier, seats) : 1;
  const planCode = `${tier}_${interval}`;
  const unitUsd = interval === "yearly" ? plan.yearlyPriceUsd : plan.monthlyPriceUsd;
  const totalCents = computePlanTotalCents(tier, interval, effectiveSeats);
  const totalUsd = totalCents / 100;
  const periodShort = interval === "yearly" ? "yr" : "mo";

  const requestedPlanParam = `${requested.tier}_${requested.interval}`;
  const requestedSeats = parseClampedSeats(requested.tier, requestedSeatsParam);

  useEffect(() => {
    if (activeRef) rememberReferralCode(activeRef);
  }, [activeRef]);

  const buildLoginUrl = useCallback(
    (opts?: { plan?: string; seats?: number | null; ref?: string | null; expired?: boolean }) => {
      const targetPlan = opts?.plan ?? requestedPlanParam;
      const targetSeats =
        opts && "seats" in opts
          ? (opts.seats ?? null)
          : requested.tier === "team"
            ? requestedSeats
            : null;
      const targetRef = opts && "ref" in opts ? safeRef(opts.ref) : activeRef;

      const nextQuery = new URLSearchParams({ plan: targetPlan });
      if (targetSeats !== null) nextQuery.set("seats", String(targetSeats));
      if (targetRef) nextQuery.set("ref", targetRef);
      const next = `${CONSOLE_URL}/checkout?${nextQuery.toString()}`;

      const loginQuery = new URLSearchParams();
      if (opts?.expired) loginQuery.set("reason", "expired");
      loginQuery.set("plan", targetPlan);
      if (targetSeats !== null) loginQuery.set("seats", String(targetSeats));
      if (targetRef) loginQuery.set("ref", targetRef);
      loginQuery.set("next", next);
      return `${CONSOLE_URL}/login?${loginQuery.toString()}`;
    },
    [activeRef, requested.tier, requestedPlanParam, requestedSeats],
  );

  const handleUnauthorized = useEffectEvent(() => {
    if (redirectedRef.current) return;
    redirectedRef.current = true;
    const latestRef = activeRef ?? safeRef(readReferralCode());
    if (latestRef) rememberReferralCode(latestRef);
    void navigate(
      buildLoginUrl({
        plan: planCode,
        seats: plan.seatBased ? effectiveSeats : null,
        ref: latestRef,
        expired: true,
      }),
      { replace: true },
    );
  });

  useEffect(() => {
    redirectedRef.current = false;
    return onUnauthorized(() => {
      handleUnauthorized();
    });
  }, []);

  useEffect(() => {
    document.title = "Checkout · Kumiro";
    let alive = true;
    setCheckingBilling(true);
    setBillingError(null);

    void getSession()
      .then(async (session) => {
        if (!alive || redirectedRef.current) return;
        if (!session) {
          redirectedRef.current = true;
          if (activeRef) rememberReferralCode(activeRef);
          void navigate(buildLoginUrl(), { replace: true });
          return;
        }
        setOrgId(session.activeWorkspaceId);
        try {
          const summary = await getUnifiedBilling(session.activeWorkspaceId);
          if (!alive || redirectedRef.current) return;
          setBilling(summary);
          setBillingError(null);
        } catch (err) {
          if (!alive || redirectedRef.current) return;
          if (err instanceof ApiError && err.status === 401 && err.code !== "TOTP_REQUIRED") {
            handleUnauthorized();
            return;
          }
          setBilling(null);
          setBillingError(errorText(err, "Could not verify current billing status."));
        } finally {
          if (alive && !redirectedRef.current) setCheckingBilling(false);
        }
      })
      .catch((err) => {
        if (!alive || redirectedRef.current) return;
        setBillingError(errorText(err, "Could not verify session."));
        setCheckingBilling(false);
      });

    return () => {
      alive = false;
    };
  }, [activeRef, buildLoginUrl, navigate, reloadSeq]);

  // Fail closed: only advertise a free trial once the API explicitly confirms trial_eligible === true.
  const trialEligible = !checkingBilling && billing?.trial_eligible === true;
  const alreadySubscribed = !checkingBilling && hasBlockingPaidSubscription(billing);
  const billingDisabled = !checkingBilling && billing?.billing_disabled_explicit === true;

  const dueTodayLabel = trialEligible ? "$0.00" : formatUsd(totalUsd);
  const breakdownLabel = plan.seatBased
    ? `${formatUsd(unitUsd)} × ${effectiveSeats} seats = ${formatUsd(totalUsd)}/${periodShort}`
    : `${formatUsd(unitUsd)}/${periodShort}`;

  const handlePay = async () => {
    if (!orgId || busy || checkingBilling || alreadySubscribed || billingDisabled || billingError) {
      return;
    }
    setBusy(true);
    try {
      const refCode = activeRef ?? safeRef(readReferralCode()) ?? undefined;
      const res = await createUnifiedCheckout(orgId, {
        plan_code: planCode,
        plan_tier: tier,
        interval,
        seats: plan.seatBased ? effectiveSeats : undefined,
        ref_code: refCode,
      });
      if (!isSafeDodoRedirectUrl(res.checkout_url)) {
        throw new ApiError(
          502,
          "BILLING_URL_INVALID",
          "Billing returned an untrusted checkout URL.",
        );
      }
      pushToast({ tone: "info", title: "Redirecting to Dodo Payments…" });
      window.location.assign(res.checkout_url);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && err.code !== "TOTP_REQUIRED") {
        handleUnauthorized();
        return;
      }
      if (err instanceof ApiError && err.status === 409 && err.code === "USE_CHANGE_PLAN") {
        pushToast({
          tone: "info",
          title: "You already have an active plan — change plans or seats in Billing",
        });
        void navigate(`${CONSOLE_URL}/billing`, { replace: true });
        return;
      }
      pushToast({
        tone: "error",
        title: "Could not start checkout",
        description: errorText(err, "Checkout failed."),
      });
      setBusy(false);
    }
  };

  return (
    <div className="k-mesh-bg relative flex min-h-screen flex-col justify-between overflow-x-clip bg-[var(--k-bg)] px-4 py-6 sm:px-6">
      <div
        aria-hidden="true"
        className="k-grid-bg pointer-events-none absolute inset-0 opacity-65"
      />

      <header className="relative z-10 mx-auto flex w-full max-w-[920px] items-center justify-between gap-3">
        <KumiroWordmark size={26} />
        <div className="flex items-center gap-2">
          <ThemeToggle compact />
          <Link
            to={CONSOLE_URL}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface-glass)] px-3 py-1.5 text-[13px] font-medium text-[var(--k-text-secondary)] backdrop-blur-sm transition-colors hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
          >
            <ArrowLeft className="h-4 w-4" />
            Back to Console
          </Link>
        </div>
      </header>

      <main className="relative z-10 mx-auto my-8 w-full max-w-[540px]">
        <div className="overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-modal)]">
          <div
            aria-hidden="true"
            className="h-1 w-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism),var(--k-violet))]"
          />

          <div className="p-6 sm:p-8">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Badge tone="accent">
                {trialEligible ? "DODO PAYMENTS · 14-DAY FREE TRIAL" : "DODO PAYMENTS"}
              </Badge>
              {!checkingBilling && !alreadySubscribed && (
                <Badge tone={trialEligible ? "success" : "neutral"}>
                  {trialEligible ? "$0.00 due today" : `${formatUsd(totalUsd)} due today`}
                </Badge>
              )}
            </div>

            <h1 className="mt-4 text-[25px] leading-tight font-semibold tracking-[-0.03em] text-[var(--k-text)]">
              {t.checkout.title}
            </h1>
            <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
              {trialEligible
                ? t.checkout.subtitle
                : "100% 14-day refund guarantee via Dodo Payments. Tax is calculated at checkout."}
            </p>

            {checkingBilling ? (
              <div
                data-testid="checkout-loading"
                className="mt-6 flex items-center gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-5 text-[13px] text-[var(--k-text-secondary)]"
              >
                <Loader2
                  className="h-4 w-4 shrink-0 animate-spin text-[var(--k-accent)]"
                  aria-hidden="true"
                />
                Checking workspace billing status…
              </div>
            ) : alreadySubscribed ? (
              <div
                data-testid="checkout-already-subscribed"
                className="mt-6 space-y-4 rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-5"
              >
                <div className="flex items-start gap-3">
                  <Info
                    className="mt-0.5 h-5 w-5 shrink-0 text-[var(--k-accent)]"
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <div className="text-[14px] font-semibold text-[var(--k-text)]">
                      You already have an active plan — change plans or seats in Billing
                    </div>
                    <p className="mt-1 text-[13px] text-[var(--k-text-secondary)]">
                      Current plan:{" "}
                      <span className="font-mono font-semibold text-[var(--k-text)]">
                        {PLANS[billing!.plan.tier].name}
                      </span>{" "}
                      ({billing!.status}).
                    </p>
                  </div>
                </div>
                <Link
                  to={`${CONSOLE_URL}/billing`}
                  data-testid="checkout-go-billing"
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)]"
                >
                  Open Billing
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
              </div>
            ) : (
              <>
                {billingError && (
                  <div
                    role="alert"
                    data-testid="checkout-billing-error"
                    className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] p-3.5 text-[12.5px] text-[var(--k-text-secondary)]"
                  >
                    <span className="min-w-0 flex-1">{billingError}</span>
                    <button
                      type="button"
                      data-testid="checkout-retry-btn"
                      onClick={() => setReloadSeq((n) => n + 1)}
                      className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2 text-[12px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
                    >
                      Retry
                    </button>
                  </div>
                )}

                {billingDisabled && (
                  <div
                    role="status"
                    data-testid="checkout-billing-disabled"
                    className="mt-5 rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] p-3.5 text-[12.5px] text-[var(--k-text-secondary)]"
                  >
                    Billing is currently disabled for this workspace.
                  </div>
                )}

                {/* Interval Toggle */}
                <div className="mt-5 flex justify-end">
                  <div
                    role="group"
                    aria-label="Billing interval"
                    className="inline-flex rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1"
                  >
                    <button
                      type="button"
                      data-testid="checkout-interval-monthly"
                      aria-pressed={interval === "monthly"}
                      onClick={() => setIntervalState("monthly")}
                      className={`min-h-[44px] rounded-lg px-3 py-1.5 text-[12px] font-semibold transition-all ${
                        interval === "monthly"
                          ? "bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                          : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      {t.pricing.monthly}
                    </button>
                    <button
                      type="button"
                      data-testid="checkout-interval-yearly"
                      aria-pressed={interval === "yearly"}
                      onClick={() => setIntervalState("yearly")}
                      className={`min-h-[44px] rounded-lg px-3 py-1.5 text-[12px] font-semibold transition-all ${
                        interval === "yearly"
                          ? "bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                          : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      {t.pricing.yearly} ({t.pricing.saveBadge})
                    </button>
                  </div>
                </div>

                <div className="mt-3 overflow-hidden rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]">
                  <div className="flex flex-wrap items-start justify-between gap-3 p-5">
                    <div>
                      <div className="font-mono text-[11px] uppercase tracking-wider text-[var(--k-text-muted)]">
                        Selected Plan
                      </div>
                      <div className="mt-0.5 text-[17px] font-semibold text-[var(--k-text)]">
                        {plan.name} · {interval === "yearly" ? t.pricing.yearly : t.pricing.monthly}
                      </div>
                      <div
                        data-testid="checkout-price-breakdown"
                        className="mt-0.5 font-mono text-[12.5px] text-[var(--k-text-secondary)]"
                      >
                        {breakdownLabel}
                      </div>
                      {trialEligible && (
                        <div className="mt-1 font-mono text-[11px] text-[var(--k-text-muted)]">
                          Then {formatUsd(totalUsd)}/{periodShort} after {plan.trialDays}-day trial
                        </div>
                      )}
                    </div>
                    <div
                      data-testid="checkout-due-today"
                      className={`rounded-xl border px-3 py-2 text-right ${
                        trialEligible
                          ? "border-[var(--k-success-border)] bg-[var(--k-success-soft)]"
                          : "border-[var(--k-border-strong)] bg-[var(--k-surface)]"
                      }`}
                    >
                      <div
                        className={`font-mono text-[15px] font-bold ${
                          trialEligible ? "text-[var(--k-success)]" : "text-[var(--k-text)]"
                        }`}
                      >
                        {dueTodayLabel}
                      </div>
                      <div
                        className={`font-mono text-[10.5px] ${
                          trialEligible ? "text-[var(--k-success)]" : "text-[var(--k-text-muted)]"
                        }`}
                      >
                        Due today
                      </div>
                    </div>
                  </div>

                  {plan.seatBased && (
                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--k-border)] bg-[var(--k-surface)] px-5 py-3.5">
                      <div>
                        <div className="text-[13px] font-medium text-[var(--k-text)]">
                          Team seats
                        </div>
                        <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                          {plan.minSeats}–{plan.maxSeats} seats · {formatUsd(unitUsd)}/seat/
                          {periodShort}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          aria-label="Decrease seats"
                          data-testid="checkout-seats-dec"
                          disabled={effectiveSeats <= plan.minSeats}
                          onClick={() => setSeats((s) => clampSeats(tier, s - 1))}
                          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)] disabled:opacity-45"
                        >
                          <Minus className="h-4 w-4" aria-hidden="true" />
                        </button>
                        <span
                          data-testid="checkout-seat-count"
                          className="w-10 text-center font-mono text-[15px] font-semibold text-[var(--k-text)]"
                        >
                          {effectiveSeats}
                        </span>
                        <button
                          type="button"
                          aria-label="Increase seats"
                          data-testid="checkout-seats-inc"
                          disabled={effectiveSeats >= plan.maxSeats}
                          onClick={() => setSeats((s) => clampSeats(tier, s + 1))}
                          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)] disabled:opacity-45"
                        >
                          <Plus className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  )}

                  <ul className="space-y-2.5 border-t border-[var(--k-border)] px-5 py-4 text-[13px] text-[var(--k-text-secondary)]">
                    {trialEligible && (
                      <li className="flex items-center gap-2.5">
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                          <Check className="h-3 w-3" aria-hidden="true" />
                        </span>
                        14-day free trial — cancel anytime before billing
                      </li>
                    )}
                    <li className="flex items-center gap-2.5">
                      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--k-success-soft)] text-[var(--k-success)]">
                        <Check className="h-3 w-3" aria-hidden="true" />
                      </span>
                      100% {plan.refundDays}-day refund guarantee via Dodo Payments
                    </li>
                    <li className="flex items-center gap-2.5">
                      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                        <Check className="h-3 w-3" aria-hidden="true" />
                      </span>
                      Includes {formatStorageBytes(plan.maxStorageBytes)}
                      {plan.perSeat.maxStorageBytes ? "/seat" : ""} storage and{" "}
                      {plan.maxToolCallsPerMonth.toLocaleString("en-US")}
                      {plan.perSeat.maxToolCallsPerMonth ? "/seat" : ""} tool calls/mo
                    </li>
                  </ul>
                </div>

                <button
                  type="button"
                  data-testid="checkout-submit-btn"
                  disabled={
                    busy || !orgId || checkingBilling || billingDisabled || Boolean(billingError)
                  }
                  onClick={() => void handlePay()}
                  className="mt-6 inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-3 text-[14px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
                >
                  {busy ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <CreditCard className="h-4 w-4" aria-hidden="true" />
                  )}
                  {t.checkout.payWithDodo}
                </button>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-6 py-3.5 text-[12px] text-[var(--k-text-secondary)]">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <ShieldCheck className="h-4 w-4 text-[var(--k-success)]" aria-hidden="true" />
              Secured by Dodo Payments
            </span>
            <span className="inline-flex items-center gap-1.5 text-[var(--k-text-muted)]">
              <ZeroTrustHitlIcon size={15} className="text-[var(--k-accent)]" />
              {trialEligible
                ? "14-day free trial · 100% 14-day refund"
                : "100% 14-day refund · USD tax calculated at checkout"}
            </span>
          </div>
        </div>
      </main>

      <footer className="relative z-10 text-center font-mono text-[11.5px] text-[var(--k-text-muted)]">
        Kumiro Billing · Dodo Payments
      </footer>
    </div>
  );
}
