import { ArrowLeft, Check, CreditCard, Loader2, ShieldCheck } from "lucide-react";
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
    <div className="k-mesh-bg flex min-h-screen flex-col justify-between px-4 py-6 sm:px-6">
      <div className="mx-auto flex w-full max-w-[920px] items-center justify-between">
        <KumiroWordmark size={26} />
        <Link
          to={CONSOLE_URL}
          className="inline-flex items-center gap-1.5 text-[13px] text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Console
        </Link>
      </div>

      <div className="mx-auto my-8 w-full max-w-[520px] rounded-[24px] border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-7 shadow-[var(--k-shadow-modal)]">
        <Badge tone="accent">DODO PAYMENTS · 14-DAY FREE TRIAL</Badge>
        <h1 className="mt-3 text-[24px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
          {t.checkout.title}
        </h1>
        <p className="mt-1 text-[13.5px] text-[var(--k-text-muted)]">{t.checkout.subtitle}</p>

        {selected && (
          <div className="mt-6 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-5">
            <div className="flex items-center justify-between">
              <div>
                <div className="text-[16px] font-semibold text-[var(--k-text)]">
                  {selected.name}
                </div>
                <div className="mt-0.5 font-mono text-[12px] text-[var(--k-text-muted)]">
                  {selected.price_label}
                </div>
              </div>
              <Badge tone="success">Due today: $0.00</Badge>
            </div>

            {selected.seat_based && (
              <div className="mt-4 flex items-center justify-between border-t border-[var(--k-border)] pt-4">
                <span className="text-[13px] text-[var(--k-text-secondary)]">Team seats</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setSeats((s) => Math.max(selected.min_seats, s - 1))}
                    className="h-8 w-8 rounded-lg border border-[var(--k-border-strong)] font-mono text-[14px]"
                  >
                    -
                  </button>
                  <span className="w-8 text-center font-mono text-[14px] font-semibold">
                    {seats}
                  </span>
                  <button
                    type="button"
                    onClick={() => setSeats((s) => Math.min(selected.max_seats, s + 1))}
                    className="h-8 w-8 rounded-lg border border-[var(--k-border-strong)] font-mono text-[14px]"
                  >
                    +
                  </button>
                </div>
              </div>
            )}

            <ul className="mt-4 space-y-2 border-t border-[var(--k-border)] pt-4 text-[13px] text-[var(--k-text-secondary)]">
              <li className="flex items-center gap-2">
                <Check className="h-4 w-4 text-[var(--k-accent)]" />
                14-day free trial — cancel anytime before billing
              </li>
              <li className="flex items-center gap-2">
                <Check className="h-4 w-4 text-[var(--k-accent)]" />
                100% 14-day refund guarantee via Dodo Payments
              </li>
              <li className="flex items-center gap-2">
                <Check className="h-4 w-4 text-[var(--k-accent)]" />
                Instant workspace limit upgrade upon confirmation
              </li>
            </ul>
          </div>
        )}

        <button
          type="button"
          disabled={busy}
          onClick={() => void handlePay()}
          className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-3 text-[14px] font-semibold text-[var(--k-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CreditCard className="h-4 w-4" />}
          {t.checkout.payWithDodo}
        </button>

        <div className="mt-4 flex items-center justify-center gap-1.5 text-[12px] text-[var(--k-text-muted)]">
          <ShieldCheck className="h-4 w-4 text-[var(--k-success)]" />
          Secured by Dodo Payments · 14-day free trial
        </div>
      </div>

      <div className="text-center font-mono text-[11.5px] text-[var(--k-text-muted)]">
        Kumiro Billing · Dodo Payments
      </div>
    </div>
  );
}
