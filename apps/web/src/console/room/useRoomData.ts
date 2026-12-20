import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  errorText,
  getRoom,
  listEmployees,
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
  fetchPendingMessages,
  pendingItems,
  fetchRoomBoardMeta,
  fetchRoomMemoryNotes,
  loadRoomSnapshot,
} from "./room-api";
import { useRoomCopy } from "./room-i18n";
import {
  applyReactionDelta,
  buildPresenceMap,
  buildSyntheticThread,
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
  const reqIdRef = useRef(0);
  const lastReadSentRef = useRef(0);
  const readTimerRef = useRef<number | null>(null);
  const tRef = useRef(t);
  tRef.current = t;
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
      const reqId = reqIdRef.current;
      try {
        const res = await listRoomReactions(orgId, roomId, { seqs: positive });
        if (reqIdRef.current !== reqId) return;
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
    const reqId = reqIdRef.current;
    try {
      const [roomRes, taskRes, boardMeta, leaseRes, memRes, empRes] = await Promise.all([
        getRoom(orgId, roomId),
        listTasks(orgId, { roomId }),
        fetchRoomBoardMeta(orgId, roomId),
        listLeases(orgId, roomId),
        fetchRoomMemoryNotes(orgId, roomId),
        listEmployees(orgId).catch(() => null),
      ]);
      if (reqIdRef.current !== reqId) return;
      setDetail(roomRes);
      setTasks(
        (taskRes.items ?? []).map((item) => ({ ...item, ...(boardMeta.get(item.id) ?? {}) })),
      );
      setLeases(leaseRes.leases ?? []);
      setMemoryNotes(memRes.notes);
      setMemoryDisabled(memRes.disabled);
      if (empRes) setOrgEmployees((empRes.items ?? []).filter((e) => e.status === "active"));
    } catch {
      // Non-fatal.
    }
  }, [orgId, roomId]);
  const pendingRevision = useRef(0);
  const refreshPendingApprovals = useCallback(async () => {
    if (!detail || detail.room.id !== roomId || detail.can_moderate === false) return;
    const reqId = reqIdRef.current;
    const revision = ++pendingRevision.current;
    try {
      const res = await fetchPendingMessages(orgId, roomId);
      if (reqId === reqIdRef.current && revision === pendingRevision.current) {
        setPendingApprovals(pendingItems(res, detail.members));
      }
    } catch {
      // Retain the queue on a transient refresh failure.
    }
  }, [detail, orgId, roomId]);
  const loadRoom = useCallback(async () => {
    const reqId = ++reqIdRef.current;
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
      if (reqIdRef.current !== reqId) return;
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
      setPendingApprovals(snap.pendingMessages);
      if (typeof document !== "undefined") document.title = `#${snap.detail.room.name} / Kumiro`;
      setLoadError(null);
      void loadReactionsForSeqs(snap.events.map((e) => e.seq));
    } catch (err: unknown) {
      if (reqIdRef.current !== reqId) return;
      setLoadError(errorText(err, tRef.current("roomLoadErrorTitle")));
    } finally {
      if (reqIdRef.current === reqId) setLoading(false);
    }
  }, [loadReactionsForSeqs, orgId, roomId]);
  useEffect(() => {
    if (readTimerRef.current !== null) {
      window.clearTimeout?.(readTimerRef.current);
      readTimerRef.current = null;
    }
    lastReadSentRef.current = 0;
    setDetail(null);
    setEvents([]);
    setHasMore(false);
    setLoadingMore(false);
    setLiveActivities([]);
    setTasks([]);
    setLeases([]);
    setMemoryNotes([]);
    setMemoryDisabled(false);
    setHasLinkedRepos(false);
    setRoomPackKind(null);
    setReactionsBySeq(new Map());
    setReadReceipts([]);
    setThreads([]);
    setTypingMap(new Map());
    setPendingApprovals([]);
    setElicitationAnswers({});
    setIncomingThreadReply(null);
    setIncomingTaskComment(null);
    setLoadError(null);
    void loadRoom();
    return () => {
      reqIdRef.current += 1;
      if (readTimerRef.current !== null) {
        window.clearTimeout?.(readTimerRef.current);
        readTimerRef.current = null;
      }
    };
  }, [loadRoom, orgId, roomId]);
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
    const reqId = reqIdRef.current;
    setLoadingMore(true);
    try {
      const page = await listRoomMessagesPage(orgId, roomId, {
        before: oldest,
        limit: INITIAL_PAGE_LIMIT,
      });
      if (reqIdRef.current !== reqId) return;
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
      if (reqIdRef.current === reqId) setLoadingMore(false);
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
        const next = [...prev];
        for (const item of pending) {
          const index = next.findIndex((existing) => existing.id === item.id);
          if (index < 0) next.push(item);
          else next[index] = { ...next[index], ...item };
        }
        return next;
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
  const removePendingApproval = useCallback((id: string) => {
    pendingRevision.current++;
    setPendingApprovals((prev) => prev.filter((item) => item.id !== id));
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
        const rootSeq = ev.root_event_seq ?? ev.parent_seq;
        setIncomingThreadReply({ threadId: ev.thread_id, rootSeq, message: ev.message });
        const ts =
          (typeof ev.message.created_at === "string" && ev.message.created_at) ||
          ev.ts ||
          new Date().toISOString();
        setThreads((prev) => {
          if (prev.some((tr) => tr.id === ev.thread_id)) {
            return prev.map((tr) =>
              tr.id === ev.thread_id
                ? {
                    ...tr,
                    message_count:
                      ev.message_count > 0
                        ? Math.max(tr.message_count, ev.message_count)
                        : tr.message_count + 1,
                    updated_at: ts,
                  }
                : tr,
            );
          }
          return [
            ...prev,
            buildSyntheticThread({
              id: ev.thread_id,
              orgId,
              roomId: ev.room_id || roomId,
              rootEventSeq: rootSeq,
              title: typeof ev.message.body === "string" ? ev.message.body : "",
              messageCount: ev.message_count > 0 ? ev.message_count : 1,
              authorType: ev.message.author_type,
              authorId: typeof ev.message.author_id === "string" ? ev.message.author_id : "",
              timestamp: ts,
            }),
          ];
        });
      } else if (ev.type === "message.pending_approval") {
        const d = ev.data;
        if (typeof d.body !== "string") return void refreshPendingApprovals();
        pendingRevision.current++;
        const id = String(d.id ?? d.draft_id ?? ev.event_id ?? `pend_${Date.now()}`);
        const metadata =
          d.metadata && typeof d.metadata === "object" && !Array.isArray(d.metadata)
            ? (d.metadata as Record<string, unknown>)
            : {};
        const threadTitle =
          typeof d.thread_title === "string"
            ? d.thread_title.trim()
            : typeof metadata.thread_title === "string"
              ? metadata.thread_title.trim()
              : "";
        const item: PendingApprovalItem = {
          id,
          seq: typeof d.seq === "number" ? d.seq : 0,
          actor_id: String(d.actor_id ?? d.employee_id ?? ""),
          actor_name: String(d.actor_name ?? d.display_name ?? d.employee_id ?? "Agent"),
          body: String(d.body ?? ""),
          created_at: String(d.created_at ?? ev.ts ?? new Date().toISOString()),
          ...(typeof d.thread_id === "string" ? { thread_id: d.thread_id } : {}),
          ...(threadTitle ? { thread_title: threadTitle } : {}),
          ...(d.title_only === true || metadata.title_only === true ? { title_only: true } : {}),
        };
        setPendingApprovals((prev) => {
          const index = prev.findIndex((existing) => existing.id === id);
          if (index < 0) return [...prev, item];
          const next = [...prev];
          next[index] = { ...next[index], ...item };
          return next;
        });
      } else if (ev.type === "message.pending_approval.resolved") {
        removePendingApproval(ev.id);
      }
    },
    [currentUserId, orgId, roomId, refreshPendingApprovals, removePendingApproval],
  );
  const lastSeq = useMemo(
    () =>
      detail?.room.id === roomId ? events.reduce((max, ev) => (ev.seq > max ? ev.seq : max), 0) : 0,
    [detail?.room.id, events, roomId],
  );
  const {
    status: wsStatus,
    reconnectNow,
    sendTyping,
  } = useRoomSocket({
    orgId,
    roomId,
    enabled: Boolean(orgId && roomId && !loading && detail?.room.id === roomId),
    lastSeq,
    onEvents: mergeIncomingEvents,
    onStateChangeHint: () => void refreshSidePanels(),
    onSyncPending: refreshPendingApprovals,
    onEphemeralEvent: handleEphemeralEvent,
  });
  const handleReadToBottom = useCallback(
    (seq: number) => {
      if (!orgId || !roomId || seq <= lastReadSentRef.current) return;
      if (readTimerRef.current !== null) window.clearTimeout?.(readTimerRef.current);
      const reqId = reqIdRef.current;
      readTimerRef.current = window.setTimeout(() => {
        readTimerRef.current = null;
        if (reqIdRef.current !== reqId || seq <= lastReadSentRef.current) return;
        lastReadSentRef.current = seq;
        void putRoomReadReceipt(orgId, roomId, seq).catch(() => undefined);
      }, 400);
    },
    [orgId, roomId],
  );
  const handleToggleReaction = useCallback(
    (seq: number, emoji: string) => {
      if (!orgId || !roomId) return;
      const reqId = reqIdRef.current;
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
        if (reqIdRef.current !== reqId) return;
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
    removePendingApproval,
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
