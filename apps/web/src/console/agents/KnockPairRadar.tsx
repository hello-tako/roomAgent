import { CheckCircle2, Loader2, Send, XCircle } from "lucide-react";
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

export interface ApprovedPairAgent {
  employee_id: string;
  display_name: string;
}

export interface KnockPairRadarProps {
  orgId: string;
  roomId: string;
  invite: RoomInviteRecord;
  approvedAgent?: ApprovedPairAgent | null;
  revoked?: boolean;
  onApproved?: (agent: ApprovedPairAgent) => void;
  onTestPing?: (agent: ApprovedPairAgent) => Promise<void> | void;
}

const POLL_INTERVAL_MS = 3000;

const COPY = {
  en: {
    waiting: "Waiting for agent to knock...",
    waitingHint: "Listening for live pairing requests on this room.",
    incoming: "Incoming pairing request",
    auto: "Approve: Auto",
    moderate: "Approve: Approve before post",
    readonly: "Approve: Read only",
    reject: "Reject",
    approved: "Approved — ready in room",
    ping: "Send test ping",
    pinging: "Sending...",
    failed: "Could not process pairing request.",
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

export function KnockPairRadar(props: KnockPairRadarProps) {
  const { orgId, roomId, invite, approvedAgent, revoked = false, onApproved, onTestPing } = props;
  const locale = useOptionalLocale();
  const copy = COPY[locale] ?? COPY.en;

  const [claims, setClaims] = useState<PairClaimRecord[]>([]);
  const [localApproved, setLocalApproved] = useState<ApprovedPairAgent | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pinging, setPinging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prevInviteId, setPrevInviteId] = useState(invite.invite_id);

  const onApprovedRef = useRef(onApproved);
  onApprovedRef.current = onApproved;
  const genRef = useRef(0);

  if (prevInviteId !== invite.invite_id) {
    setPrevInviteId(invite.invite_id);
    setClaims([]);
    setLocalApproved(null);
    setBusyId(null);
    setError(null);
  }

  const approved = approvedAgent ?? localApproved;
  const active = Boolean(!revoked && !approved && orgId && roomId);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const inviteId = invite.invite_id;

    const refresh = async () => {
      const gen = ++genRef.current;
      try {
        const res = await listPairClaims(orgId, roomId);
        if (cancelled || genRef.current !== gen) return;
        setClaims(
          (res.items ?? []).filter(
            (c) =>
              c.status === "pending" && (!inviteId || !c.invite_id || c.invite_id === inviteId),
          ),
        );
      } catch {
        // Ignore transient polling failures.
      }
    };

    const onKnock = (ev: Event) => {
      const detail = (ev as CustomEvent<{ roomId?: string }>).detail;
      if (detail?.roomId && detail.roomId !== roomId) return;
      void refresh();
    };

    void refresh();
    const timer = setInterval(() => void refresh(), POLL_INTERVAL_MS);
    const hasWin = typeof window !== "undefined" && typeof window.addEventListener === "function";
    if (hasWin) window.addEventListener("kumiro:pair-knock", onKnock);

    return () => {
      cancelled = true;
      clearInterval(timer);
      if (hasWin) window.removeEventListener("kumiro:pair-knock", onKnock);
    };
  }, [active, orgId, roomId, invite.invite_id]);

  const handleApprove = async (claim: PairClaimRecord, mode: ModerationMode) => {
    if (busyId) return;
    setBusyId(claim.id);
    setError(null);
    try {
      const res = await approvePairClaim(orgId, roomId, claim.id, { moderation_mode: mode });
      const next: ApprovedPairAgent = {
        employee_id: res.employee_id,
        display_name: claim.display_name || res.employee_id,
      };
      setClaims((prev) => prev.filter((c) => c.id !== claim.id));
      setLocalApproved(next);
      onApprovedRef.current?.(next);
    } catch (err) {
      setError(errorText(err, copy.failed));
    } finally {
      setBusyId(null);
    }
  };

  const handleReject = async (claim: PairClaimRecord) => {
    if (busyId) return;
    setBusyId(claim.id);
    setError(null);
    try {
      await rejectPairClaim(orgId, roomId, claim.id);
      setClaims((prev) => prev.filter((c) => c.id !== claim.id));
    } catch (err) {
      setError(errorText(err, copy.failed));
    } finally {
      setBusyId(null);
    }
  };

  const handlePing = async () => {
    if (!approved || !onTestPing || pinging) return;
    setPinging(true);
    try {
      await onTestPing(approved);
    } finally {
      setPinging(false);
    }
  };

  if (approved) {
    return (
      <div
        role="status"
        data-testid="knock-pair-radar"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-success)]"
      >
        <span className="inline-flex min-w-0 items-center gap-2 font-medium">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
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
            <Send className="h-3.5 w-3.5" />
            {pinging ? copy.pinging : copy.ping}
          </button>
        )}
      </div>
    );
  }

  if (revoked) return null;

  return (
    <div data-testid="knock-pair-radar" className="space-y-2.5">
      {claims.length === 0 ? (
        <div
          role="status"
          className="flex items-start gap-2.5 rounded-xl border border-[var(--k-info-border)] bg-[var(--k-info-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-info)]"
        >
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
          {claims.map((claim) => {
            const isBusy = busyId === claim.id;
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
                  <Badge tone="neutral">{claim.agent_kind}</Badge>
                  {claim.client_kind && <Badge tone="cyan">{claim.client_kind}</Badge>}
                  {isBusy && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--k-accent)]" />
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {APPROVE_MODES.map((opt) => (
                    <button
                      key={opt.mode}
                      type="button"
                      data-testid={opt.testId}
                      disabled={isBusy}
                      onClick={() => void handleApprove(claim, opt.mode)}
                      className={opt.cls}
                    >
                      {copy[opt.key]}
                    </button>
                  ))}
                  <button
                    type="button"
                    data-testid="pair-reject"
                    disabled={isBusy}
                    onClick={() => void handleReject(claim)}
                    className={BTN_REJ}
                  >
                    <XCircle className="h-3.5 w-3.5" />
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
