import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CreditCard, ExternalLink, Loader2, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  ApiError,
  getOrgBilling,
  listBillingPlans,
  openBillingPortal,
  startBillingCheckout,
  updateBillingSeats,
  type BillingPlan,
} from "../api";
import { ErrorBanner, StatusPill } from "../components/ui/Primitives";

type Lang = "en" | "vi" | "ja";
const COPY = {
  title: ["Billing", "Thanh toán", "請求"],
  intro: [
    "Plans are billed by our payment provider. Access changes only after the provider confirms payment.",
    "Gói dịch vụ do nhà cung cấp thanh toán xử lý. Quyền truy cập chỉ thay đổi sau khi thanh toán được xác nhận.",
    "プランは決済事業者が請求します。アクセス権は支払いの確認後にのみ変更されます。",
  ],
  current: ["Current plan", "Gói hiện tại", "現在のプラン"],
  renews: ["Renews", "Gia hạn", "更新日"],
  seats: ["Seats", "Số ghế", "シート数"],
  updateSeats: ["Update seats", "Cập nhật số ghế", "シート数を更新"],
  portal: ["Manage billing", "Quản lý thanh toán", "請求を管理"],
  choose: ["Choose", "Chọn gói", "選択"],
  currentBadge: ["Current", "Đang dùng", "利用中"],
  plans: ["Plans", "Các gói", "プラン"],
  unavailable: [
    "Billing is not enabled in this environment yet.",
    "Môi trường này chưa bật thanh toán.",
    "この環境では請求はまだ有効になっていません。",
  ],
  ownerOnly: [
    "Only the workspace owner can change the plan.",
    "Chỉ chủ workspace mới đổi được gói.",
    "プランを変更できるのはワークスペースのオーナーのみです。",
  ],
  redirecting: [
    "Opening secure checkout…",
    "Đang mở trang thanh toán…",
    "決済ページを開いています…",
  ],
  seatsSaved: ["Seats updated.", "Đã cập nhật số ghế.", "シート数を更新しました。"],
  confirming: [
    "Checkout finished. Waiting for the payment provider to confirm your plan…",
    "Đã thanh toán xong. Đang chờ nhà cung cấp xác nhận gói…",
    "決済が完了しました。プランの確認を待っています…",
  ],
  confirmed: [
    "Your plan is active.",
    "Gói của bạn đã được kích hoạt.",
    "プランが有効になりました。",
  ],
  cancelled: ["Checkout was cancelled.", "Đã huỷ thanh toán.", "決済はキャンセルされました。"],
  trial: ["-day free trial", " ngày dùng thử miễn phí", "日間の無料トライアル"],
  notAvailable: ["Not available yet", "Chưa mở", "まだ利用できません"],
} as const;
function lang(): Lang {
  const l = (typeof navigator !== "undefined" ? navigator.language : "en").slice(0, 2);
  return l === "vi" || l === "ja" ? l : "en";
}
const idx = { en: 0, vi: 1, ja: 2 } as const;

function message(err: unknown, l: Lang) {
  if (err instanceof ApiError && (err.status === 404 || err.status === 503))
    return COPY.unavailable[idx[l]];
  return err instanceof Error ? err.message : String(err);
}

export function BillingPage({ orgId, isOwner }: { orgId: string; isOwner: boolean }) {
  const l = lang();
  const t = (k: keyof typeof COPY) => COPY[k][idx[l]];
  const queryClient = useQueryClient();
  const plansQuery = useQuery({ queryKey: ["billing-plans"], queryFn: listBillingPlans });
  const billingQuery = useQuery({
    queryKey: ["billing", orgId],
    queryFn: () => getOrgBilling(orgId),
    retry: false,
  });
  const [seats, setSeats] = useState<string>("");
  const [notice, setNotice] = useState<string | null>(null);
  const location = useLocation();
  const checkoutState = new URLSearchParams(location.search).get("checkout");
  // The return page never grants access: poll the API until the webhook has moved the plan.
  const [polls, setPolls] = useState(0);
  const awaitingWebhook =
    checkoutState === "complete" && billingQuery.data?.plan_code === "free" && polls < 20;
  useEffect(() => {
    if (!awaitingWebhook) return;
    const timer = setTimeout(() => {
      setPolls((n) => n + 1);
      void billingQuery.refetch();
    }, 3000);
    return () => clearTimeout(timer);
  }, [awaitingWebhook, polls, billingQuery]);

  const checkout = useMutation({
    mutationFn: (plan: BillingPlan) =>
      startBillingCheckout(
        orgId,
        plan.code,
        plan.seat_based ? Number(seats) || plan.min_seats : undefined,
      ),
    onSuccess: (url) => {
      setNotice(t("redirecting"));
      window.location.assign(url);
    },
  });
  const portal = useMutation({
    mutationFn: () => openBillingPortal(orgId),
    onSuccess: (url) => window.location.assign(url),
  });
  const seatMutation = useMutation({
    mutationFn: (n: number) => updateBillingSeats(orgId, n),
    onSuccess: () => {
      setNotice(t("seatsSaved"));
      void queryClient.invalidateQueries({ queryKey: ["billing", orgId] });
    },
  });

  const billing = billingQuery.data;
  const plans = plansQuery.data ?? [];
  const currentPlan = plans.find((p) => p.code === billing?.plan_code);
  const disabled = !isOwner || billing?.can_manage !== true;
  const statusNotice =
    checkoutState === "complete"
      ? billing && billing.plan_code !== "free"
        ? t("confirmed")
        : t("confirming")
      : checkoutState === "cancelled"
        ? t("cancelled")
        : null;
  const error = checkout.error ?? portal.error ?? seatMutation.error;

  return (
    <div className="flex-1 overflow-y-auto" data-testid="billing-page">
      <div className="mx-auto w-full max-w-[980px] space-y-6 px-6 py-7">
        <header>
          <h1 className="m-0 flex items-center gap-2 text-[22px] font-semibold tracking-tight">
            <CreditCard className="h-5 w-5 text-[var(--accent)]" />
            {t("title")}
          </h1>
          <p className="mt-1 text-[13px] text-[var(--text-muted)]">{t("intro")}</p>
        </header>

        {(plansQuery.error || billingQuery.error) && (
          <ErrorBanner
            message={message(billingQuery.error ?? plansQuery.error, l)}
            onRetry={() => {
              void plansQuery.refetch();
              void billingQuery.refetch();
            }}
          />
        )}
        {error && <ErrorBanner message={message(error, l)} />}
        {billing && !billing.billing_enabled && (
          <p className="text-[12.5px] text-[var(--text-muted)]">{t("unavailable")}</p>
        )}
        {statusNotice && (
          <p role="status" data-testid="billing-checkout-status" className="text-[13px]">
            {statusNotice}
          </p>
        )}
        {notice && (
          <p role="status" className="text-[13px] text-[var(--status-success-fg)]">
            {notice}
          </p>
        )}
        {!isOwner && <p className="text-[12.5px] text-[var(--text-muted)]">{t("ownerOnly")}</p>}

        {billing && (
          <section className="grid gap-4 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5 sm:grid-cols-[1fr_auto]">
            <div>
              <div className="text-[11.5px] font-semibold tracking-wider text-[var(--text-subtle)] uppercase">
                {t("current")}
              </div>
              <div className="mt-1 flex items-center gap-2.5">
                <span className="text-[20px] font-semibold">
                  {currentPlan?.name ?? billing.plan_code}
                </span>
                <StatusPill
                  tone={
                    billing.status === "active" || billing.status === "trialing"
                      ? "success"
                      : "warning"
                  }
                >
                  {billing.status}
                </StatusPill>
              </div>
              <div className="mt-2 flex flex-wrap gap-4 text-[12.5px] text-[var(--text-muted)]">
                {billing.current_period_end && (
                  <span>
                    {t("renews")}: {new Date(billing.current_period_end).toLocaleDateString()}
                  </span>
                )}
                {billing.seats !== null && (
                  <span className="inline-flex items-center gap-1">
                    <Users className="h-3.5 w-3.5" /> {t("seats")}: {billing.seats}
                  </span>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 self-center">
              {billing.plan_code !== "free" && (
                <button
                  type="button"
                  disabled={disabled || portal.isPending}
                  onClick={() => portal.mutate()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3.5 py-2 text-[13px] font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
                >
                  {t("portal")} <ExternalLink className="h-3.5 w-3.5" />
                </button>
              )}
              {currentPlan?.seat_based && (
                <form
                  className="flex items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const n = Number(seats);
                    if (Number.isInteger(n) && n > 0) seatMutation.mutate(n);
                  }}
                >
                  <input
                    type="number"
                    min={currentPlan.min_seats}
                    max={currentPlan.max_seats}
                    value={seats}
                    placeholder={String(billing.seats ?? currentPlan.min_seats)}
                    onChange={(e) => setSeats(e.target.value)}
                    aria-label={t("seats")}
                    className="w-20 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2.5 py-2 text-[13px]"
                  />
                  <button
                    type="submit"
                    disabled={disabled || seatMutation.isPending}
                    className="rounded-lg bg-[var(--accent)] px-3.5 py-2 text-[13px] font-semibold text-[var(--accent-fg)] disabled:opacity-50"
                  >
                    {t("updateSeats")}
                  </button>
                </form>
              )}
            </div>
          </section>
        )}

        <section>
          <h2 className="mb-3 text-[15px] font-semibold">{t("plans")}</h2>
          {plansQuery.isLoading ? (
            <div className="grid gap-3 sm:grid-cols-3">
              {[0, 1, 2].map((i) => (
                <div key={i} className="skeleton h-40 w-full rounded-2xl" />
              ))}
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-3" data-testid="billing-plans">
              {plans.map((plan) => {
                const isCurrent = plan.code === billing?.plan_code;
                return (
                  <article
                    key={plan.code}
                    className={`flex flex-col gap-3 rounded-2xl border bg-[var(--bg-surface)] p-5 ${
                      isCurrent
                        ? "border-[var(--accent-border)] shadow-[inset_0_0_0_1px_var(--accent-border)]"
                        : "border-[var(--border-default)]"
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <h3 className="m-0 text-[16px] font-semibold">{plan.name}</h3>
                      {isCurrent && <StatusPill tone="accent">{t("currentBadge")}</StatusPill>}
                    </div>
                    {plan.price_label && (
                      <div className="text-[20px] font-semibold tracking-tight">
                        {plan.price_label}
                      </div>
                    )}
                    {plan.trial_days > 0 && plan.code !== "free" && (
                      <div className="text-[12px] text-[var(--text-muted)]">
                        {plan.trial_days}
                        {t("trial")}
                      </div>
                    )}
                    <ul className="m-0 flex-1 list-none space-y-1 p-0 text-[12.5px] text-[var(--text-muted)]">
                      {Object.entries(plan.limits).map(([k, v]) => (
                        <li key={k}>
                          {k.replaceAll("_", " ")}:{" "}
                          <strong>
                            {v === null ? "∞" : Array.isArray(v) ? v.join(", ") || "—" : String(v)}
                          </strong>
                        </li>
                      ))}
                    </ul>
                    {!isCurrent && plan.code !== "free" && (
                      <button
                        type="button"
                        disabled={disabled || !plan.available || checkout.isPending}
                        data-testid={`billing-choose-${plan.code}`}
                        onClick={() => checkout.mutate(plan)}
                        className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-2 text-[13px] font-semibold text-[var(--accent-fg)] hover:opacity-90 disabled:opacity-50"
                      >
                        {checkout.isPending && checkout.variables?.code === plan.code && (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        )}
                        {plan.available ? `${t("choose")} ${plan.name}` : t("notAvailable")}
                      </button>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
