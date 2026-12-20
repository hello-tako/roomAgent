import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Clock,
  ExternalLink,
  Loader2,
  RefreshCw,
} from "lucide-react";
import type { Locale } from "../../shared/i18n";

export type BillingBadgeTone = "neutral" | "accent" | "warning" | "success" | "danger";

/**
 * Canonical semantic badge tone for billing, subscription, invoice, and status labels.
 * Never returns `success` for `past_due`, `grace`, `canceled`, `refunded`, or `disputed`.
 */
export function billingStatusTone(status: string): BillingBadgeTone {
  switch (status.trim().toLowerCase()) {
    case "active":
    case "paid":
      return "success";
    case "trialing":
    case "on_trial":
      return "accent";
    case "grace":
    case "grace_period":
    case "canceling":
    case "cancelling":
    case "pending_cancel":
    case "dunning":
    case "paused":
    case "partially_refunded":
    case "pending_webhook":
    case "requested":
      return "warning";
    case "past_due":
    case "unpaid":
    case "canceled":
    case "cancelled":
    case "expired":
    case "failed":
    case "error":
    case "payment_failed":
    case "locked":
    case "suspended":
    case "refunded":
    case "disputed":
    case "revoked":
    case "removed":
    case "deleted":
      return "danger";
    default:
      return "neutral";
  }
}

const LOCALE_TAGS: Record<Locale, string> = {
  en: "en-US",
  vi: "vi-VN",
  ja: "ja-JP",
};

export function formatBillingDate(iso: string | null | undefined, locale: Locale): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 10);
  try {
    return new Intl.DateTimeFormat(LOCALE_TAGS[locale] ?? "en-US", {
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(ms));
  } catch {
    return iso.slice(0, 10);
  }
}

interface BannerCopy {
  reconcilingTitle: string;
  reconcilingBody: string;
  reconcileTimeoutTitle: string;
  reconcileTimeoutBody: string;
  refreshStatus: string;
  confirmedTitle: string;
  dismiss: string;
  trialTitle: (days: number) => string;
  trialEndsOn: (date: string) => string;
  pastDueTitle: string;
  pastDueBody: string;
  graceTitle: string;
  graceBody: string;
  graceUntil: (date: string) => string;
  updatePayment: string;
  cancelingTitle: string;
  cancelingBody: (date: string | null) => string;
  reactivate: string;
  disputedTitle: string;
  disputedBody: string;
  refundedTitle: string;
  refundedBody: string;
}

const COPY: Record<Locale, BannerCopy> = {
  en: {
    reconcilingTitle: "Confirming your subscription change…",
    reconcilingBody:
      "Waiting for Dodo Payments to confirm the update. This page refreshes automatically.",
    reconcileTimeoutTitle: "Payment confirmation is still pending",
    reconcileTimeoutBody:
      "Dodo Payments has not finished confirming your update yet. Check again in a moment.",
    refreshStatus: "Refresh status",
    confirmedTitle: "Subscription updated",
    dismiss: "Dismiss",
    trialTitle: (days) =>
      days === 1 ? "1 day left in your free trial" : `${days} days left in your free trial`,
    trialEndsOn: (date) => `Trial ends on ${date}.`,
    pastDueTitle: "Payment past due",
    pastDueBody: "Your latest renewal failed. Update your payment method to keep paid limits.",
    graceTitle: "Grace period active",
    graceBody:
      "Your subscription is in a grace period while payment is retried. Update your payment method soon.",
    graceUntil: (date) => `Grace period ends ${date}.`,
    updatePayment: "Update payment method",
    cancelingTitle: "Subscription scheduled to cancel",
    cancelingBody: (date) =>
      date
        ? `Your plan stays active until ${date}, then reverts to Free.`
        : "Your plan stays active until the end of the current billing period, then reverts to Free.",
    reactivate: "Reactivate",
    disputedTitle: "Payment disputed",
    disputedBody: "A chargeback or dispute is open on this subscription. Contact support for help.",
    refundedTitle: "Subscription refunded",
    refundedBody: "Your 14-day refund was processed and this workspace reverted to the Free plan.",
  },
  vi: {
    reconcilingTitle: "Đang xác nhận thay đổi gói…",
    reconcilingBody: "Đang chờ Dodo Payments xác nhận cập nhật. Trang này sẽ tự động làm mới.",
    reconcileTimeoutTitle: "Xác nhận thanh toán vẫn đang chờ",
    reconcileTimeoutBody:
      "Dodo Payments chưa hoàn tất xác nhận. Vui lòng kiểm tra lại sau ít phút.",
    refreshStatus: "Làm mới trạng thái",
    confirmedTitle: "Đã cập nhật gói dịch vụ",
    dismiss: "Đóng",
    trialTitle: (days) => `Còn ${days} ngày dùng thử miễn phí`,
    trialEndsOn: (date) => `Dùng thử kết thúc vào ${date}.`,
    pastDueTitle: "Thanh toán quá hạn",
    pastDueBody:
      "Lần gia hạn gần nhất không thành công. Hãy cập nhật phương thức thanh toán để giữ hạn mức trả phí.",
    graceTitle: "Đang trong thời gian gia hạn",
    graceBody:
      "Gói của bạn đang trong thời gian ân hạn trong khi thử thanh toán lại. Hãy sớm cập nhật thẻ.",
    graceUntil: (date) => `Thời gian ân hạn kết thúc ${date}.`,
    updatePayment: "Cập nhật phương thức thanh toán",
    cancelingTitle: "Gói đã lên lịch hủy",
    cancelingBody: (date) =>
      date
        ? `Gói vẫn hoạt động đến ${date}, sau đó chuyển về Free.`
        : "Gói vẫn hoạt động đến hết chu kỳ thanh toán hiện tại, sau đó chuyển về Free.",
    reactivate: "Kích hoạt lại",
    disputedTitle: "Thanh toán đang tranh chấp",
    disputedBody: "Đang có khiếu nại giao dịch trên gói này. Vui lòng liên hệ hỗ trợ.",
    refundedTitle: "Gói đã được hoàn tiền",
    refundedBody: "Yêu cầu hoàn tiền 14 ngày đã hoàn tất và workspace đã chuyển về gói Free.",
  },
  ja: {
    reconcilingTitle: "プラン変更を確認しています…",
    reconcilingBody: "Dodo Paymentsからの確認を待っています。このページは自動的に更新されます。",
    reconcileTimeoutTitle: "お支払いの確認が保留中です",
    reconcileTimeoutBody:
      "Dodo Paymentsの確認がまだ完了していません。しばらくしてから再確認してください。",
    refreshStatus: "状態を更新",
    confirmedTitle: "サブスクリプションを更新しました",
    dismiss: "閉じる",
    trialTitle: (days) => `無料トライアルは残り${days}日です`,
    trialEndsOn: (date) => `トライアル終了日: ${date}`,
    pastDueTitle: "お支払いが期限超過です",
    pastDueBody:
      "直近の更新決済に失敗しました。有料プランの上限を維持するためお支払い方法を更新してください。",
    graceTitle: "猶予期間中です",
    graceBody: "再決済の猶予期間中です。早めにお支払い方法を更新してください。",
    graceUntil: (date) => `猶予期間終了日: ${date}`,
    updatePayment: "お支払い方法を更新",
    cancelingTitle: "解約予定のサブスクリプション",
    cancelingBody: (date) =>
      date
        ? `現在のプランは${date}まで利用でき、その後Freeプランに戻ります。`
        : "現在の請求期間終了まで利用でき、その後Freeプランに戻ります。",
    reactivate: "再開する",
    disputedTitle: "お支払いに異議申し立てがあります",
    disputedBody:
      "このサブスクリプションに異議申し立てが登録されています。サポートまでご連絡ください。",
    refundedTitle: "返金済み",
    refundedBody: "14日間の返金が完了し、ワークスペースはFreeプランに戻りました。",
  },
};

export interface BillingStatusBannerProps {
  locale: Locale;
  status: string;
  trialEndsAt: string | null;
  graceUntil: string | null;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: string | null;
  portalAvailable: boolean;
  canManage: boolean;
  portalBusy?: boolean;
  reconciling: boolean;
  reconcileTimedOut: boolean;
  confirmedMessage: string | null;
  onOpenPortal: () => void;
  onReactivate?: () => void;
  onRefresh: () => void;
  onDismissConfirmed: () => void;
}

export function BillingStatusBanner({
  locale,
  status,
  trialEndsAt,
  graceUntil,
  cancelAtPeriodEnd,
  currentPeriodEnd,
  portalAvailable,
  canManage,
  portalBusy = false,
  reconciling,
  reconcileTimedOut,
  confirmedMessage,
  onOpenPortal,
  onReactivate,
  onRefresh,
  onDismissConfirmed,
}: BillingStatusBannerProps) {
  const copy = COPY[locale] ?? COPY.en;
  const normalized = status.trim().toLowerCase();
  const isTrialing =
    (normalized === "trialing" || normalized === "on_trial") && Boolean(trialEndsAt);
  const isPastDue = normalized === "past_due";
  const isGrace =
    normalized === "grace" || normalized === "grace_period" || normalized === "dunning";
  const isDisputed = normalized === "disputed";
  const isRefunded = normalized === "refunded";
  const isCanceling =
    cancelAtPeriodEnd &&
    normalized !== "canceled" &&
    normalized !== "cancelled" &&
    normalized !== "refunded" &&
    normalized !== "free";

  const trialDaysLeft = trialEndsAt
    ? Math.max(0, Math.ceil((Date.parse(trialEndsAt) - Date.now()) / 86_400_000))
    : 0;

  if (
    !reconciling &&
    !reconcileTimedOut &&
    !confirmedMessage &&
    !isTrialing &&
    !isPastDue &&
    !isGrace &&
    !isCanceling &&
    !isDisputed &&
    !isRefunded
  ) {
    return null;
  }

  return (
    <div className="space-y-3">
      {reconciling && (
        <div
          role="status"
          data-testid="billing-reconcile-banner"
          className="flex flex-wrap items-center gap-3 rounded-[18px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-4 shadow-[var(--k-shadow-xs)]"
        >
          <Loader2
            className="h-5 w-5 shrink-0 animate-spin text-[var(--k-accent)]"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold text-[var(--k-text)]">
              {copy.reconcilingTitle}
            </div>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-secondary)]">
              {copy.reconcilingBody}
            </p>
          </div>
        </div>
      )}

      {!reconciling && reconcileTimedOut && (
        <div
          role="status"
          data-testid="billing-reconcile-timeout-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] p-4 shadow-[var(--k-shadow-xs)]"
        >
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <Clock className="mt-0.5 h-5 w-5 shrink-0 text-[var(--k-warning)]" aria-hidden="true" />
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-[var(--k-text)]">
                {copy.reconcileTimeoutTitle}
              </div>
              <p className="mt-0.5 text-[13px] text-[var(--k-text-secondary)]">
                {copy.reconcileTimeoutBody}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2 text-[13px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)]"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {copy.refreshStatus}
          </button>
        </div>
      )}

      {!reconciling && confirmedMessage && (
        <div
          role="status"
          data-testid="billing-confirmed-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--k-success-border)] bg-[var(--k-success-soft)] p-4 shadow-[var(--k-shadow-xs)]"
        >
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <CheckCircle2
              className="mt-0.5 h-5 w-5 shrink-0 text-[var(--k-success)]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-[var(--k-success)]">
                {copy.confirmedTitle}
              </div>
              <p className="mt-0.5 text-[13px] text-[var(--k-text-secondary)]">
                {confirmedMessage}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onDismissConfirmed}
            className="inline-flex min-h-[44px] items-center justify-center rounded-xl px-3 text-[12.5px] font-medium text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
          >
            {copy.dismiss}
          </button>
        </div>
      )}

      {isTrialing && trialEndsAt && (
        <div
          role="status"
          data-testid="billing-trial-banner"
          className="flex flex-wrap items-start gap-3 rounded-[18px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-4 shadow-[var(--k-shadow-xs)]"
        >
          <CalendarClock
            className="mt-0.5 h-5 w-5 shrink-0 text-[var(--k-accent)]"
            aria-hidden="true"
          />
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold text-[var(--k-text)]">
              {copy.trialTitle(trialDaysLeft)}
            </div>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-secondary)]">
              {copy.trialEndsOn(formatBillingDate(trialEndsAt, locale))}
            </p>
          </div>
        </div>
      )}

      {(isPastDue || isGrace) && (
        <div
          role="alert"
          data-testid="billing-past-due-banner"
          className={`flex flex-wrap items-center justify-between gap-3 rounded-[18px] border p-4 shadow-[var(--k-shadow-xs)] ${
            isPastDue
              ? "border-[var(--k-danger-border)] bg-[var(--k-danger-soft)]"
              : "border-[var(--k-warning-border)] bg-[var(--k-warning-soft)]"
          }`}
        >
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <AlertTriangle
              className={`mt-0.5 h-5 w-5 shrink-0 ${
                isPastDue ? "text-[var(--k-danger)]" : "text-[var(--k-warning)]"
              }`}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div
                className={`text-[14px] font-semibold ${
                  isPastDue ? "text-[var(--k-danger)]" : "text-[var(--k-warning)]"
                }`}
              >
                {isPastDue ? copy.pastDueTitle : copy.graceTitle}
              </div>
              <p className="mt-0.5 text-[13px] text-[var(--k-text-secondary)]">
                {isPastDue ? copy.pastDueBody : copy.graceBody}
                {graceUntil ? ` ${copy.graceUntil(formatBillingDate(graceUntil, locale))}` : ""}
              </p>
            </div>
          </div>
          {portalAvailable && canManage && (
            <button
              type="button"
              data-testid="billing-update-payment-btn"
              disabled={portalBusy}
              onClick={onOpenPortal}
              className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] disabled:opacity-50 ${
                isPastDue ? "bg-[var(--k-danger)]" : "bg-[var(--k-warning)]"
              }`}
            >
              {portalBusy ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
              )}
              {copy.updatePayment}
            </button>
          )}
        </div>
      )}

      {isCanceling && (
        <div
          role="status"
          data-testid="billing-canceling-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] p-4 shadow-[var(--k-shadow-xs)]"
        >
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <AlertTriangle
              className="mt-0.5 h-5 w-5 shrink-0 text-[var(--k-warning)]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="text-[14px] font-semibold text-[var(--k-warning)]">
                {copy.cancelingTitle}
              </div>
              <p className="mt-0.5 text-[13px] text-[var(--k-text-secondary)]">
                {copy.cancelingBody(
                  currentPeriodEnd ? formatBillingDate(currentPeriodEnd, locale) : null,
                )}
              </p>
            </div>
          </div>
          {canManage && onReactivate && (
            <button
              type="button"
              onClick={onReactivate}
              className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)]"
            >
              {copy.reactivate}
            </button>
          )}
        </div>
      )}

      {(isDisputed || isRefunded) && (
        <div
          role="alert"
          data-testid={isDisputed ? "billing-disputed-banner" : "billing-refunded-banner"}
          className="flex items-start gap-3 rounded-[18px] border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-4 shadow-[var(--k-shadow-xs)]"
        >
          <AlertTriangle
            className="mt-0.5 h-5 w-5 shrink-0 text-[var(--k-danger)]"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <div className="text-[14px] font-semibold text-[var(--k-danger)]">
              {isDisputed ? copy.disputedTitle : copy.refundedTitle}
            </div>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-secondary)]">
              {isDisputed ? copy.disputedBody : copy.refundedBody}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
