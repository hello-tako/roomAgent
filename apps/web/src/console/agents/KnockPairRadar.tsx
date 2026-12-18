import { CheckCircle2, Clock, Loader2, Send, XCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ModerationMode } from "../../api/agents";
import { errorText } from "../../api/kumiro";
import {
  approvePairClaim,
  listPairClaims,
  rejectPairClaim,
  type PairClaimRecord,
  type RoomInviteRecord,
} from "../../api/v11";
import { useOptionalLocale, type Locale } from "../../shared/i18n";
import { Badge } from "../../shared/ui";
import { AGENT_UI as C } from "./agent-catalog";
import { agentKindLabel } from "./drawer-copy";

export interface ApprovedPairAgent {
  employee_id: string;
  display_name: string;
}

export interface KnockPairRadarProps {
  orgId: string;
  roomId: string;
  invite: RoomInviteRecord & { max_uses?: number };
  approvedAgent?: ApprovedPairAgent | null;
  revoked?: boolean;
  suggestedDisplayName?: string | null;
  onApproved?: (agent: ApprovedPairAgent) => void;
  onTestPing?: (agent: ApprovedPairAgent) => Promise<void> | void;
}

const POLL_INTERVAL_MS = 3000;
const MAX_BACKOFF_MS = 30_000;

const COPY = {
  en: {
    waiting: "Waiting for agent to knock...",
    waitingHint: "Listening for live pairing requests on this room.",
    incoming: "Incoming pairing request",
    auto: "Approve: Auto",
    moderate: "Approve: Review before post",
    readonly: "Approve: Read only",
    reject: "Reject",
    approved: "Approved — ready in room",
    ping: "Test Ping",
    pinging: "Sending...",
    failed: "Could not process pairing request.",
    expired: "Invite code expired — issue a new invite code to pair an agent.",
    rejectedSingle: "Request rejected — issue a new invite code to pair another agent.",
  },
  vi: {
    waiting: "Đang chờ agent gõ cửa...",
    waitingHint: "Đang lắng nghe yêu cầu ghép nối trực tiếp cho phòng này.",
    incoming: "Yêu cầu ghép nối mới",
    auto: "Duyệt: Tự động",
    moderate: "Duyệt: Kiểm duyệt trước khi đăng",
    readonly: "Duyệt: Chỉ đọc",
    reject: "Từ chối",
    approved: "Đã duyệt — sẵn sàng trong phòng",
    ping: "Gửi tin kiểm tra",
    pinging: "Đang gửi...",
    failed: "Không thể xử lý yêu cầu ghép nối.",
    expired: "Mã mời đã hết hạn — hãy tạo mã mời mới để ghép nối agent.",
    rejectedSingle: "Đã từ chối yêu cầu — hãy tạo mã mời mới để ghép nối agent khác.",
  },
  ja: {
    waiting: "エージェントのノックを待機中...",
    waitingHint: "このルームへの参加リクエストをリアルタイムで確認しています。",
    incoming: "参加リクエスト",
    auto: "承認: 自動投稿",
    moderate: "承認: 投稿前に承認",
    readonly: "承認: 読み取り専用",
    reject: "拒否",
    approved: "承認済み — ルームに参加可能",
    ping: "テスト送信",
    pinging: "送信中...",
    failed: "連携リクエストを処理できませんでした。",
    expired: "招待コードの有効期限が切れました。新しい招待コードを発行してください。",
    rejectedSingle:
      "リクエストを拒否しました。別のエージェントを連携するには新しい招待コードを発行してください。",
  },
} as const satisfies Record<Locale, Record<string, string>>;

const BTN_PRI =
  "inline-flex min-h-[34px] items-center justify-center rounded-lg bg-[var(--k-accent)] px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:cursor-not-allowed disabled:opacity-50";
const BTN_SEC =
  "inline-flex min-h-[34px] items-center justify-center rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)] disabled:cursor-not-allowed disabled:opacity-50";
const BTN_REJ =
  "inline-flex min-h-[34px] items-center justify-center gap-1 rounded-lg border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--k-danger)] disabled:cursor-not-allowed disabled:opacity-50";

const APPROVE_MODES: ReadonlyArray<{
  mode: ModerationMode;
  testId: string;
  key: "auto" | "moderate" | "readonly";
  cls: string;
}> = [
  { mode: "auto", testId: "pair-approve-auto", key: "auto", cls: BTN_PRI },
  { mode: "approve_before_post", testId: "pair-approve-moderate", key: "moderate", cls: BTN_SEC },
  { mode: "read_only", testId: "pair-approve-readonly", key: "readonly", cls: BTN_SEC },
];

function isExpiredIso(iso: string | null | undefined, now = Date.now()): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms <= now;
}

function getErrorStatus(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}

function parseCapabilities(raw: string): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim())
      .slice(0, 12);
  } catch {
    return [];
  }
}

export function KnockPairRadar(props: KnockPairRadarProps) {
  const {
    orgId,
    roomId,
    invite,
    approvedAgent,
    revoked = false,
    suggestedDisplayName,
    onApproved,
    onTestPing,
  } = props;
  const locale = useOptionalLocale();
  const copy = COPY[locale] ?? COPY.en;
  const ctx = `${orgId}:${roomId}:${invite.invite_id}`;

  const [claims, setClaims] = useState<PairClaimRecord[]>([]);
  const [localApproved, setLocalApproved] = useState<ApprovedPairAgent | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pinging, setPinging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(() => isExpiredIso(invite.expires_at));
  const [rejectedSingle, setRejectedSingle] = useState(false);
  const [prevCtx, setPrevCtx] = useState(ctx);

  if (prevCtx !== ctx) {
    setPrevCtx(ctx);
    setClaims([]);
    setLocalApproved(null);
    setBusyId(null);
    setPinging(false);
    setError(null);
    setExpired(isExpiredIso(invite.expires_at));
    setRejectedSingle(false);
  }

  const mountedRef = useRef(true);
  const ctxRef = useRef(ctx);
  const onApprovedRef = useRef(onApproved);
  const failedCopyRef = useRef<string>(copy.failed);
  const genRef = useRef(0);
  const busyRef = useRef(false);
  const pingRef = useRef(false);
  const triggerRefreshRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    onApprovedRef.current = onApproved;
  }, [onApproved]);
  useEffect(() => {
    failedCopyRef.current = copy.failed;
  }, [copy.failed]);
  useEffect(() => {
    ctxRef.current = ctx;
    genRef.current += 1;
    busyRef.current = false;
    pingRef.current = false;
  }, [ctx]);

  const approved = approvedAgent ?? localApproved;
  const active = Boolean(!revoked && !approved && !expired && !rejectedSingle && orgId && roomId);

  useEffect(() => {
    if (!active) {
      triggerRefreshRef.current = null;
      return;
    }
    let cancelled = false;
    let inFlight = false;
    let pendingRefresh = false;
    let stopped = false;
    let errStreak = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const inviteId = invite.invite_id;
    const pollCtx = ctx;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const isHidden = () => typeof document !== "undefined" && Boolean(document.hidden);
    const scheduleNext = (delayMs: number) => {
      clearTimer();
      if (cancelled || stopped || isHidden()) return;
      timer = setTimeout(() => {
        timer = null;
        void runPoll();
      }, delayMs);
    };

    const runPoll = async () => {
      if (cancelled || stopped) return;
      if (isExpiredIso(invite.expires_at)) {
        stopped = true;
        clearTimer();
        setClaims([]);
        setExpired(true);
        return;
      }
      if (isHidden()) {
        clearTimer();
        return;
      }
      if (inFlight) {
        pendingRefresh = true;
        return;
      }
      inFlight = true;
      pendingRefresh = false;
      clearTimer();
      const gen = ++genRef.current;
      let shouldContinue = true;
      let nextDelay = POLL_INTERVAL_MS;
      try {
        const res = await listPairClaims(orgId, roomId);
        if (
          cancelled ||
          !mountedRef.current ||
          ctxRef.current !== pollCtx ||
          genRef.current !== gen
        ) {
          shouldContinue = false;
          return;
        }
        errStreak = 0;
        setError(null);
        const now = Date.now();
        if (isExpiredIso(invite.expires_at, now)) {
          stopped = true;
          shouldContinue = false;
          setClaims([]);
          setExpired(true);
          return;
        }
        const items = res.items ?? [];
        const resolved = inviteId
          ? items.find(
              (c) =>
                c.invite_id === inviteId &&
                (c.status === "approved" || c.status === "claimed") &&
                Boolean(c.approved_employee_id),
            )
          : undefined;
        if (resolved?.approved_employee_id) {
          stopped = true;
          shouldContinue = false;
          const next: ApprovedPairAgent = {
            employee_id: resolved.approved_employee_id,
            display_name: resolved.display_name || resolved.approved_employee_id,
          };
          setClaims([]);
          setLocalApproved(next);
          onApprovedRef.current?.(next);
          return;
        }
        setClaims(
          items.filter(
            (c) =>
              c.status === "pending" &&
              !isExpiredIso(c.expires_at, now) &&
              (!inviteId || !c.invite_id || c.invite_id === inviteId),
          ),
        );
      } catch (err) {
        if (
          cancelled ||
          !mountedRef.current ||
          ctxRef.current !== pollCtx ||
          genRef.current !== gen
        ) {
          shouldContinue = false;
          return;
        }
        setError(errorText(err, failedCopyRef.current));
        const status = getErrorStatus(err);
        if (status === 401 || status === 403 || status === 404) {
          stopped = true;
          shouldContinue = false;
          return;
        }
        errStreak += 1;
        nextDelay = Math.min(POLL_INTERVAL_MS * 2 ** errStreak, MAX_BACKOFF_MS);
      } finally {
        inFlight = false;
        if (!cancelled && !stopped && shouldContinue) {
          if (pendingRefresh) {
            pendingRefresh = false;
            void runPoll();
          } else {
            scheduleNext(nextDelay);
          }
        }
      }
    };

    const onKnock = (ev: Event) => {
      const detail = (ev as CustomEvent<{ roomId?: string }>).detail;
      if (!detail?.roomId || detail.roomId !== roomId) return;
      void runPoll();
    };
    const onVisibility = () => {
      if (cancelled || stopped) return;
      if (isHidden()) clearTimer();
      else void runPoll();
    };

    triggerRefreshRef.current = () => {
      if (!cancelled && !stopped) void runPoll();
    };
    void runPoll();

    const hasWin = typeof window !== "undefined" && typeof window.addEventListener === "function";
    const hasDoc =
      typeof document !== "undefined" && typeof document.addEventListener === "function";
    if (hasWin) window.addEventListener("kumiro:pair-knock", onKnock);
    if (hasDoc) document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      triggerRefreshRef.current = null;
      clearTimer();
      if (hasWin) window.removeEventListener("kumiro:pair-knock", onKnock);
      if (hasDoc) document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, ctx, orgId, roomId, invite.invite_id, invite.expires_at]);

  const handleApprove = async (claim: PairClaimRecord, mode: ModerationMode) => {
    if (busyRef.current || busyId !== null) return;
    const actionCtx = ctxRef.current;
    const overrideName = suggestedDisplayName?.trim() || undefined;
    busyRef.current = true;
    setBusyId(claim.id);
    setError(null);
    try {
      const res = await approvePairClaim(orgId, roomId, claim.id, {
        moderation_mode: mode,
        ...(overrideName ? { display_name: overrideName } : {}),
      });
      if (!mountedRef.current || ctxRef.current !== actionCtx) return;
      const next: ApprovedPairAgent = {
        employee_id: res.employee_id,
        display_name: overrideName || claim.display_name || res.employee_id,
      };
      setClaims((prev) => prev.filter((c) => c.id !== claim.id));
      setLocalApproved(next);
      onApprovedRef.current?.(next);
    } catch (err) {
      if (!mountedRef.current || ctxRef.current !== actionCtx) return;
      const status = getErrorStatus(err);
      if (status === 404 || status === 409 || status === 410) {
        setClaims((prev) => prev.filter((c) => c.id !== claim.id));
        triggerRefreshRef.current?.();
      }
      setError(errorText(err, copy.failed));
    } finally {
      if (mountedRef.current && ctxRef.current === actionCtx) {
        busyRef.current = false;
        setBusyId(null);
      }
    }
  };

  const handleReject = async (claim: PairClaimRecord) => {
    if (busyRef.current || busyId !== null) return;
    const actionCtx = ctxRef.current;
    busyRef.current = true;
    setBusyId(claim.id);
    setError(null);
    try {
      await rejectPairClaim(orgId, roomId, claim.id);
      if (!mountedRef.current || ctxRef.current !== actionCtx) return;
      setClaims((prev) => prev.filter((c) => c.id !== claim.id));
      if ((invite.max_uses ?? 1) <= 1) setRejectedSingle(true);
    } catch (err) {
      if (!mountedRef.current || ctxRef.current !== actionCtx) return;
      const status = getErrorStatus(err);
      if (status === 404 || status === 409 || status === 410) {
        setClaims((prev) => prev.filter((c) => c.id !== claim.id));
        triggerRefreshRef.current?.();
      }
      setError(errorText(err, copy.failed));
    } finally {
      if (mountedRef.current && ctxRef.current === actionCtx) {
        busyRef.current = false;
        setBusyId(null);
      }
    }
  };

  const handlePing = async () => {
    if (!approved || !onTestPing || pingRef.current || pinging) return;
    const actionCtx = ctxRef.current;
    pingRef.current = true;
    setPinging(true);
    setError(null);
    try {
      await onTestPing(approved);
    } catch (err) {
      if (mountedRef.current && ctxRef.current === actionCtx) {
        setError(errorText(err, copy.failed));
      }
    } finally {
      if (mountedRef.current && ctxRef.current === actionCtx) {
        pingRef.current = false;
        setPinging(false);
      }
    }
  };

  if (revoked && !approved) return null;

  const anyBusy = busyId !== null;

  return (
    <div data-testid="knock-pair-radar" aria-live="polite" className="space-y-2.5">
      {approved ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-success)]">
          <span className="inline-flex min-w-0 items-center gap-2 font-medium">
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {copy.approved}
              {approved.display_name ? ` (${approved.display_name})` : ""}
            </span>
          </span>
          {onTestPing && (
            <button
              type="button"
              data-testid="pair-test-ping"
              disabled={pinging}
              onClick={() => void handlePing()}
              className={C.pingBtn}
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              {pinging ? copy.pinging : copy.ping}
            </button>
          )}
        </div>
      ) : expired ? (
        <div
          data-testid="pair-invite-expired"
          className="flex items-start gap-2.5 rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-warning)]"
        >
          <Clock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="font-medium">{copy.expired}</span>
        </div>
      ) : rejectedSingle ? (
        <div
          data-testid="pair-invite-rejected"
          className="flex items-start gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-text-secondary)]"
        >
          <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-danger)]" aria-hidden="true" />
          <span className="font-medium">{copy.rejectedSingle}</span>
        </div>
      ) : claims.length === 0 ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-[var(--k-info-border)] bg-[var(--k-info-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-info)]">
          <span className="relative mt-1 inline-flex h-2.5 w-2.5 shrink-0" aria-hidden="true">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--k-info)] opacity-60" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[var(--k-info)]" />
          </span>
          <div className="min-w-0">
            <div className="font-medium">{copy.waiting}</div>
            <div className="text-[11.5px] opacity-85">{copy.waitingHint}</div>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
            {copy.incoming}
          </div>
          {claims.map((claim, idx) => {
            const isClaimBusy = busyId === claim.id;
            const caps = parseCapabilities(claim.capabilities_json);
            const claimLabel = claim.display_name || claim.id;
            return (
              <div
                key={claim.id}
                data-testid={`pair-claim-${claim.id}`}
                className="space-y-2.5 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-surface)] p-3.5 shadow-[var(--k-shadow-xs)]"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13.5px] font-semibold text-[var(--k-text)]">
                    {claim.display_name}
                  </span>
                  <Badge tone="neutral">{agentKindLabel(locale, claim.agent_kind)}</Badge>
                  {claim.client_kind && <Badge tone="cyan">{claim.client_kind}</Badge>}
                  {isClaimBusy && (
                    <Loader2
                      className="h-3.5 w-3.5 animate-spin text-[var(--k-accent)]"
                      aria-hidden="true"
                    />
                  )}
                </div>
                {caps.length > 0 && (
                  <div className="flex flex-wrap gap-1" data-testid={`pair-caps-${claim.id}`}>
                    {caps.map((cap) => (
                      <Badge key={cap} tone="neutral">
                        {cap}
                      </Badge>
                    ))}
                  </div>
                )}
                <div className="flex flex-wrap gap-1.5">
                  {APPROVE_MODES.map((opt) => (
                    <button
                      key={opt.mode}
                      type="button"
                      data-testid={idx === 0 ? opt.testId : `${opt.testId}-${idx}`}
                      aria-label={`${copy[opt.key]} — ${claimLabel}`}
                      disabled={anyBusy}
                      onClick={() => void handleApprove(claim, opt.mode)}
                      className={opt.cls}
                    >
                      {copy[opt.key]}
                    </button>
                  ))}
                  <button
                    type="button"
                    data-testid={idx === 0 ? "pair-reject" : `pair-reject-${idx}`}
                    aria-label={`${copy.reject} — ${claimLabel}`}
                    disabled={anyBusy}
                    onClick={() => void handleReject(claim)}
                    className={BTN_REJ}
                  >
                    <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    {copy.reject}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {error && (
        <p
          role="alert"
          className="m-0 rounded-lg border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-2 text-[12px] text-[var(--k-danger)]"
        >
          {error}
        </p>
      )}
    </div>
  );
}
