import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  errorText,
  getRoom,
  listLeases,
  listTasks,
  type EmployeeSummary,
  type LeaseItem,
  type RoomDetailResponse,
  type RoomEvent,
} from "../../api/kumiro";
import {
  addRoomReaction,
  listRoomMessagesPage,
  listRoomReactions,
  putRoomReadReceipt,
  removeRoomReaction,
  type RoomReactionGroup,
  type RoomReadReceipt,
  type TaskComment,
} from "../../api/room-chat";
import type { MessageThreadRecord } from "../../api/w3";
import { useToast } from "../../shared/ui";
import { deriveAgentRoleLabel, type RoomMentionCandidate } from "../RoomComposerMenus";
import type { ElicitationAnswerState } from "../RoomEventCard";
import { useRoomSocket, type RoomEphemeralEvent } from "../useRoomSocket";
import type { IncomingThreadReply } from "./RoomThreadPanel";
import {
  INITIAL_PAGE_LIMIT,
  fetchRoomBoardMeta,
  fetchRoomMemoryNotes,
  loadRoomSnapshot,
} from "./room-api";
import { useRoomCopy } from "./room-i18n";
import {
  applyReactionDelta,
  buildPresenceMap,
  groupReactionsBySeq,
  isPendingApprovalEvent,
  pendingFromEvent,
  resolveAvatarStatus,
  type NormalizedMemoryNote,
  type PendingApprovalItem,
  type RoomBoardTask,
  type TypingActor,
} from "./room-utils";

export function useRoomData(
  orgId: string,
  roomId: string,
  currentUserId: string,
  currentUserName: string,
) {
  const { pushToast } = useToast();
  const { t } = useRoomCopy();
  const [detail, setDetail] = useState<RoomDetailResponse | null>(null);
  const [events, setEvents] = useState<RoomEvent[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [liveActivities, setLiveActivities] = useState<RoomEvent[]>([]);
  const [tasks, setTasks] = useState<RoomBoardTask[]>([]);
  const [leases, setLeases] = useState<LeaseItem[]>([]);
  const [memoryNotes, setMemoryNotes] = useState<NormalizedMemoryNote[]>([]);
  const [memoryDisabled, setMemoryDisabled] = useState(false);
  const [orgEmployees, setOrgEmployees] = useState<EmployeeSummary[]>([]);
  const [hasLinkedRepos, setHasLinkedRepos] = useState(false);
  const [roomPackKind, setRoomPackKind] = useState<"dev" | "creator" | null>(null);
  const [reactionsBySeq, setReactionsBySeq] = useState<Map<number, RoomReactionGroup[]>>(
    () => new Map(),
  );
  const [readReceipts, setReadReceipts] = useState<RoomReadReceipt[]>([]);
  const [threads, setThreads] = useState<MessageThreadRecord[]>([]);
  const [typingMap, setTypingMap] = useState<Map<string, TypingActor>>(() => new Map());
  const [pendingApprovals, setPendingApprovals] = useState<PendingApprovalItem[]>([]);
  const [elicitationAnswers, setElicitationAnswers] = useState<
    Record<string, ElicitationAnswerState>
  >({});
  const [incomingThreadReply, setIncomingThreadReply] = useState<IncomingThreadReply | null>(null);
  const [incomingTaskComment, setIncomingTaskComment] = useState<TaskComment | null>(null);
  const [loading, setLoading] = useState(Boolean(roomId));
  const [loadError, setLoadError] = useState<string | null>(null);

  const lastReadSentRef = useRef(0);
  const readTimerRef = useRef<number | null>(null);
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    return () => {
      if (readTimerRef.current !== null) window.clearTimeout?.(readTimerRef.current);
    };
  }, []);

  // Single cleanup timer only while someone is actively typing.
  useEffect(() => {
    if (typingMap.size === 0) return;
    let soonest = Number.POSITIVE_INFINITY;
    for (const entry of typingMap.values()) {
      if (entry.expiresAt < soonest) soonest = entry.expiresAt;
    }
    const timer = window.setTimeout(
      () => {
        const now = Date.now();
        setTypingMap((prev) => {
          const next = new Map<string, TypingActor>();
          for (const [k, v] of prev.entries()) if (v.expiresAt > now) next.set(k, v);
          return next.size === prev.size ? prev : next;
        });
      },
      Math.max(50, soonest - Date.now()),
    );
    return () => window.clearTimeout?.(timer);
  }, [typingMap]);

  const loadReactionsForSeqs = useCallback(
    async (seqs: number[]) => {
      const positive = seqs.filter((s) => s > 0).slice(-200);
      if (!orgId || !roomId || positive.length === 0) return;
      try {
        const res = await listRoomReactions(orgId, roomId, { seqs: positive });
        if (Array.isArray(res.items) && res.items.length > 0) {
          setReactionsBySeq((prev) => groupReactionsBySeq(res.items, prev));
        }
      } catch {
        // Non-fatal.
      }
    },
    [orgId, roomId],
  );

  const refreshSidePanels = useCallback(async () => {
    if (!orgId || !roomId) return;
    try {
      const [roomRes, taskRes, boardMeta, leaseRes, memRes] = await Promise.all([
        getRoom(orgId, roomId),
        listTasks(orgId, { roomId }),
        fetchRoomBoardMeta(orgId, roomId),
        listLeases(orgId, roomId),
        fetchRoomMemoryNotes(orgId, roomId),
      ]);
      setDetail(roomRes);
      setTasks(
        (taskRes.items ?? []).map((item) => ({ ...item, ...(boardMeta.get(item.id) ?? {}) })),
      );
      setLeases(leaseRes.leases ?? []);
      setMemoryNotes(memRes.notes);
      setMemoryDisabled(memRes.disabled);
    } catch {
      // Non-fatal.
    }
  }, [orgId, roomId]);

  const loadRoom = useCallback(async () => {
    if (!orgId || !roomId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    lastReadSentRef.current = 0;
    setReactionsBySeq(new Map());
    setTypingMap(new Map());
    try {
      const snap = await loadRoomSnapshot(orgId, roomId);
      setDetail(snap.detail);
      setEvents(snap.events);
      setHasMore(snap.hasMore);
      setLiveActivities([]);
      setTasks(snap.tasks);
      setLeases(snap.leases);
      setMemoryNotes(snap.memoryNotes);
      setMemoryDisabled(snap.memoryDisabled);
      setOrgEmployees(snap.orgEmployees);
      setHasLinkedRepos(snap.hasLinkedRepos);
      setRoomPackKind(snap.roomPackKind);
      setReadReceipts(snap.readReceipts);
      setThreads(snap.threads);
      setElicitationAnswers(snap.elicitationAnswers);
      setPendingApprovals(snap.events.filter(isPendingApprovalEvent).map(pendingFromEvent));
      if (typeof document !== "undefined") document.title = `#${snap.detail.room.name} / Kumiro`;
      setLoadError(null);
      void loadReactionsForSeqs(snap.events.map((e) => e.seq));
    } catch (err: unknown) {
      setLoadError(errorText(err, tRef.current("roomLoadErrorTitle")));
    } finally {
      setLoading(false);
    }
  }, [loadReactionsForSeqs, orgId, roomId]);

  useEffect(() => {
    void loadRoom();
  }, [loadRoom]);

  const handleLoadMore = useCallback(async () => {
    if (!orgId || !roomId || loadingMore || !hasMore) return;
    const oldest = events.reduce(
      (min, ev) => (ev.seq > 0 && ev.seq < min ? ev.seq : min),
      Number.POSITIVE_INFINITY,
    );
    if (!Number.isFinite(oldest) || oldest <= 1) {
      setHasMore(false);
      return;
    }
    setLoadingMore(true);
    try {
      const page = await listRoomMessagesPage(orgId, roomId, {
        before: oldest,
        limit: INITIAL_PAGE_LIMIT,
      });
      setHasMore(page.has_more);
      if (page.events.length > 0) {
        setEvents((prev) => {
          const seen = new Set(prev.map((e) => e.id));
          const fresh = page.events.filter((e) => !seen.has(e.id));
          return [...fresh, ...prev].sort((a, b) => a.seq - b.seq);
        });
        void loadReactionsForSeqs(page.events.map((e) => e.seq));
      }
    } catch {
      // Allow retry.
    } finally {
      setLoadingMore(false);
    }
  }, [events, hasMore, loadReactionsForSeqs, loadingMore, orgId, roomId]);

  const mergeIncomingEvents = useCallback((incoming: RoomEvent[]) => {
    const acts = incoming.filter(
      (ev) => ev.type === "agent.activity.thought" || ev.type === "agent.activity.tool_call",
    );
    if (acts.length > 0) setLiveActivities((prev) => [...prev, ...acts].slice(-12));
    const pending = incoming.filter(isPendingApprovalEvent).map(pendingFromEvent);
    if (pending.length > 0) {
      setPendingApprovals((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        return [...prev, ...pending.filter((p) => !seen.has(p.id))];
      });
    }
    const timeline = incoming.filter(
      (ev) =>
        ev.type !== "delivery.updated" &&
        ev.type !== "agent.activity.thought" &&
        ev.type !== "agent.activity.tool_call",
    );
    if (timeline.length === 0) return;
    setEvents((prev) => {
      const seen = new Set(prev.map((e) => e.id));
      const fresh = timeline.filter((e) => !seen.has(e.id));
      return fresh.length === 0 ? prev : [...prev, ...fresh].sort((a, b) => a.seq - b.seq);
    });
  }, []);

  const handleEphemeralEvent = useCallback(
    (ev: RoomEphemeralEvent) => {
      if (ev.type === "typing") {
        if (ev.actor_id === currentUserId) return;
        setTypingMap((prev) => {
          const next = new Map(prev);
          if (!ev.is_typing) next.delete(ev.actor_id);
          else {
            const parsed = ev.expires_at ? Date.parse(ev.expires_at) : Number.NaN;
            next.set(ev.actor_id, {
              actor_id: ev.actor_id,
              actor_type: ev.actor_type,
              expiresAt: Number.isFinite(parsed) ? parsed : Date.now() + 5000,
            });
          }
          return next;
        });
      } else if (ev.type === "reaction.updated") {
        setReactionsBySeq((prev) =>
          applyReactionDelta(prev, ev.seq, ev.emoji, ev.actor_id, ev.action, currentUserId),
        );
      } else if (ev.type === "read_receipt.updated") {
        setReadReceipts((prev) => {
          const idx = prev.findIndex((r) => r.user_id === ev.user_id);
          const updated: RoomReadReceipt = {
            user_id: ev.user_id,
            display_name: idx >= 0 ? (prev[idx]?.display_name ?? null) : null,
            last_read_seq: ev.last_read_seq,
            updated_at: ev.updated_at ?? new Date().toISOString(),
          };
          if (idx < 0) return [...prev, updated];
          const next = [...prev];
          next[idx] = updated;
          return next;
        });
      } else if (ev.type === "task.comment.created") {
        setIncomingTaskComment(ev.comment);
      } else if (ev.type === "thread.reply.created") {
        setIncomingThreadReply({
          threadId: ev.thread_id,
          rootSeq: ev.root_event_seq ?? ev.parent_seq,
          message: ev.message,
        });
        setThreads((prev) =>
          prev.map((tr) =>
            tr.id === ev.thread_id
              ? { ...tr, message_count: Math.max(tr.message_count, ev.message_count) }
              : tr,
          ),
        );
      } else if (ev.type === "message.pending_approval") {
        const d = ev.data;
        const id = String(d.id ?? d.draft_id ?? ev.event_id ?? `pend_${Date.now()}`);
        const item: PendingApprovalItem = {
          id,
          seq: typeof d.seq === "number" ? d.seq : 0,
          actor_id: String(d.actor_id ?? d.employee_id ?? ""),
          actor_name: String(d.actor_name ?? d.display_name ?? d.employee_id ?? "Agent"),
          body: String(d.body ?? ""),
          created_at: String(d.created_at ?? ev.ts ?? new Date().toISOString()),
        };
        setPendingApprovals((prev) => (prev.some((p) => p.id === id) ? prev : [...prev, item]));
      }
    },
    [currentUserId],
  );

  const lastSeq = useMemo(
    () => events.reduce((max, ev) => (ev.seq > max ? ev.seq : max), 0),
    [events],
  );

  const {
    status: wsStatus,
    reconnectNow,
    sendTyping,
  } = useRoomSocket({
    orgId,
    roomId,
    enabled: Boolean(orgId && roomId && !loading),
    lastSeq,
    onEvents: mergeIncomingEvents,
    onStateChangeHint: () => void refreshSidePanels(),
    onEphemeralEvent: handleEphemeralEvent,
  });

  const handleReadToBottom = useCallback(
    (seq: number) => {
      if (!orgId || !roomId || seq <= lastReadSentRef.current) return;
      if (readTimerRef.current !== null) window.clearTimeout?.(readTimerRef.current);
      readTimerRef.current = window.setTimeout(() => {
        if (seq <= lastReadSentRef.current) return;
        lastReadSentRef.current = seq;
        void putRoomReadReceipt(orgId, roomId, seq).catch(() => undefined);
      }, 400);
    },
    [orgId, roomId],
  );

  const handleToggleReaction = useCallback(
    (seq: number, emoji: string) => {
      if (!orgId || !roomId) return;
      const existing = (reactionsBySeq.get(seq) ?? []).find((g) => g.emoji === emoji);
      const action: "add" | "remove" = existing?.reacted ? "remove" : "add";
      setReactionsBySeq((prev) =>
        applyReactionDelta(prev, seq, emoji, currentUserId, action, currentUserId),
      );
      const req =
        action === "add"
          ? addRoomReaction(orgId, roomId, seq, emoji)
          : removeRoomReaction(orgId, roomId, seq, emoji);
      void req.catch(() => {
        setReactionsBySeq((prev) =>
          applyReactionDelta(
            prev,
            seq,
            emoji,
            currentUserId,
            action === "add" ? "remove" : "add",
            currentUserId,
          ),
        );
        pushToast({ tone: "error", title: t("reactionFailed") });
      });
    },
    [currentUserId, orgId, pushToast, reactionsBySeq, roomId, t],
  );

  const presenceMap = useMemo(() => buildPresenceMap(detail), [detail]);
  const memberNames = useMemo(() => {
    const map = new Map<string, string>();
    if (currentUserId && currentUserName) map.set(currentUserId, currentUserName);
    for (const m of detail?.members ?? []) map.set(m.employee_id, m.display_name);
    for (const e of orgEmployees) if (!map.has(e.id)) map.set(e.id, e.display_name);
    return map;
  }, [currentUserId, currentUserName, detail?.members, orgEmployees]);

  const mentionRoster = useMemo<RoomMentionCandidate[]>(() => {
    const list: RoomMentionCandidate[] = [];
    const seen = new Set<string>();
    for (const m of detail?.members ?? []) {
      seen.add(m.employee_id);
      const info = presenceMap.get(m.employee_id);
      list.push({
        id: m.employee_id,
        displayName: m.display_name,
        role: deriveAgentRoleLabel(m.display_name),
        presence: info?.state ?? "offline",
        avatarStatus: resolveAvatarStatus(info),
        inRoom: true,
        kind: "agent",
      });
    }
    for (const e of orgEmployees) {
      if (seen.has(e.id)) continue;
      list.push({
        id: e.id,
        displayName: e.display_name,
        role: deriveAgentRoleLabel(e.display_name),
        presence: e.online ? "online" : "offline",
        avatarStatus: e.online ? "online" : "idle",
        inRoom: false,
        kind: "agent",
      });
    }
    if (currentUserId && currentUserName) {
      list.push({
        id: currentUserId,
        displayName: currentUserName,
        role: t("youLabel"),
        presence: t("presenceOnline"),
        avatarStatus: "online",
        inRoom: true,
        kind: "human",
      });
    }
    return list;
  }, [currentUserId, currentUserName, detail?.members, orgEmployees, presenceMap, t]);

  const threadCountBySeq = useMemo(() => {
    const map = new Map<number, number>();
    for (const tr of threads) {
      if (tr.root_event_seq !== null && tr.message_count > 0) {
        map.set(tr.root_event_seq, (map.get(tr.root_event_seq) ?? 0) + tr.message_count);
      }
    }
    return map;
  }, [threads]);

  const hasActiveLeases = leases.some((l) => l.status === "active" || l.status === "ACTIVE");
  const fourthTab: "code" | "media" | null =
    roomPackKind === "dev" || hasLinkedRepos || hasActiveLeases
      ? "code"
      : roomPackKind === "creator"
        ? "media"
        : null;

  const onlineAgentCount = (detail?.members ?? []).filter(
    (m) => presenceMap.get(m.employee_id)?.state === "online",
  ).length;

  return {
    detail,
    events,
    hasMore,
    loadingMore,
    liveActivities,
    clearLiveActivities: () => setLiveActivities([]),
    tasks,
    leases,
    memoryNotes,
    memoryDisabled,
    orgEmployees,
    reactionsBySeq,
    readReceipts,
    threads,
    setThreads,
    typingActors: [...typingMap.values()],
    pendingApprovals,
    setPendingApprovals,
    elicitationAnswers,
    incomingThreadReply,
    incomingTaskComment,
    loading,
    loadError,
    wsStatus,
    reconnectNow,
    sendTyping,
    presenceMap,
    memberNames,
    mentionRoster,
    threadCountBySeq,
    fourthTab,
    onlineAgentCount,
    loadRoom,
    refreshSidePanels,
    handleLoadMore,
    mergeIncomingEvents,
    handleReadToBottom,
    handleToggleReaction,
  };
}
