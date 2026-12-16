import { ArrowLeft, Check, CreditCard, Loader2, Minus, Plus, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  ApiError,
  getSession,
  listBillingPlans,
  safePlan,
  startCheckout,
  type BillingPlan,
} from "../api/kumiro";
import { KumiroWordmark } from "../shared/brand";
import { CONSOLE_URL } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import { ZeroTrustHitlIcon } from "../shared/kumiro-icons";
import { ThemeToggle } from "../shared/theme";
import { Badge, useToast } from "../shared/ui";

export function CheckoutPage() {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const planCode = safePlan(params.get("plan")) ?? "pro_monthly";

  const [plans, setPlans] = useState<BillingPlan[]>([]);
  const [seats, setSeats] = useState(3);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    document.title = "Checkout · Kumiro";
    void getSession().then((s) => {
      if (!s) {
        const next = encodeURIComponent(`${CONSOLE_URL}/checkout?plan=${planCode}`);
        void navigate(`${CONSOLE_URL}/login?plan=${encodeURIComponent(planCode)}&next=${next}`, {
          replace: true,
        });
      }
    });
    void listBillingPlans()
      .then((list) => {
        setPlans(list);
        const chosen = list.find((p) => p.code === planCode);
        if (chosen?.seat_based) setSeats(Math.max(chosen.min_seats, 2));
      })
      .catch(() => pushToast({ tone: "error", title: "Could not load plans" }));
  }, [navigate, planCode, pushToast]);

  const selected =
    plans.find((p) => p.code === planCode) ?? plans.find((p) => p.code === "pro_monthly");

  const handlePay = async () => {
    setBusy(true);
    try {
      const res = await startCheckout(
        selected?.code ?? planCode,
        selected?.seat_based ? seats : undefined,
      );
      pushToast({ tone: "info", title: "Redirecting to Dodo Payments…" });
      window.location.assign(res.checkoutUrl);
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Could not start checkout",
        description: err instanceof ApiError ? err.message : undefined,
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
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface-glass)] px-3 py-1.5 text-[13px] font-medium text-[var(--k-text-secondary)] backdrop-blur-sm transition-colors hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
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
              <Badge tone="accent">DODO PAYMENTS · 14-DAY FREE TRIAL</Badge>
              <Badge tone="success">$0.00 due today</Badge>
            </div>

            <h1 className="mt-4 text-[25px] leading-tight font-semibold tracking-[-0.03em] text-[var(--k-text)]">
              {t.checkout.title}
            </h1>
            <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
              {t.checkout.subtitle}
            </p>

            {selected && (
              <div className="mt-6 overflow-hidden rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]">
                <div className="flex flex-wrap items-start justify-between gap-3 p-5">
                  <div>
                    <div className="font-mono text-[11px] uppercase tracking-wider text-[var(--k-text-muted)]">
                      Selected Plan
                    </div>
                    <div className="mt-0.5 text-[17px] font-semibold text-[var(--k-text)]">
                      {selected.name}
                    </div>
                    <div className="mt-0.5 font-mono text-[12.5px] text-[var(--k-text-secondary)]">
                      {selected.price_label}
                    </div>
                  </div>
                  <div className="rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-3 py-2 text-right">
                    <div className="font-mono text-[15px] font-bold text-[var(--k-success)]">
                      $0.00
                    </div>
                    <div className="font-mono text-[10.5px] text-[var(--k-success)]">Due today</div>
                  </div>
                </div>

                {selected.seat_based && (
                  <div className="flex items-center justify-between gap-3 border-t border-[var(--k-border)] bg-[var(--k-surface)] px-5 py-3.5">
                    <div>
                      <div className="text-[13px] font-medium text-[var(--k-text)]">Team seats</div>
                      <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                        {selected.min_seats}–{selected.max_seats} seats
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        aria-label="Decrease seats"
                        disabled={seats <= selected.min_seats}
                        onClick={() => setSeats((s) => Math.max(selected.min_seats, s - 1))}
                        className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)] disabled:opacity-45"
                      >
                        <Minus className="h-4 w-4" />
                      </button>
                      <span className="w-9 text-center font-mono text-[15px] font-semibold text-[var(--k-text)]">
                        {seats}
                      </span>
                      <button
                        type="button"
                        aria-label="Increase seats"
                        disabled={seats >= selected.max_seats}
                        onClick={() => setSeats((s) => Math.min(selected.max_seats, s + 1))}
                        className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)] disabled:opacity-45"
                      >
                        <Plus className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                )}

                <ul className="space-y-2.5 border-t border-[var(--k-border)] px-5 py-4 text-[13px] text-[var(--k-text-secondary)]">
                  <li className="flex items-center gap-2.5">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                      <Check className="h-3 w-3" />
                    </span>
                    14-day free trial — cancel anytime before billing
                  </li>
                  <li className="flex items-center gap-2.5">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--k-success-soft)] text-[var(--k-success)]">
                      <Check className="h-3 w-3" />
                    </span>
                    100% 14-day refund guarantee via Dodo Payments
                  </li>
                  <li className="flex items-center gap-2.5">
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                      <Check className="h-3 w-3" />
                    </span>
                    Instant workspace limit upgrade upon confirmation
                  </li>
                </ul>
              </div>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => void handlePay()}
              className="mt-6 inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-3 text-[14px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <CreditCard className="h-4 w-4" />
              )}
              {t.checkout.payWithDodo}
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-6 py-3.5 text-[12px] text-[var(--k-text-secondary)]">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <ShieldCheck className="h-4 w-4 text-[var(--k-success)]" />
              Secured by Dodo Payments
            </span>
            <span className="inline-flex items-center gap-1.5 text-[var(--k-text-muted)]">
              <ZeroTrustHitlIcon size={15} className="text-[var(--k-accent)]" />
              14-day free trial · 100% 14-day refund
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
