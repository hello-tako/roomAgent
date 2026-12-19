import { ArrowDown, Eye, MessageSquare, Search, SlidersHorizontal, SmilePlus } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RoomEvent } from "../../api/kumiro";
import type { RoomMessageSearchHit, RoomReactionGroup, RoomReadReceipt } from "../../api/room-chat";
import { Badge } from "../../shared/ui";
import { RoomEventCard, type ElicitationAnswerState } from "../RoomEventCard";
import { PendingApprovalCard } from "./PendingApprovalCard";
import { RoomSearchBar } from "./RoomSearchBar";
import { useRoomCopy } from "./room-i18n";
import {
  QUICK_REACTION_EMOJIS,
  isApprovalEvent,
  isPendingApprovalEvent,
  registerOutsideDismiss,
  type PendingApprovalItem,
  type TimelineFilter,
  type TypingActor,
} from "./room-utils";

export interface RoomMessageListProps {
  orgId: string;
  roomId: string;
  events: RoomEvent[];
  liveActivities: RoomEvent[];
  pendingApprovals: PendingApprovalItem[];
  canModerate: boolean;
  currentUserId: string;
  memberNames: Map<string, string>;
  operatorMode: boolean;
  onToggleRoomMode: () => void;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => Promise<void>;
  reactionsBySeq: Map<number, RoomReactionGroup[]>;
  onToggleReaction: (seq: number, emoji: string) => void;
  threadCountBySeq: Map<number, number>;
  onOpenThread: (event: RoomEvent) => void;
  readReceipts: RoomReadReceipt[];
  onReadToBottom: (seq: number) => void;
  typingActors: TypingActor[];
  elicitationAnswers: Record<string, ElicitationAnswerState>;
  onRespondElicitation: (input: {
    elicitationId: string;
    selectedOptionId?: string;
    responseText?: string;
  }) => Promise<void>;
  onDecidePending: (
    id: string,
    action: "approve" | "reject",
    editedBody?: string,
  ) => Promise<boolean | void>;
  onInspectTasks: () => void;
  onInspectCode: () => void;
  onClearActivities: () => void;
  searchOpen: boolean;
  onSearchOpenChange: (open: boolean) => void;
  searchFocusNonce: number;
}

export function RoomMessageList({
  orgId,
  roomId,
  events,
  liveActivities,
  pendingApprovals,
  canModerate,
  currentUserId,
  memberNames,
  operatorMode,
  onToggleRoomMode,
  hasMore,
  loadingMore,
  onLoadMore,
  reactionsBySeq,
  onToggleReaction,
  threadCountBySeq,
  onOpenThread,
  readReceipts,
  onReadToBottom,
  typingActors,
  elicitationAnswers,
  onRespondElicitation,
  onDecidePending,
  onInspectTasks,
  onInspectCode,
  onClearActivities,
  searchOpen,
  onSearchOpenChange,
  searchFocusNonce,
}: RoomMessageListProps) {
  const { t } = useRoomCopy();
  const [filter, setFilter] = useState<TimelineFilter>("all");
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const [outsideHit, setOutsideHit] = useState<RoomMessageSearchHit | null>(null);
  const [openPickerSeq, setOpenPickerSeq] = useState<number | null>(null);
  const [unseenCount, setUnseenCount] = useState(0);
  const [activityExpanded, setActivityExpanded] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const pickerWrapRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const didInitialScrollRef = useRef(false);
  const prevTailSeqRef = useRef(0);
  const prevHeadSeqRef = useRef<number | null>(null);
  const prevScrollHeightRef = useRef<number | null>(null);
  const loadMorePendingRef = useRef(false);

  useEffect(() => {
    if (openPickerSeq === null) return;
    return registerOutsideDismiss(pickerWrapRef, () => setOpenPickerSeq(null));
  }, [openPickerSeq]);

  const approvalEventCount = useMemo(
    () => events.filter((ev) => isApprovalEvent(ev) && !isPendingApprovalEvent(ev)).length,
    [events],
  );
  const totalApprovalsCount = (canModerate ? pendingApprovals.length : 0) + approvalEventCount;

  const filteredEvents = useMemo(() => {
    const visible = events.filter((ev) => !isPendingApprovalEvent(ev));
    if (filter === "messages") {
      return visible.filter(
        (ev) =>
          ev.type === "message.created" ||
          ev.type === "room.message" ||
          ev.type === "message.delta",
      );
    }
    if (filter === "approvals") return visible.filter(isApprovalEvent);
    return visible;
  }, [events, filter]);

  const { oldestSeq, latestSeq } = useMemo(() => {
    let min = Number.POSITIVE_INFINITY;
    let max = 0;
    for (const ev of events) {
      if (ev.seq > 0 && ev.seq < min) min = ev.seq;
      if (ev.seq > max) max = ev.seq;
    }
    return { oldestSeq: Number.isFinite(min) ? min : null, latestSeq: max };
  }, [events]);

  useLayoutEffect(() => {
    const prevHeight = prevScrollHeightRef.current;
    const prevHead = prevHeadSeqRef.current;
    prevHeadSeqRef.current = oldestSeq;
    if (prevHeight === null) return;
    const el = scrollRef.current;
    const prepended = prevHead !== null && oldestSeq !== null && oldestSeq < prevHead;
    if (prepended && el && typeof el.scrollHeight === "number") {
      const delta = el.scrollHeight - prevHeight;
      if (delta > 0 && typeof el.scrollTop === "number") el.scrollTop += delta;
      prevScrollHeightRef.current = null;
    } else if (!loadMorePendingRef.current && !loadingMore) {
      prevScrollHeightRef.current = null;
    } else if (el && typeof el.scrollHeight === "number") {
      prevScrollHeightRef.current = el.scrollHeight;
    }
  }, [events, loadingMore, oldestSeq]);

  useEffect(() => {
    if (latestSeq <= 0) return;
    if (!didInitialScrollRef.current) {
      didInitialScrollRef.current = true;
      prevTailSeqRef.current = latestSeq;
      endRef.current?.scrollIntoView?.({ behavior: "auto" });
      onReadToBottom(latestSeq);
      return;
    }
    if (latestSeq > prevTailSeqRef.current) {
      const added = events.filter((ev) => ev.seq > prevTailSeqRef.current).length;
      prevTailSeqRef.current = latestSeq;
      if (isNearBottomRef.current) {
        endRef.current?.scrollIntoView?.({ behavior: "smooth" });
        onReadToBottom(latestSeq);
      } else {
        setUnseenCount((n) => n + Math.max(1, added));
      }
    }
  }, [events, latestSeq, onReadToBottom]);

  const triggerLoadMore = () => {
    if (!hasMore || loadingMore) return;
    const el = scrollRef.current;
    if (el && typeof el.scrollHeight === "number") {
      prevScrollHeightRef.current = el.scrollHeight;
      loadMorePendingRef.current = true;
    }
    void onLoadMore().finally(() => {
      loadMorePendingRef.current = false;
    });
  };

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el || typeof el.scrollHeight !== "number") return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    isNearBottomRef.current = near;
    if (near && unseenCount > 0) {
      setUnseenCount(0);
      if (latestSeq > 0) onReadToBottom(latestSeq);
    }
    if (didInitialScrollRef.current && hasMore && !loadingMore && el.scrollTop < 80) {
      triggerLoadMore();
    }
  };

  const jumpToBottom = () => {
    setUnseenCount(0);
    isNearBottomRef.current = true;
    endRef.current?.scrollIntoView?.({ behavior: "smooth" });
    if (latestSeq > 0) onReadToBottom(latestSeq);
  };

  const jumpToHit = useCallback(
    (hit: RoomMessageSearchHit) => {
      setHighlightedSeq(hit.seq);
      if (!events.some((ev) => ev.seq === hit.seq)) {
        setOutsideHit(hit);
        return;
      }
      setOutsideHit(null);
      const node = scrollRef.current?.querySelector?.(`[data-event-seq="${hit.seq}"]`) as
        HTMLElement | null | undefined;
      node?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    },
    [events],
  );

  const clearOutsideHit = useCallback(() => setOutsideHit(null), []);

  const latestReadMarker = useMemo(() => {
    const others = readReceipts.filter((r) => r.user_id !== currentUserId && r.last_read_seq > 0);
    if (others.length === 0 || events.length === 0) return null;
    const maxRead = Math.max(...others.map((r) => r.last_read_seq));
    let targetSeq: number | null = null;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev && ev.seq > 0 && ev.seq <= maxRead) {
        targetSeq = ev.seq;
        break;
      }
    }
    if (targetSeq === null) return null;
    const readers = others.filter((r) => r.last_read_seq >= targetSeq);
    if (readers.length === 0) return null;
    return {
      seq: targetSeq,
      count: readers.length,
      names: readers.map((r) => r.display_name || memberNames.get(r.user_id) || r.user_id),
    };
  }, [currentUserId, events, memberNames, readReceipts]);

  const typingLabel = useMemo(() => {
    if (typingActors.length === 0) return "";
    const names = typingActors.map((a) => memberNames.get(a.actor_id) || a.actor_id);
    return names.length === 1
      ? `${names[0]} ${t("typingSingle")}`
      : `${names.slice(0, 3).join(", ")} ${t("typingPlural")}`;
  }, [memberNames, t, typingActors]);

  const showPending = canModerate && pendingApprovals.length > 0 && filter !== "messages";

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--k-border)] bg-[var(--k-surface)]/80 px-3 py-1.5 sm:px-4">
        <div className="flex items-center gap-1 overflow-x-auto whitespace-nowrap">
          {(
            [
              { id: "all", label: t("filterAll"), testId: "filter-all" },
              { id: "messages", label: t("filterMessages"), testId: "filter-messages" },
              {
                id: "approvals",
                label:
                  totalApprovalsCount > 0
                    ? `${t("filterApprovals")} (${totalApprovalsCount})`
                    : t("filterApprovals"),
                testId: "filter-approvals",
              },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              data-testid={tab.testId}
              aria-pressed={filter === tab.id}
              onClick={() => setFilter(tab.id)}
              className={`shrink-0 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                filter === tab.id
                  ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                  : "text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            data-testid="room-mode-toggle"
            data-room-mode={operatorMode ? "operator" : "focus"}
            aria-pressed={operatorMode}
            title={t("toggleModeHint")}
            onClick={onToggleRoomMode}
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors ${
              operatorMode
                ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
            }`}
          >
            {operatorMode ? <SlidersHorizontal className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
            <span className="hidden sm:inline">
              {operatorMode ? t("operatorMode").toUpperCase() : t("focusMode")}
            </span>
          </button>
          <button
            type="button"
            data-testid="room-search-toggle"
            aria-label={t("searchMessages")}
            aria-expanded={searchOpen}
            onClick={() => onSearchOpenChange(!searchOpen)}
            className={`inline-flex h-7 w-7 items-center justify-center rounded-lg border transition-colors ${
              searchOpen
                ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
            }`}
          >
            <Search className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <RoomSearchBar
        orgId={orgId}
        roomId={roomId}
        open={searchOpen}
        focusNonce={searchFocusNonce}
        operatorMode={operatorMode}
        outsideHit={outsideHit}
        onClearOutsideHit={clearOutsideHit}
        onSelectHit={jumpToHit}
        onClose={() => onSearchOpenChange(false)}
      />

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="room-message-scroll"
        className="flex-1 overflow-y-auto px-3 py-4 sm:px-5"
      >
        <div className={`mx-auto space-y-2.5 ${operatorMode ? "max-w-5xl" : "max-w-3xl"}`}>
          {hasMore && (
            <div className="flex justify-center pb-1">
              <button
                type="button"
                data-testid="load-earlier-btn"
                disabled={loadingMore}
                onClick={triggerLoadMore}
                className="rounded-full border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-1 text-[12px] font-medium text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)] disabled:opacity-50"
              >
                {loadingMore ? t("loadingEarlier") : t("loadEarlier")}
              </button>
            </div>
          )}

          {showPending && (
            <div
              className="space-y-2"
              data-testid="pending-approvals-queue"
              role="region"
              aria-live="polite"
              aria-label={t("filterApprovals")}
            >
              {pendingApprovals.map((item) => (
                <PendingApprovalCard
                  key={item.id}
                  item={item}
                  canModerate={canModerate}
                  onDecide={onDecidePending}
                />
              ))}
            </div>
          )}

          {filteredEvents.length === 0 && !showPending ? (
            <div className="rounded-2xl border border-dashed border-[var(--k-border)] bg-[var(--k-surface)] p-8 text-center text-[13px] text-[var(--k-text-muted)]">
              {filter === "approvals" ? t("emptyApprovals") : t("emptyTimeline")}
            </div>
          ) : (
            filteredEvents.map((ev) => {
              const reactions = ev.seq > 0 ? (reactionsBySeq.get(ev.seq) ?? []) : [];
              const replyCount = ev.seq > 0 ? (threadCountBySeq.get(ev.seq) ?? 0) : 0;
              const readHere = latestReadMarker?.seq === ev.seq ? latestReadMarker : null;
              const elicId =
                ev.type === "agent.elicitation.requested" &&
                typeof ev.payload?.elicitation_id === "string"
                  ? ev.payload.elicitation_id
                  : null;
              const pickerOpen = openPickerSeq === ev.seq;

              const actions =
                ev.seq > 0 ? (
                  <div
                    ref={pickerOpen ? pickerWrapRef : undefined}
                    className="relative flex items-center gap-0.5 opacity-90 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
                  >
                    <button
                      type="button"
                      data-testid={`emoji-picker-trigger-${ev.seq}`}
                      aria-label={t("addReaction")}
                      aria-expanded={pickerOpen}
                      onClick={() => setOpenPickerSeq(pickerOpen ? null : ev.seq)}
                      className="rounded-lg p-1 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                    >
                      <SmilePlus className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      data-testid={`reply-btn-${ev.seq}`}
                      aria-label={t("reply")}
                      onClick={() => onOpenThread(ev)}
                      className="rounded-lg p-1 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                    >
                      <MessageSquare className="h-3.5 w-3.5" />
                    </button>
                    {pickerOpen && (
                      <div
                        data-testid={`emoji-picker-${ev.seq}`}
                        className="absolute right-0 bottom-full z-20 mb-1 flex items-center gap-0.5 rounded-full border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-1.5 py-1 shadow-[var(--k-shadow-float)]"
                      >
                        {QUICK_REACTION_EMOJIS.map((emoji) => (
                          <button
                            key={emoji}
                            type="button"
                            data-testid={`react-option-${ev.seq}-${emoji}`}
                            aria-label={`${t("addReaction")} ${emoji}`}
                            onClick={() => {
                              setOpenPickerSeq(null);
                              onToggleReaction(ev.seq, emoji);
                            }}
                            className="rounded-full px-1 py-0.5 text-[14px] hover:bg-[var(--k-hover)]"
                          >
                            {emoji}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : undefined;

              const footer =
                reactions.length > 0 || replyCount > 0 || readHere ? (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {reactions.map((group) => (
                        <button
                          key={group.emoji}
                          type="button"
                          data-testid={`reaction-pill-${ev.seq}-${group.emoji}`}
                          aria-pressed={group.reacted}
                          onClick={() => onToggleReaction(ev.seq, group.emoji)}
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11.5px] font-medium transition-colors ${
                            group.reacted
                              ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                              : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)]"
                          }`}
                        >
                          <span>{group.emoji}</span>
                          <span className="font-mono text-[10.5px]">{group.count}</span>
                        </button>
                      ))}
                      {replyCount > 0 && (
                        <button
                          type="button"
                          data-testid={`thread-count-${ev.seq}`}
                          onClick={() => onOpenThread(ev)}
                          className="inline-flex items-center gap-1 rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--k-accent)] hover:border-[var(--k-accent-border)]"
                        >
                          <MessageSquare className="h-3 w-3" />
                          {replyCount === 1
                            ? t("replyCountOne")
                            : `${replyCount} ${t("replyCountSuffix")}`}
                        </button>
                      )}
                    </div>
                    {readHere && (
                      <span
                        data-testid={`read-receipt-${ev.seq}`}
                        title={readHere.names.join(", ")}
                        className="text-[10.5px] text-[var(--k-text-muted)]"
                      >
                        {t("seenBy")} {readHere.count}
                      </span>
                    )}
                  </div>
                ) : undefined;

              return (
                <div
                  key={ev.id}
                  data-event-seq={ev.seq}
                  className={
                    highlightedSeq !== null && ev.seq === highlightedSeq
                      ? "rounded-2xl ring-2 ring-[var(--k-accent)]"
                      : undefined
                  }
                >
                  <RoomEventCard
                    event={ev}
                    orgId={orgId}
                    operatorMode={operatorMode}
                    elicitationAnswer={elicId ? elicitationAnswers[elicId] : undefined}
                    onRespondElicitation={onRespondElicitation}
                    onInspectTasks={onInspectTasks}
                    onInspectLeases={onInspectCode}
                    actions={actions}
                    footer={footer}
                  />
                </div>
              );
            })
          )}

          {liveActivities.length > 0 && (
            <div className="rounded-2xl border border-[var(--k-cyan-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-xs)]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-[12px] font-semibold text-[var(--k-text)]">
                    {t("liveActivity")}
                  </span>
                  <Badge tone="cyan">{liveActivities.length}</Badge>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setActivityExpanded((v) => !v)}
                    className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--k-text-secondary)]"
                  >
                    {activityExpanded ? t("compact") : t("inspect")}
                  </button>
                  <button
                    type="button"
                    onClick={onClearActivities}
                    className="rounded-lg px-2 py-0.5 text-[11px] text-[var(--k-text-muted)] hover:bg-[var(--k-hover)]"
                  >
                    {t("clear")}
                  </button>
                </div>
              </div>
              {activityExpanded && (
                <div className="mt-2 space-y-2">
                  {liveActivities.map((act) => (
                    <RoomEventCard
                      key={act.id}
                      event={act}
                      orgId={orgId}
                      operatorMode={operatorMode}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
          <div ref={endRef} />
        </div>
      </div>

      {unseenCount > 0 && (
        <div className="pointer-events-none absolute right-0 bottom-8 left-0 z-10 flex justify-center">
          <button
            type="button"
            data-testid="new-messages-pill"
            onClick={jumpToBottom}
            className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full bg-[var(--k-accent)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-float)] hover:bg-[var(--k-accent-hover)]"
          >
            <span>
              {unseenCount === 1
                ? t("newMessagesSingle")
                : `${unseenCount} ${t("newMessagesSuffix")}`}
            </span>
            <ArrowDown className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {typingLabel && (
        <div
          data-testid="typing-indicator"
          aria-live="polite"
          className="px-4 pb-1 text-[11.5px] italic text-[var(--k-text-muted)]"
        >
          <div className={`mx-auto ${operatorMode ? "max-w-5xl" : "max-w-3xl"}`}>{typingLabel}</div>
        </div>
      )}
    </div>
  );
}
