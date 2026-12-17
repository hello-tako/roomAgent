import { CreditCard, ExternalLink, Loader2, ShieldAlert, Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  PLAN_LIST,
  PLANS,
  clampSeats,
  computePlanTotalCents,
  formatStorageBytes,
  formatUsd,
  normalizePlanTier,
  type BillingInterval,
  type PlanTier,
} from "../../../../../packages/domain/src/plans";
import {
  ConfirmDialog,
  type ConfirmDialogTone,
} from "../../../../../packages/ui/src/ConfirmDialog";
import {
  cancelUnifiedSubscription,
  changeUnifiedPlan,
  createUnifiedPortalSession,
  getUnifiedBilling,
  hasBlockingPaidSubscription,
  listUnifiedInvoices,
  reactivateUnifiedSubscription,
  refundUnifiedSubscription,
  updateUnifiedSeats,
  type UnifiedBillingInvoice,
  type UnifiedBillingSummary,
} from "../../api/billing";
import { ApiError, errorText } from "../../api/kumiro";
import { CONSOLE_URL } from "../../shared/constants";
import { useI18n, type Locale } from "../../shared/i18n";
import { FinOpsBreakerIcon } from "../../shared/kumiro-icons";
import { Badge, SkeletonRows, useToast } from "../../shared/ui";
import { useConsole } from "../ConsoleLayout";
import { BillingStatusBanner, billingStatusTone, formatBillingDate } from "./BillingStatusBanner";
import { InvoicesTable } from "./InvoicesTable";
import { TeamTab } from "./TeamTab";

export const BILLING_POLL_INTERVAL_MS = 2500;
export const BILLING_POLL_MAX_ATTEMPTS = 16; // 16 * 2.5s = 40s

const TIER_RANK: Record<PlanTier, number> = {
  free: 0,
  pro: 1,
  team: 2,
};

interface PollTarget {
  kind: "checkout" | "change_plan" | "seats";
  baselinePlanCode: string;
  baselineSeats: number;
  targetTier?: PlanTier;
  targetInterval?: BillingInterval | null;
  targetSeats?: number | null;
  targetPlanParam?: string | null;
}

interface PendingConfirm {
  title: string;
  description: string;
  confirmLabel: string;
  tone: ConfirmDialogTone;
  requireText?: string;
  run: () => Promise<void>;
}

type BillingTab = "billing" | "team";

interface BillingCopy {
  subtitle: string;
  tabsAria: string;
  tabBilling: string;
  tabTeam: string;
  currentSub: string;
  renewsOn: (date: string) => string;
  endsOn: (date: string) => string;
  managePortal: string;
  readOnlyNotice: string;
  billingDisabledNotice: string;
  teamSeats: string;
  teamSeatsHint: string;
  seatsInUse: (used: number, limit: number) => string;
  decreaseSeats: string;
  increaseSeats: string;
  usageHeading: string;
  usageSubtitle: string;
  meterRooms: string;
  meterAgents: string;
  meterToolCalls: string;
  meterStorage: string;
  meterSeats: string;
  plansHeading: string;
  currentPlan: string;
  upgrade: string;
  changePlan: string;
  downgradeFree: string;
  alwaysFree: string;
  trialGuarantee: (days: number) => string;
  refundGuarantee: (days: number) => string;
  taxNote: string;
  seatsLabel: string;
  perSeatSuffix: string;
  lifecycleHeading: string;
  lifecycleSubtitle: string;
  cancelSub: string;
  reactivateSub: string;
  requestRefund: string;
  refundHint: string;
  refundIneligibleHint: string;
  checkoutCancelled: string;
  checkoutCancelledDesc: string;
  pendingPlanToast: string;
  pendingPlanToastDesc: string;
  cancelScheduledToast: string;
  reactivatedToast: string;
  refundSuccessToast: string;
  refundRetryToast: string;
  seatsUpdatedToast: (n: number) => string;
  seatsScheduledToast: (n: number) => string;
  planConfirmed: (label: string) => string;
}

const COPY: Record<Locale, BillingCopy> = {
  en: {
    subtitle: "Manage your subscription, team seats, usage limits, invoices, and payment method.",
    tabsAria: "Billing sections",
    tabBilling: "Billing & invoices",
    tabTeam: "Team & seats",
    currentSub: "Current subscription",
    renewsOn: (date) => `Renews ${date}`,
    endsOn: (date) => `Ends ${date}`,
    managePortal: "Manage payment & billing portal",
    readOnlyNotice: "Only workspace owners, admins, or billing managers can modify billing.",
    billingDisabledNotice: "Billing actions are currently disabled for this deployment.",
    teamSeats: "Team seats",
    teamSeatsHint: "Increases apply immediately (prorated). Decreases apply on next billing date.",
    seatsInUse: (used, limit) => `${used} of ${limit} seats in use`,
    decreaseSeats: "Decrease seats",
    increaseSeats: "Increase seats",
    usageHeading: "Usage & limits",
    usageSubtitle: "Current workspace consumption against your active plan entitlements.",
    meterRooms: "Active rooms",
    meterAgents: "Active agents",
    meterToolCalls: "Tool calls / month",
    meterStorage: "Storage",
    meterSeats: "Seats",
    plansHeading: "Plans",
    currentPlan: "Current plan",
    upgrade: "Upgrade",
    changePlan: "Change plan",
    downgradeFree: "Downgrade to Free (end of period)",
    alwaysFree: "Always free",
    trialGuarantee: (days) => `${days}-day free trial · 100% 14-day refund`,
    refundGuarantee: (days) => `100% ${days}-day refund guarantee`,
    taxNote: "USD, tax calculated at checkout by Dodo Payments.",
    seatsLabel: "Seats",
    perSeatSuffix: "/seat",
    lifecycleHeading: "Subscription actions",
    lifecycleSubtitle: "Cancel at period end, reactivate, or request a 14-day refund.",
    cancelSub: "Cancel subscription",
    reactivateSub: "Reactivate",
    requestRefund: "Request 14-day 100% refund",
    refundHint: "Available within 14 days of your first paid invoice (workspace owner only).",
    refundIneligibleHint: "This workspace is not eligible for a 14-day refund.",
    checkoutCancelled: "Checkout cancelled",
    checkoutCancelledDesc: "No payment was taken.",
    pendingPlanToast: "Plan change submitted",
    pendingPlanToastDesc: "Waiting for Dodo Payments confirmation before updating limits.",
    cancelScheduledToast: "Cancellation scheduled for the end of the current period.",
    reactivatedToast: "Subscription reactivated.",
    refundSuccessToast: "100% 14-day refund issued.",
    refundRetryToast: "Refund issued; subscription cancellation is queued for retry.",
    seatsUpdatedToast: (n) => `Updated team seats to ${n}.`,
    seatsScheduledToast: (n) => `Seat reduction to ${n} scheduled for next billing date.`,
    planConfirmed: (label) => `Your subscription is now ${label}.`,
  },
  vi: {
    subtitle:
      "Quản lý gói dịch vụ, số ghế nhóm, hạn mức sử dụng, hóa đơn và phương thức thanh toán.",
    tabsAria: "Mục thanh toán",
    tabBilling: "Thanh toán & hóa đơn",
    tabTeam: "Nhóm & số ghế",
    currentSub: "Gói hiện tại",
    renewsOn: (date) => `Gia hạn ${date}`,
    endsOn: (date) => `Kết thúc ${date}`,
    managePortal: "Quản lý thanh toán & cổng hóa đơn",
    readOnlyNotice:
      "Chỉ chủ sở hữu, quản trị viên hoặc quản lý thanh toán mới có thể thay đổi gói.",
    billingDisabledNotice: "Chức năng thanh toán hiện đang tắt trên môi trường này.",
    teamSeats: "Số ghế Team",
    teamSeatsHint:
      "Tăng ghế áp dụng ngay (tính theo tỷ lệ). Giảm ghế áp dụng vào kỳ thanh toán tiếp theo.",
    seatsInUse: (used, limit) => `Đang dùng ${used}/${limit} ghế`,
    decreaseSeats: "Giảm ghế",
    increaseSeats: "Tăng ghế",
    usageHeading: "Mức sử dụng & hạn mức",
    usageSubtitle: "Mức sử dụng hiện tại của workspace so với quyền lợi gói đang hoạt động.",
    meterRooms: "Phòng đang hoạt động",
    meterAgents: "Agent đang hoạt động",
    meterToolCalls: "Lượt gọi công cụ / tháng",
    meterStorage: "Lưu trữ",
    meterSeats: "Số ghế",
    plansHeading: "Các gói",
    currentPlan: "Gói hiện tại",
    upgrade: "Nâng cấp",
    changePlan: "Đổi gói",
    downgradeFree: "Hạ xuống Free (cuối kỳ)",
    alwaysFree: "Luôn miễn phí",
    trialGuarantee: (days) => `Dùng thử ${days} ngày · Hoàn tiền 100% trong 14 ngày`,
    refundGuarantee: (days) => `Hoàn tiền 100% trong ${days} ngày`,
    taxNote: "USD, thuế được Dodo Payments tính khi thanh toán.",
    seatsLabel: "Số ghế",
    perSeatSuffix: "/ghế",
    lifecycleHeading: "Thao tác gói dịch vụ",
    lifecycleSubtitle: "Hủy vào cuối kỳ, kích hoạt lại hoặc yêu cầu hoàn tiền 14 ngày.",
    cancelSub: "Hủy gói dịch vụ",
    reactivateSub: "Kích hoạt lại",
    requestRefund: "Yêu cầu hoàn tiền 100% trong 14 ngày",
    refundHint: "Áp dụng trong 14 ngày kể từ hóa đơn trả phí đầu tiên (chỉ chủ sở hữu).",
    refundIneligibleHint: "Workspace này không đủ điều kiện hoàn tiền 14 ngày.",
    checkoutCancelled: "Đã hủy thanh toán",
    checkoutCancelledDesc: "Chưa có khoản tiền nào được thu.",
    pendingPlanToast: "Đã gửi yêu cầu đổi gói",
    pendingPlanToastDesc: "Đang chờ Dodo Payments xác nhận trước khi cập nhật hạn mức.",
    cancelScheduledToast: "Đã lên lịch hủy vào cuối chu kỳ hiện tại.",
    reactivatedToast: "Đã kích hoạt lại gói dịch vụ.",
    refundSuccessToast: "Đã hoàn tiền 100% trong 14 ngày.",
    refundRetryToast: "Đã hoàn tiền; việc hủy gói đang được xếp hàng thử lại.",
    seatsUpdatedToast: (n) => `Đã cập nhật số ghế Team thành ${n}.`,
    seatsScheduledToast: (n) => `Đã lên lịch giảm còn ${n} ghế vào kỳ thanh toán tiếp theo.`,
    planConfirmed: (label) => `Gói của bạn hiện là ${label}.`,
  },
  ja: {
    subtitle: "サブスクリプション、チーム席数、利用上限、請求書、お支払い方法を管理します。",
    tabsAria: "請求セクション",
    tabBilling: "請求と請求書",
    tabTeam: "チームと席数",
    currentSub: "現在のサブスクリプション",
    renewsOn: (date) => `次回更新: ${date}`,
    endsOn: (date) => `終了日: ${date}`,
    managePortal: "お支払い・請求ポータルを開く",
    readOnlyNotice: "請求設定を変更できるのはオーナー、管理者、請求担当者のみです。",
    billingDisabledNotice: "この環境では現在請求機能が無効になっています。",
    teamSeats: "チーム席数",
    teamSeatsHint: "増席は即時適用（日割り）されます。減席は次回請求日から適用されます。",
    seatsInUse: (used, limit) => `${limit}席中${used}席を使用中`,
    decreaseSeats: "席数を減らす",
    increaseSeats: "席数を増やす",
    usageHeading: "利用状況と上限",
    usageSubtitle: "現在のプラン上限に対するワークスペースの使用量です。",
    meterRooms: "アクティブなルーム",
    meterAgents: "アクティブなエージェント",
    meterToolCalls: "ツール呼び出し / 月",
    meterStorage: "ストレージ",
    meterSeats: "席数",
    plansHeading: "プラン",
    currentPlan: "現在のプラン",
    upgrade: "アップグレード",
    changePlan: "プラン変更",
    downgradeFree: "Freeへダウングレード（期間終了時）",
    alwaysFree: "ずっと無料",
    trialGuarantee: (days) => `${days}日間無料トライアル · 14日間全額返金保証`,
    refundGuarantee: (days) => `${days}日間100%返金保証`,
    taxNote: "USD建て。税金はDodo Payments決済時に計算されます。",
    seatsLabel: "席数",
    perSeatSuffix: "/席",
    lifecycleHeading: "サブスクリプション操作",
    lifecycleSubtitle: "期間終了時の解約、再開、または14日間返金を申請できます。",
    cancelSub: "サブスクリプションを解約",
    reactivateSub: "再開する",
    requestRefund: "14日間100%返金を申請",
    refundHint: "初回有料請求から14日以内に申請可能です（オーナーのみ）。",
    refundIneligibleHint: "このワークスペースは14日間返金の対象外です。",
    checkoutCancelled: "チェックアウトをキャンセルしました",
    checkoutCancelledDesc: "課金は行われていません。",
    pendingPlanToast: "プラン変更を送信しました",
    pendingPlanToastDesc: "Dodo Paymentsの確認完了後に上限が反映されます。",
    cancelScheduledToast: "現在の期間終了時の解約を予約しました。",
    reactivatedToast: "サブスクリプションを再開しました。",
    refundSuccessToast: "14日間100%返金が完了しました。",
    refundRetryToast: "返金が完了しました。解約処理を再試行キューに登録しました。",
    seatsUpdatedToast: (n) => `チーム席数を${n}席に更新しました。`,
    seatsScheduledToast: (n) => `次回請求日に${n}席へ減席するよう予約しました。`,
    planConfirmed: (label) => `現在のプランは ${label} です。`,
  },
};

function isPollSatisfied(next: UnifiedBillingSummary, target: PollTarget): boolean {
  const pendingChange = next.subscription?.pending_plan_change;
  if (pendingChange) return false;
  if (target.kind === "checkout") {
    const paidStatus = ["active", "trialing", "on_trial"].includes(next.status.toLowerCase());
    if (next.plan.tier === "free" || !paidStatus) return false;
    if (target.targetPlanParam) {
      const wantTier = normalizePlanTier(target.targetPlanParam);
      if (next.plan.code !== target.targetPlanParam && next.plan.tier !== wantTier) {
        return false;
      }
    }
    return true;
  }
  if (target.kind === "change_plan") {
    const tierMatches = !target.targetTier || next.plan.tier === target.targetTier;
    const intervalMatches = !target.targetInterval || next.plan.interval === target.targetInterval;
    const seatsMatches =
      target.targetSeats == null ||
      next.plan.tier !== "team" ||
      next.plan.seats === target.targetSeats;
    const changedFromBaseline =
      next.plan.code !== target.baselinePlanCode ||
      (target.targetSeats != null && next.plan.seats !== target.baselineSeats);
    return tierMatches && intervalMatches && seatsMatches && changedFromBaseline;
  }
  // seats
  return target.targetSeats != null && next.plan.seats === target.targetSeats;
}

function formatPlanLabel(
  tier: PlanTier,
  interval: BillingInterval | "none",
  monthlyLabel: string,
  yearlyLabel: string,
): string {
  const name = PLANS[tier].name;
  if (tier === "free" || interval === "none") return name;
  return `${name} · ${interval === "yearly" ? yearlyLabel : monthlyLabel}`;
}

function formatSeatsInUseError(err: unknown): string {
  if (err instanceof ApiError && err.status === 409 && err.code === "SEATS_IN_USE") {
    const active =
      typeof err.details?.active_members === "number" ? err.details.active_members : null;
    const pending =
      typeof err.details?.pending_invites === "number" ? err.details.pending_invites : null;
    const minSeats = typeof err.details?.min_seats === "number" ? err.details.min_seats : null;
    if (active !== null && pending !== null) {
      const parts = [
        `${active} active member${active === 1 ? "" : "s"}`,
        `${pending} pending invite${pending === 1 ? "" : "s"}`,
      ];
      if (minSeats !== null) parts.push(`minimum ${minSeats}`);
      return `Seats in use: ${parts.join(", ")}. Remove members or revoke invites before reducing seats.`;
    }
    return err.message;
  }
  return errorText(err, "Could not update seats.");
}

function meterToneClass(used: number, limit: number): string {
  if (limit <= 0) return "bg-[var(--k-accent)]";
  const ratio = used / limit;
  if (ratio >= 1) return "bg-[var(--k-danger)]";
  if (ratio >= 0.8) return "bg-[var(--k-warning)]";
  return "bg-[var(--k-accent)]";
}

export interface UnifiedBillingPageProps {
  orgId?: string;
  embedded?: boolean;
  refreshKey?: number;
  onSummaryLoaded?: (summary: UnifiedBillingSummary | null) => void;
}

export function UnifiedBillingPage({
  orgId: propOrgId,
  embedded = false,
  refreshKey = 0,
  onSummaryLoaded,
}: UnifiedBillingPageProps) {
  const { orgId: consoleOrgId } = useConsole();
  const orgId = propOrgId ?? consoleOrgId;
  const { locale, t } = useI18n();
  const copy = COPY[locale] ?? COPY.en;
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const activeTab: BillingTab = !embedded && params.get("tab") === "team" ? "team" : "billing";

  const switchTab = (tab: BillingTab) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (tab === "team") {
          next.set("tab", "team");
        } else {
          next.delete("tab");
        }
        return next;
      },
      { replace: true },
    );
  };

  const checkoutParam =
    params.get("checkout") === "complete" || params.get("status") === "success"
      ? "complete"
      : params.get("checkout") === "cancelled"
        ? "cancelled"
        : null;
  const targetPlanParam = params.get("plan");

  const [scopedSummary, setScopedSummary] = useState<{
    orgId: string;
    data: UnifiedBillingSummary;
  } | null>(null);
  const [scopedInvoices, setScopedInvoices] = useState<{
    orgId: string;
    items: UnifiedBillingInvoice[];
  } | null>(null);
  const summary = scopedSummary && scopedSummary.orgId === orgId ? scopedSummary.data : null;
  const invoices = scopedInvoices && scopedInvoices.orgId === orgId ? scopedInvoices.items : [];
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [seatsError, setSeatsError] = useState<string | null>(null);
  const [interval, setIntervalState] = useState<BillingInterval>("monthly");
  const intervalInitializedRef = useRef(false);
  const checkoutHandledRef = useRef<string | null>(null);
  const [targetTeamSeats, setTargetTeamSeats] = useState<number>(PLANS.team.minSeats);
  const [busy, setBusy] = useState(false);
  const [portalBusy, setPortalBusy] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

  const [reconciling, setReconciling] = useState(checkoutParam === "complete");
  const [reconcileTimedOut, setReconcileTimedOut] = useState(false);
  const [confirmedMessage, setConfirmedMessage] = useState<string | null>(null);

  const activeOrgIdRef = useRef(orgId);
  activeOrgIdRef.current = orgId;
  const prevOrgIdRef = useRef(orgId);
  const requestSeqRef = useRef(0);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const onSummaryLoadedRef = useRef(onSummaryLoaded);
  onSummaryLoadedRef.current = onSummaryLoaded;

  const stopPolling = useCallback(() => {
    pollSeqRef.current += 1;
    if (pollTimerRef.current !== null) {
      globalThis.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [stopPolling]);

  useEffect(() => {
    activeOrgIdRef.current = orgId;
    if (prevOrgIdRef.current !== orgId) {
      prevOrgIdRef.current = orgId;
      stopPolling();
      requestSeqRef.current += 1;
      intervalInitializedRef.current = false;
      checkoutHandledRef.current = null;
      setScopedSummary(null);
      setScopedInvoices(null);
      setLoadError(null);
      setSeatsError(null);
      setLoading(Boolean(orgId));
      setBusy(false);
      setPortalBusy(false);
      setPendingConfirm(null);
      setTargetTeamSeats(PLANS.team.minSeats);
      setReconciling(false);
      setReconcileTimedOut(false);
      setConfirmedMessage(null);
    }
    return () => {
      stopPolling();
      requestSeqRef.current += 1;
    };
  }, [orgId, stopPolling]);

  const fetchBillingState = useCallback(async (): Promise<UnifiedBillingSummary | null> => {
    if (!orgId) return null;
    const targetOrgId = orgId;
    const reqSeq = ++requestSeqRef.current;
    const [billingRes, invoicesRes] = await Promise.allSettled([
      getUnifiedBilling(targetOrgId),
      listUnifiedInvoices(targetOrgId),
    ]);
    if (
      !mountedRef.current ||
      activeOrgIdRef.current !== targetOrgId ||
      requestSeqRef.current !== reqSeq
    ) {
      return null;
    }

    if (billingRes.status === "rejected") {
      setLoadError(errorText(billingRes.reason, "Could not load billing."));
      setLoading(false);
      onSummaryLoadedRef.current?.(null);
      return null;
    }

    const next = billingRes.value;
    setScopedSummary({ orgId: targetOrgId, data: next });
    setLoadError(null);
    if (invoicesRes.status === "fulfilled") {
      setScopedInvoices({ orgId: targetOrgId, items: invoicesRes.value });
    }
    if (!intervalInitializedRef.current) {
      setIntervalState(next.plan.interval === "yearly" ? "yearly" : "monthly");
      if (next.plan.tier === "team") {
        setTargetTeamSeats(clampSeats("team", next.plan.seats));
      }
      intervalInitializedRef.current = true;
    }
    setLoading(false);
    onSummaryLoadedRef.current?.(next);
    return next;
  }, [orgId]);

  const startPolling = useCallback(
    (target: PollTarget) => {
      stopPolling();
      const targetOrgId = orgId;
      if (!targetOrgId || activeOrgIdRef.current !== targetOrgId) return;
      const seq = pollSeqRef.current;
      let attempts = 0;
      setReconciling(true);
      setReconcileTimedOut(false);
      setConfirmedMessage(null);

      const timerId = globalThis.setInterval(() => {
        if (
          !mountedRef.current ||
          pollSeqRef.current !== seq ||
          activeOrgIdRef.current !== targetOrgId
        ) {
          globalThis.clearInterval(timerId);
          return;
        }
        attempts += 1;
        void fetchBillingState().then((next) => {
          if (
            !mountedRef.current ||
            pollSeqRef.current !== seq ||
            activeOrgIdRef.current !== targetOrgId
          ) {
            return;
          }
          if (next && isPollSatisfied(next, target)) {
            stopPolling();
            setReconciling(false);
            setReconcileTimedOut(false);
            const label = formatPlanLabel(
              next.plan.tier,
              next.plan.interval,
              t.pricing.monthly,
              t.pricing.yearly,
            );
            const seatSuffix =
              next.plan.tier === "team"
                ? ` (${next.plan.seats} ${copy.seatsLabel.toLowerCase()})`
                : "";
            const msg = copy.planConfirmed(`${label}${seatSuffix}`);
            setConfirmedMessage(msg);
            pushToast({ tone: "success", title: msg });
            if (target.kind === "checkout") {
              setParams({}, { replace: true });
            }
          } else if (attempts >= BILLING_POLL_MAX_ATTEMPTS) {
            stopPolling();
            setReconciling(false);
            setReconcileTimedOut(true);
            if (target.kind === "checkout") {
              setParams({}, { replace: true });
            }
          }
        });
      }, BILLING_POLL_INTERVAL_MS);
      pollTimerRef.current = timerId;
    },
    [
      copy,
      fetchBillingState,
      orgId,
      pushToast,
      setParams,
      stopPolling,
      t.pricing.monthly,
      t.pricing.yearly,
    ],
  );

  useEffect(() => {
    if (!embedded) {
      document.title = `${t.console.nav.billing} · Kumiro Console`;
    }
    void fetchBillingState();
  }, [embedded, fetchBillingState, refreshKey, t.console.nav.billing]);

  useEffect(() => {
    if (!checkoutParam || !orgId) return;
    if (checkoutHandledRef.current === checkoutParam) return;
    checkoutHandledRef.current = checkoutParam;

    if (checkoutParam === "cancelled") {
      pushToast({
        tone: "info",
        title: copy.checkoutCancelled,
        description: copy.checkoutCancelledDesc,
      });
      setParams({}, { replace: true });
      return;
    }

    startPolling({
      kind: "checkout",
      baselinePlanCode: summary?.plan.code ?? "free",
      baselineSeats: summary?.plan.seats ?? 1,
      targetPlanParam,
    });
  }, [
    checkoutParam,
    copy.checkoutCancelled,
    copy.checkoutCancelledDesc,
    orgId,
    pushToast,
    setParams,
    startPolling,
    summary?.plan.code,
    summary?.plan.seats,
    targetPlanParam,
  ]);

  const handleOpenPortal = async () => {
    if (!orgId || portalBusy) return;
    const targetOrgId = orgId;
    setPortalBusy(true);
    try {
      const res = await createUnifiedPortalSession(targetOrgId);
      if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
      window.location.assign(res.url);
    } catch (err) {
      if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
      pushToast({
        tone: "error",
        title: "Billing portal unavailable",
        description: errorText(err, "Could not open billing portal."),
      });
      setPortalBusy(false);
    }
  };

  const hasPaidSub = hasBlockingPaidSubscription(summary);
  const canManage = Boolean(summary?.can_manage);
  const billingDisabled = Boolean(summary?.billing_disabled_explicit);

  const requestSeatStep = (delta: number) => {
    if (!summary || busy || !canManage) return;
    const current = clampSeats("team", summary.plan.seats);
    const next = clampSeats("team", current + delta);
    if (next === current) return;
    const isIncrease = next > current;
    const activeInterval: BillingInterval =
      summary.plan.interval === "yearly" ? "yearly" : "monthly";
    const totalUsd = computePlanTotalCents("team", activeInterval, next) / 100;
    const periodShort = activeInterval === "yearly" ? "yr" : "mo";

    setPendingConfirm({
      tone: isIncrease ? "default" : "warning",
      title: isIncrease ? "Add team seats?" : "Reduce team seats?",
      description: isIncrease
        ? `Change Team seats from ${current} to ${next} (${formatUsd(totalUsd)}/${periodShort}). Effective immediately with prorated billing.`
        : `Change Team seats from ${current} to ${next} (${formatUsd(totalUsd)}/${periodShort}). Effective on next billing date.`,
      confirmLabel: "Update seats",
      run: async () => {
        const targetOrgId = orgId;
        setBusy(true);
        setSeatsError(null);
        try {
          const res = await updateUnifiedSeats(targetOrgId, next);
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          if (res.status === "requested") {
            if (res.effective_at === "immediately") {
              pushToast({
                tone: "info",
                title: copy.pendingPlanToast,
                description: copy.pendingPlanToastDesc,
              });
              startPolling({
                kind: "seats",
                baselinePlanCode: summary.plan.code,
                baselineSeats: current,
                targetSeats: next,
              });
            } else {
              await fetchBillingState();
              if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
              pushToast({ tone: "info", title: copy.seatsScheduledToast(next) });
            }
          } else {
            await fetchBillingState();
            if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
            pushToast({ tone: "success", title: copy.seatsUpdatedToast(next) });
          }
        } catch (err) {
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          const msg = formatSeatsInUseError(err);
          setSeatsError(msg);
          pushToast({ tone: "error", title: msg });
        } finally {
          if (mountedRef.current && activeOrgIdRef.current === targetOrgId) {
            setBusy(false);
          }
        }
      },
    });
  };

  const requestPlanSelect = (targetTier: PlanTier) => {
    if (!summary || busy || !canManage) return;
    const seatsForTarget = targetTier === "team" ? clampSeats("team", targetTeamSeats) : 1;
    const label = formatPlanLabel(
      targetTier,
      targetTier === "free" ? "none" : interval,
      t.pricing.monthly,
      t.pricing.yearly,
    );

    if (!hasPaidSub && targetTier !== "free") {
      const totalUsd = computePlanTotalCents(targetTier, interval, seatsForTarget) / 100;
      const periodShort = interval === "yearly" ? "yr" : "mo";
      setPendingConfirm({
        tone: "default",
        title: `Upgrade to ${label}?`,
        description: `Continue to Dodo Payments checkout for ${label} (${formatUsd(totalUsd)}/${periodShort}${
          targetTier === "team" ? `, ${seatsForTarget} seats` : ""
        }).`,
        confirmLabel: "Continue to checkout",
        run: async () => {
          const q = new URLSearchParams({ plan: `${targetTier}_${interval}` });
          if (targetTier === "team") q.set("seats", String(seatsForTarget));
          void navigate(`${CONSOLE_URL}/checkout?${q.toString()}`);
        },
      });
      return;
    }

    if (targetTier === "free") {
      setPendingConfirm({
        tone: "warning",
        title: "Downgrade to Free?",
        description:
          "Your paid subscription will cancel at the end of the current billing period and revert to the Free plan.",
        confirmLabel: "Downgrade to Free",
        run: async () => {
          const targetOrgId = orgId;
          setBusy(true);
          try {
            await changeUnifiedPlan(targetOrgId, { plan_code: "free" });
            if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
            await fetchBillingState();
            if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
            pushToast({ tone: "info", title: copy.cancelScheduledToast });
          } catch (err) {
            if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
            pushToast({ tone: "error", title: errorText(err, "Could not downgrade plan.") });
          } finally {
            if (mountedRef.current && activeOrgIdRef.current === targetOrgId) {
              setBusy(false);
            }
          }
        },
      });
      return;
    }

    const isUpgrade = TIER_RANK[targetTier] > TIER_RANK[summary.plan.tier];
    const isDowngrade = TIER_RANK[targetTier] < TIER_RANK[summary.plan.tier];
    const totalUsd = computePlanTotalCents(targetTier, interval, seatsForTarget) / 100;
    const periodShort = interval === "yearly" ? "yr" : "mo";

    setPendingConfirm({
      tone: isDowngrade ? "warning" : "default",
      title: isUpgrade
        ? `Upgrade to ${label}?`
        : isDowngrade
          ? `Downgrade to ${label}?`
          : `Change plan to ${label}?`,
      description: `Switch subscription to ${label} (${formatUsd(totalUsd)}/${periodShort}${
        targetTier === "team" ? `, ${seatsForTarget} seats` : ""
      }). Updates take effect once Dodo Payments confirms the webhook.`,
      confirmLabel: isUpgrade ? copy.upgrade : copy.changePlan,
      run: async () => {
        const targetOrgId = orgId;
        setBusy(true);
        setSeatsError(null);
        try {
          const res = await changeUnifiedPlan(targetOrgId, {
            plan_code: targetTier,
            interval,
            seats: targetTier === "team" ? seatsForTarget : undefined,
          });
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          if (res.status === "pending_webhook") {
            pushToast({
              tone: "info",
              title: copy.pendingPlanToast,
              description: copy.pendingPlanToastDesc,
            });
            startPolling({
              kind: "change_plan",
              baselinePlanCode: summary.plan.code,
              baselineSeats: summary.plan.seats,
              targetTier: res.pending_plan_tier ?? targetTier,
              targetInterval: res.pending_billing_interval ?? interval,
              targetSeats:
                res.pending_seat_quantity ?? (targetTier === "team" ? seatsForTarget : 1),
            });
          } else {
            await fetchBillingState();
            if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
            pushToast({
              tone: "info",
              title:
                res.status === "cancel_scheduled"
                  ? copy.cancelScheduledToast
                  : copy.pendingPlanToast,
            });
          }
        } catch (err) {
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          const msg = formatSeatsInUseError(err);
          if (err instanceof ApiError && err.code === "SEATS_IN_USE") {
            setSeatsError(msg);
          }
          pushToast({ tone: "error", title: msg });
        } finally {
          if (mountedRef.current && activeOrgIdRef.current === targetOrgId) {
            setBusy(false);
          }
        }
      },
    });
  };

  const requestCancel = () => {
    if (!summary || busy || !canManage) return;
    setPendingConfirm({
      tone: "warning",
      title: "Cancel subscription?",
      description: summary.plan.current_period_end
        ? `Your subscription will remain active until ${formatBillingDate(summary.plan.current_period_end, locale)}, then revert to Free.`
        : "Your subscription will cancel at the end of the current billing period and revert to Free.",
      confirmLabel: copy.cancelSub,
      run: async () => {
        const targetOrgId = orgId;
        setBusy(true);
        try {
          await cancelUnifiedSubscription(targetOrgId, { cancel_at_period_end: true });
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          await fetchBillingState();
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          pushToast({ tone: "info", title: copy.cancelScheduledToast });
        } catch (err) {
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          pushToast({ tone: "error", title: errorText(err, "Could not cancel subscription.") });
        } finally {
          if (mountedRef.current && activeOrgIdRef.current === targetOrgId) {
            setBusy(false);
          }
        }
      },
    });
  };

  const requestReactivate = () => {
    if (!summary || busy || !canManage) return;
    setPendingConfirm({
      tone: "default",
      title: "Reactivate subscription?",
      description: "Resume automatic renewal at the end of your current billing period.",
      confirmLabel: copy.reactivateSub,
      run: async () => {
        const targetOrgId = orgId;
        setBusy(true);
        try {
          await reactivateUnifiedSubscription(targetOrgId);
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          await fetchBillingState();
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          pushToast({ tone: "success", title: copy.reactivatedToast });
        } catch (err) {
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          pushToast({
            tone: "error",
            title: errorText(err, "Could not reactivate subscription."),
          });
        } finally {
          if (mountedRef.current && activeOrgIdRef.current === targetOrgId) {
            setBusy(false);
          }
        }
      },
    });
  };

  const requestRefund = () => {
    if (!summary || busy || !summary.refund_eligible || !summary.is_owner) return;
    setPendingConfirm({
      tone: "danger",
      title: "Request 14-day 100% refund?",
      description:
        "This issues a full refund for your eligible first paid invoice and immediately downgrades this workspace to the Free plan.",
      confirmLabel: copy.requestRefund,
      requireText: "REFUND",
      run: async () => {
        const targetOrgId = orgId;
        setBusy(true);
        try {
          const res = await refundUnifiedSubscription(targetOrgId, { reason: "14_day_guarantee" });
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          await fetchBillingState();
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          if (res.dodo_cancel_pending) {
            pushToast({ tone: "warning", title: copy.refundRetryToast });
          } else {
            pushToast({ tone: "success", title: copy.refundSuccessToast });
          }
        } catch (err) {
          if (!mountedRef.current || activeOrgIdRef.current !== targetOrgId) return;
          pushToast({ tone: "error", title: errorText(err, "Refund request failed.") });
        } finally {
          if (mountedRef.current && activeOrgIdRef.current === targetOrgId) {
            setBusy(false);
          }
        }
      },
    });
  };

  const wrapperCls = embedded
    ? "min-w-0 space-y-6"
    : "mx-auto w-full max-w-[1200px] min-w-0 space-y-6 p-4 sm:p-6";

  const currentTier = summary?.plan.tier ?? "free";
  const currentInterval = summary?.plan.interval ?? "none";
  const currentSeats = summary
    ? currentTier === "team"
      ? clampSeats("team", summary.plan.seats)
      : 1
    : 1;

  const usageMeters = summary
    ? [
        {
          key: "rooms",
          label: copy.meterRooms,
          used: summary.usage.rooms,
          limit: summary.usage.rooms_limit,
          usedText: summary.usage.rooms.toLocaleString("en-US"),
          limitText: summary.usage.rooms_limit.toLocaleString("en-US"),
        },
        {
          key: "agents",
          label: copy.meterAgents,
          used: summary.usage.agents,
          limit: summary.usage.agents_limit,
          usedText: summary.usage.agents.toLocaleString("en-US"),
          limitText: summary.usage.agents_limit.toLocaleString("en-US"),
        },
        {
          key: "tool_calls",
          label: copy.meterToolCalls,
          used: summary.usage.tool_calls,
          limit: summary.usage.tool_calls_limit,
          usedText: summary.usage.tool_calls.toLocaleString("en-US"),
          limitText: summary.usage.tool_calls_limit.toLocaleString("en-US"),
        },
        {
          key: "storage",
          label: copy.meterStorage,
          used: summary.usage.storage_bytes,
          limit: summary.usage.storage_bytes_limit,
          usedText: formatStorageBytes(summary.usage.storage_bytes),
          limitText: formatStorageBytes(summary.usage.storage_bytes_limit),
        },
        ...(currentTier === "team"
          ? [
              {
                key: "seats",
                label: copy.meterSeats,
                used: summary.usage.seats_used,
                limit: currentSeats,
                usedText: String(summary.usage.seats_used),
                limitText: String(currentSeats),
              },
            ]
          : []),
      ]
    : [];

  return (
    <div className={wrapperCls} data-testid="unified-billing-page">
      {!embedded && (
        <header className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 items-start gap-3.5">
              <div
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                aria-hidden="true"
              >
                <FinOpsBreakerIcon size={20} />
              </div>
              <div className="min-w-0">
                <h1 className="font-(family-name:--k-font-display) text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
                  {t.console.nav.billing}
                </h1>
                <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">{copy.subtitle}</p>
              </div>
            </div>
          </div>

          <div
            role="tablist"
            aria-label={copy.tabsAria}
            data-testid="billing-tabs"
            className="mt-4 inline-flex max-w-full flex-wrap gap-1.5 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1.5"
          >
            <button
              type="button"
              role="tab"
              id="billing-tab-billing"
              aria-selected={activeTab === "billing"}
              aria-controls="billing-panel-billing"
              data-testid="billing-tab-billing"
              onClick={() => switchTab("billing")}
              className={`inline-flex min-h-[44px] items-center gap-2 rounded-[10px] px-3.5 py-2 text-[13px] font-medium transition-all ${
                activeTab === "billing"
                  ? "border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                  : "border border-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-surface)]/60 hover:text-[var(--k-text)]"
              }`}
            >
              <CreditCard className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{copy.tabBilling}</span>
            </button>
            <button
              type="button"
              role="tab"
              id="billing-tab-team"
              aria-selected={activeTab === "team"}
              aria-controls="billing-panel-team"
              data-testid="billing-tab-team"
              onClick={() => switchTab("team")}
              className={`inline-flex min-h-[44px] items-center gap-2 rounded-[10px] px-3.5 py-2 text-[13px] font-medium transition-all ${
                activeTab === "team"
                  ? "border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                  : "border border-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-surface)]/60 hover:text-[var(--k-text)]"
              }`}
            >
              <Users className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{copy.tabTeam}</span>
            </button>
          </div>
        </header>
      )}

      {activeTab === "team" ? (
        <div
          role="tabpanel"
          id="billing-panel-team"
          aria-labelledby="billing-tab-team"
          data-testid="billing-panel-team"
        >
          <TeamTab orgId={orgId} />
        </div>
      ) : (
        <div
          role={embedded ? undefined : "tabpanel"}
          id={embedded ? undefined : "billing-panel-billing"}
          aria-labelledby={embedded ? undefined : "billing-tab-billing"}
          className="space-y-6"
        >
          {loadError && (
            <div
              role="alert"
              data-testid="billing-load-error"
              className="rounded-2xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-4 text-[13px] text-[var(--k-danger)]"
            >
              {loadError}
            </div>
          )}

          {loading || !summary ? (
            !loadError ? (
              <SkeletonRows rows={5} />
            ) : null
          ) : (
            <>
              <BillingStatusBanner
                locale={locale}
                status={summary.status}
                trialEndsAt={summary.trial_ends_at}
                graceUntil={summary.grace_until}
                cancelAtPeriodEnd={summary.cancel_at_period_end}
                currentPeriodEnd={summary.plan.current_period_end}
                portalAvailable={summary.portal_available}
                canManage={canManage}
                portalBusy={portalBusy}
                reconciling={reconciling}
                reconcileTimedOut={reconcileTimedOut}
                confirmedMessage={confirmedMessage}
                onOpenPortal={() => void handleOpenPortal()}
                onReactivate={requestReactivate}
                onRefresh={() => void fetchBillingState()}
                onDismissConfirmed={() => setConfirmedMessage(null)}
              />

              {billingDisabled && (
                <div
                  role="status"
                  data-testid="billing-disabled-notice"
                  className="rounded-[16px] border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] p-3.5 text-[13px] text-[var(--k-text-secondary)]"
                >
                  {copy.billingDisabledNotice}
                </div>
              )}

              {!canManage && (
                <div
                  role="status"
                  data-testid="billing-readonly-notice"
                  className="rounded-[16px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5 text-[13px] text-[var(--k-text-secondary)]"
                >
                  {copy.readOnlyNotice}
                </div>
              )}

              {/* Current Subscription Card */}
              <section
                aria-labelledby="billing-current-heading"
                data-testid="billing-current-card"
                className="k-mesh-bg min-w-0 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] sm:p-6"
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        id="billing-current-heading"
                        className="font-mono text-[11px] font-semibold uppercase tracking-wider text-[var(--k-text-muted)]"
                      >
                        {copy.currentSub}
                      </span>
                      <Badge tone="neutral">{PLANS[currentTier].name}</Badge>
                      <Badge tone={billingStatusTone(summary.status)}>
                        {summary.status.toUpperCase()}
                      </Badge>
                    </div>
                    <div className="mt-2 font-(family-name:--k-font-display) text-[26px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
                      {formatPlanLabel(
                        currentTier,
                        currentInterval,
                        t.pricing.monthly,
                        t.pricing.yearly,
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-[var(--k-text-secondary)]">
                      <span className="font-mono font-semibold text-[var(--k-text)]">
                        {currentTier === "free"
                          ? formatUsd(0)
                          : `${formatUsd(
                              computePlanTotalCents(
                                currentTier,
                                currentInterval === "yearly" ? "yearly" : "monthly",
                                currentSeats,
                              ) / 100,
                            )}/${currentInterval === "yearly" ? "yr" : "mo"}`}
                      </span>
                      {currentTier === "team" && (
                        <span className="font-mono text-[12px] text-[var(--k-text-muted)]">
                          {formatUsd(
                            currentInterval === "yearly"
                              ? PLANS.team.yearlyPriceUsd
                              : PLANS.team.monthlyPriceUsd,
                          )}{" "}
                          × {currentSeats} {copy.seatsLabel.toLowerCase()}
                        </span>
                      )}
                      {summary.plan.current_period_end && currentTier !== "free" && (
                        <span className="text-[12.5px] text-[var(--k-text-muted)]">
                          {summary.cancel_at_period_end
                            ? copy.endsOn(
                                formatBillingDate(summary.plan.current_period_end, locale),
                              )
                            : copy.renewsOn(
                                formatBillingDate(summary.plan.current_period_end, locale),
                              )}
                        </span>
                      )}
                    </div>
                  </div>

                  {summary.portal_available && canManage && (
                    <button
                      type="button"
                      data-testid="billing-portal-btn"
                      disabled={portalBusy || billingDisabled}
                      onClick={() => void handleOpenPortal()}
                      className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)] disabled:opacity-50"
                    >
                      {portalBusy ? (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <ExternalLink className="h-4 w-4" aria-hidden="true" />
                      )}
                      {copy.managePortal}
                    </button>
                  )}
                </div>

                {currentTier === "team" && (
                  <div className="mt-5 border-t border-[var(--k-border)] pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-semibold text-[var(--k-text)]">
                          {copy.teamSeats}
                        </div>
                        <p className="mt-0.5 text-[12px] text-[var(--k-text-muted)]">
                          {copy.teamSeatsHint}
                        </p>
                        <p className="mt-0.5 font-mono text-[11.5px] text-[var(--k-text-secondary)]">
                          {PLANS.team.minSeats}–{PLANS.team.maxSeats} ·{" "}
                          {copy.seatsInUse(summary.usage.seats_used, currentSeats)}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          aria-label={copy.decreaseSeats}
                          data-testid="billing-seats-dec"
                          disabled={
                            busy ||
                            !canManage ||
                            billingDisabled ||
                            currentSeats <= PLANS.team.minSeats
                          }
                          onClick={() => requestSeatStep(-1)}
                          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] font-mono text-[16px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] disabled:opacity-50"
                        >
                          -
                        </button>
                        <span
                          data-testid="billing-seat-count"
                          className="min-w-[40px] text-center font-mono text-[15px] font-semibold text-[var(--k-text)]"
                        >
                          {currentSeats}
                        </span>
                        <button
                          type="button"
                          aria-label={copy.increaseSeats}
                          data-testid="billing-seats-inc"
                          disabled={
                            busy ||
                            !canManage ||
                            billingDisabled ||
                            currentSeats >= PLANS.team.maxSeats
                          }
                          onClick={() => requestSeatStep(1)}
                          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] font-mono text-[16px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] disabled:opacity-50"
                        >
                          +
                        </button>
                      </div>
                    </div>
                    {seatsError && (
                      <div
                        role="alert"
                        data-testid="billing-seats-error"
                        className="mt-3 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-3 text-[12.5px] text-[var(--k-danger)]"
                      >
                        {seatsError}
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Usage Meters */}
              <section
                aria-labelledby="billing-usage-heading"
                data-testid="billing-usage-section"
                className="min-w-0 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5"
              >
                <h2
                  id="billing-usage-heading"
                  className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                >
                  {copy.usageHeading}
                </h2>
                <p className="mt-0.5 text-[12.5px] text-[var(--k-text-muted)]">
                  {copy.usageSubtitle}
                </p>

                <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {usageMeters.map((m) => {
                    const pct =
                      m.limit > 0 ? Math.min(100, Math.round((m.used / m.limit) * 100)) : 0;
                    return (
                      <div
                        key={m.key}
                        data-testid={`billing-meter-${m.key}`}
                        className="min-w-0 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5"
                      >
                        <div className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                          {m.label}
                        </div>
                        <div className="mt-1.5 font-mono text-[15px] font-semibold text-[var(--k-text)]">
                          {m.usedText}{" "}
                          <span className="text-[12px] font-normal text-[var(--k-text-muted)]">
                            / {m.limitText}
                          </span>
                        </div>
                        <div
                          className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--k-border)]"
                          aria-hidden="true"
                        >
                          <div
                            className={`h-full rounded-full transition-all ${meterToneClass(m.used, m.limit)}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Plan Selector & Interval Toggle */}
              <section aria-labelledby="billing-plans-heading" className="min-w-0">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2
                      id="billing-plans-heading"
                      className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                    >
                      {copy.plansHeading}
                    </h2>
                    <p className="mt-0.5 text-[12px] text-[var(--k-text-muted)]">{copy.taxNote}</p>
                  </div>
                  <div
                    role="group"
                    aria-label="Billing interval"
                    className="inline-flex rounded-[12px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1"
                  >
                    <button
                      type="button"
                      data-testid="billing-interval-monthly"
                      aria-pressed={interval === "monthly"}
                      onClick={() => setIntervalState("monthly")}
                      className={`min-h-[44px] rounded-[9px] px-3.5 py-2 text-[12.5px] font-semibold transition-all ${
                        interval === "monthly"
                          ? "bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                          : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      {t.pricing.monthly}
                    </button>
                    <button
                      type="button"
                      data-testid="billing-interval-yearly"
                      aria-pressed={interval === "yearly"}
                      onClick={() => setIntervalState("yearly")}
                      className={`min-h-[44px] rounded-[9px] px-3.5 py-2 text-[12.5px] font-semibold transition-all ${
                        interval === "yearly"
                          ? "bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                          : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      {t.pricing.yearly} ({t.pricing.saveBadge})
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  {PLAN_LIST.map((plan) => {
                    const isCurrent =
                      plan.tier === "free"
                        ? currentTier === "free"
                        : currentTier === plan.tier && currentInterval === interval;
                    const unitUsd =
                      interval === "yearly" ? plan.yearlyPriceUsd : plan.monthlyPriceUsd;
                    const periodShort = interval === "yearly" ? "yr" : "mo";
                    const showTeamSeatPicker = plan.seatBased && currentTier !== "team";
                    const isUpgrade = TIER_RANK[plan.tier] > TIER_RANK[currentTier];
                    const buttonLabel = isCurrent
                      ? copy.currentPlan
                      : plan.tier === "free"
                        ? copy.downgradeFree
                        : isUpgrade
                          ? copy.upgrade
                          : copy.changePlan;
                    const buttonDisabled =
                      isCurrent ||
                      busy ||
                      reconciling ||
                      !canManage ||
                      billingDisabled ||
                      (plan.tier === "free" && !hasPaidSub);

                    return (
                      <div
                        key={plan.tier}
                        data-testid={`billing-plan-card-${plan.tier}`}
                        className={`flex min-w-0 flex-col justify-between rounded-[18px] border bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] ${
                          isCurrent
                            ? "border-[var(--k-accent)] ring-1 ring-[var(--k-accent-border)]"
                            : "border-[var(--k-border)]"
                        }`}
                      >
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[15px] font-semibold text-[var(--k-text)]">
                              {plan.name}
                            </span>
                            {isCurrent && <Badge tone="accent">{copy.currentPlan}</Badge>}
                          </div>
                          <div className="mt-3 font-mono text-[24px] font-bold tracking-tight text-[var(--k-text)]">
                            {formatUsd(unitUsd)}
                            {plan.tier !== "free" && (
                              <span className="text-[13px] font-normal text-[var(--k-text-muted)]">
                                {plan.seatBased ? copy.perSeatSuffix : ""}/{periodShort}
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-[12px] text-[var(--k-text-muted)]">
                            {plan.tier === "free"
                              ? copy.alwaysFree
                              : summary.trial_eligible && !hasPaidSub && plan.trialDays > 0
                                ? copy.trialGuarantee(plan.trialDays)
                                : copy.refundGuarantee(plan.refundDays)}
                          </p>

                          <ul className="mt-4 space-y-1.5 text-[12.5px] text-[var(--k-text-secondary)]">
                            <li>
                              {plan.maxActiveRooms.toLocaleString("en-US")}
                              {plan.perSeat.maxActiveRooms ? copy.perSeatSuffix : ""}{" "}
                              {copy.meterRooms.toLowerCase()}
                            </li>
                            <li>
                              {plan.maxActiveAgents.toLocaleString("en-US")}
                              {plan.perSeat.maxActiveAgents ? copy.perSeatSuffix : ""}{" "}
                              {copy.meterAgents.toLowerCase()}
                            </li>
                            <li>
                              {plan.maxToolCallsPerMonth.toLocaleString("en-US")}
                              {plan.perSeat.maxToolCallsPerMonth ? copy.perSeatSuffix : ""}{" "}
                              {copy.meterToolCalls.toLowerCase()}
                            </li>
                            <li>
                              {formatStorageBytes(plan.maxStorageBytes)}
                              {plan.perSeat.maxStorageBytes ? copy.perSeatSuffix : ""}{" "}
                              {copy.meterStorage.toLowerCase()}
                            </li>
                          </ul>

                          {showTeamSeatPicker && (
                            <div className="mt-4 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3">
                              <label
                                htmlFor="billing-target-team-seats"
                                className="block text-[11.5px] font-medium text-[var(--k-text-secondary)]"
                              >
                                {copy.seatsLabel} ({plan.minSeats}–{plan.maxSeats})
                              </label>
                              <div className="mt-1.5 flex items-center justify-between gap-2">
                                <input
                                  id="billing-target-team-seats"
                                  type="number"
                                  min={plan.minSeats}
                                  max={plan.maxSeats}
                                  value={targetTeamSeats}
                                  onChange={(e) => {
                                    const parsed = Number.parseInt(e.target.value, 10);
                                    setTargetTeamSeats(
                                      Number.isFinite(parsed)
                                        ? clampSeats("team", parsed)
                                        : plan.minSeats,
                                    );
                                  }}
                                  className="min-h-[44px] w-24 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 font-mono text-[13.5px] text-[var(--k-text)]"
                                />
                                <span className="font-mono text-[12px] font-semibold text-[var(--k-text)]">
                                  {formatUsd(
                                    computePlanTotalCents("team", interval, targetTeamSeats) / 100,
                                  )}
                                  /{periodShort}
                                </span>
                              </div>
                            </div>
                          )}
                        </div>

                        <button
                          type="button"
                          data-testid={`billing-select-plan-${plan.tier}`}
                          disabled={buttonDisabled}
                          onClick={() => requestPlanSelect(plan.tier)}
                          className={`mt-5 inline-flex min-h-[44px] w-full items-center justify-center rounded-xl px-4 py-2 text-[12.5px] font-semibold transition-colors ${
                            buttonDisabled
                              ? "cursor-not-allowed border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)] opacity-70"
                              : plan.tier === "free"
                                ? "border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] text-[var(--k-warning)] hover:opacity-90"
                                : "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)]"
                          }`}
                        >
                          {buttonLabel}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Lifecycle Actions: Cancel / Reactivate / Refund */}
              {(hasPaidSub ||
                summary.cancel_at_period_end ||
                summary.refund_eligible ||
                summary.subscription) && (
                <section
                  aria-labelledby="billing-lifecycle-heading"
                  data-testid="billing-lifecycle-section"
                  className="min-w-0 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5"
                >
                  <div className="flex items-start gap-3">
                    <div
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] text-[var(--k-warning)]"
                      aria-hidden="true"
                    >
                      <ShieldAlert className="h-4 w-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <h2
                        id="billing-lifecycle-heading"
                        className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                      >
                        {copy.lifecycleHeading}
                      </h2>
                      <p className="mt-0.5 text-[12.5px] text-[var(--k-text-muted)]">
                        {copy.lifecycleSubtitle}
                      </p>

                      <div className="mt-4 flex flex-wrap items-center gap-3">
                        {hasPaidSub && !summary.cancel_at_period_end && (
                          <button
                            type="button"
                            data-testid="billing-cancel-btn"
                            disabled={busy || !canManage || billingDisabled}
                            onClick={requestCancel}
                            className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] px-4 py-2 text-[13px] font-semibold text-[var(--k-warning)] transition-opacity hover:opacity-90 disabled:opacity-50"
                          >
                            {copy.cancelSub}
                          </button>
                        )}

                        {summary.cancel_at_period_end && (
                          <button
                            type="button"
                            data-testid="billing-reactivate-btn"
                            disabled={busy || !canManage || billingDisabled}
                            onClick={requestReactivate}
                            className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent)] transition-opacity hover:opacity-90 disabled:opacity-50"
                          >
                            {copy.reactivateSub}
                          </button>
                        )}

                        <button
                          type="button"
                          data-testid="billing-refund-btn"
                          disabled={
                            busy || !summary.refund_eligible || !summary.is_owner || billingDisabled
                          }
                          onClick={requestRefund}
                          className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-2 text-[13px] font-semibold text-[var(--k-danger)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {copy.requestRefund}
                        </button>
                      </div>

                      <p className="mt-2.5 text-[12px] text-[var(--k-text-muted)]">
                        {summary.refund_eligible ? copy.refundHint : copy.refundIneligibleHint}
                      </p>
                    </div>
                  </div>
                </section>
              )}

              {/* Invoices */}
              <InvoicesTable invoices={invoices} locale={locale} />
            </>
          )}
        </div>
      )}

      <ConfirmDialog
        open={pendingConfirm !== null}
        tone={pendingConfirm?.tone ?? "default"}
        title={pendingConfirm?.title ?? ""}
        description={pendingConfirm?.description ?? ""}
        confirmLabel={pendingConfirm?.confirmLabel ?? "Confirm"}
        requireText={pendingConfirm?.requireText}
        busy={busy}
        onCancel={() => setPendingConfirm(null)}
        onConfirm={async () => {
          const action = pendingConfirm;
          if (!action) return;
          try {
            await action.run();
          } finally {
            setPendingConfirm((curr) => (curr === action ? null : curr));
          }
        }}
      />
    </div>
  );
}
