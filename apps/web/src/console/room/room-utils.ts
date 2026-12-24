import type { RoomDetailResponse, RoomEvent, TaskListItem } from "../../api/kumiro";
import type { RoomReactionGroup } from "../../api/room-chat";
import type { MessageThreadRecord, ThreadMessageRecord } from "../../api/w3";

export function escapeTomlString(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
}

export const QUICK_REACTION_EMOJIS = ["👍", "❤️", "🎉", "👀", "🚀", "✅"] as const;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const ALLOWED_ATTACHMENT_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "text/plain",
  "text/markdown",
  "application/pdf",
  "application/json",
  "text/csv",
]);
export const ATTACHMENT_ACCEPT_ATTR = [...ALLOWED_ATTACHMENT_MIMES, ".md", ".txt", ".csv"].join(
  ",",
);

export type StageTab = "tasks" | "docs" | "members" | "code" | "media" | "autonomy";
export type TimelineFilter = "all" | "messages" | "approvals";
export type ViewportTier = "wide" | "desktop" | "compact";

export const STAGE_OPEN_STORAGE_KEY = "kumiro:room-stage-open";
export const STAGE_WIDTH_STORAGE_KEY = "kumiro:room-stage-width";
export const STAGE_MIN_WIDTH = 360;
export const STAGE_MAX_WIDTH = 520;
export const STAGE_DEFAULT_WIDTH = 400;

export interface PendingAttachment {
  id: string;
  file: File;
  previewUrl: string | null;
  uploadedReference?: string;
  failed?: boolean;
}

export interface TypingActor {
  actor_id: string;
  actor_type: string;
  expiresAt: number;
}

export interface PendingApprovalItem {
  id: string;
  seq: number;
  actor_id: string;
  actor_name: string;
  body: string;
  created_at: string;
  thread_id?: string | null;
  thread_title?: string | null;
  title_only?: boolean;
}

export interface NormalizedMemoryNote {
  id: string;
  key: string;
  body: string;
  kind: string;
  tags: string[];
  updated_at: string;
}

export interface RoomBoardTask extends TaskListItem {
  rank?: number;
  due_at?: string | null;
  human_id?: string | null;
}

export interface PresenceInfo {
  state: string;
  activeWorkCount: number;
  deliveryMode?: string;
}

export function getViewportWidth(): number {
  if (typeof window === "undefined" || typeof window.innerWidth !== "number") return 1280;
  return window.innerWidth;
}

export function viewportTierFor(width: number): ViewportTier {
  if (width >= 1440) return "wide";
  if (width >= 1024) return "desktop";
  return "compact";
}

export function readInitialStageOpen(tier: ViewportTier): boolean {
  if (tier !== "wide") return false;
  try {
    const raw =
      typeof window !== "undefined" ? window.localStorage?.getItem(STAGE_OPEN_STORAGE_KEY) : null;
    if (raw === "false") return false;
    if (raw === "true") return true;
  } catch {
    // Ignore storage errors.
  }
  return true;
}

export function persistStageOpen(open: boolean): void {
  try {
    window.localStorage?.setItem(STAGE_OPEN_STORAGE_KEY, open ? "true" : "false");
  } catch {
    // Ignore storage errors.
  }
}

export function readPersistedStageWidth(): number {
  try {
    const raw =
      typeof window !== "undefined" ? window.localStorage?.getItem(STAGE_WIDTH_STORAGE_KEY) : null;
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
    if (Number.isFinite(parsed)) {
      return Math.max(STAGE_MIN_WIDTH, Math.min(STAGE_MAX_WIDTH, parsed));
    }
  } catch {
    // Ignore storage errors.
  }
  return STAGE_DEFAULT_WIDTH;
}

export function persistStageWidth(width: number): void {
  try {
    const clamped = Math.max(STAGE_MIN_WIDTH, Math.min(STAGE_MAX_WIDTH, Math.round(width)));
    window.localStorage?.setItem(STAGE_WIDTH_STORAGE_KEY, String(clamped));
  } catch {
    // Ignore storage errors.
  }
}

export function normalizeStageParam(raw: string | null): StageTab | null {
  if (!raw) return null;
  if (
    raw === "tasks" ||
    raw === "docs" ||
    raw === "members" ||
    raw === "code" ||
    raw === "media" ||
    raw === "autonomy"
  ) {
    return raw;
  }
  if (raw === "agents") return "members";
  if (raw === "memory" || raw === "kg") return "docs";
  if (raw === "leases" || raw === "swarm" || raw === "dag") return "code";
  if (raw === "live") return "media";
  return null;
}

export function resolveFileMime(file: File): string {
  const raw = (file.type || "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (raw) return raw;
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
  if (lower.endsWith(".txt")) return "text/plain";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".pdf")) return "application/pdf";
  return "";
}

export function validateAttachmentFile(
  file: File,
): "empty" | "too_large" | "unsupported_type" | null {
  if (file.size <= 0) return "empty";
  if (file.size > MAX_ATTACHMENT_BYTES) return "too_large";
  return ALLOWED_ATTACHMENT_MIMES.has(resolveFileMime(file)) ? null : "unsupported_type";
}

export function escapeMarkdownLabel(name: string): string {
  return name.replace(/[\\[\]()]/g, "\\$&");
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

export function buildSyntheticThread(input: {
  id: string;
  orgId: string;
  roomId: string;
  rootEventSeq: number | null;
  title: string;
  messageCount: number;
  authorType: unknown;
  authorId: string;
  timestamp: string;
  messages?: ThreadMessageRecord[];
}): MessageThreadRecord {
  return {
    id: input.id,
    org_id: input.orgId,
    room_id: input.roomId,
    root_event_seq: input.rootEventSeq,
    title: input.title.trim().slice(0, 120),
    linked_task_id: null,
    summary_text: null,
    summarized_at: null,
    message_count: Math.max(1, input.messageCount),
    created_by_type:
      input.authorType === "employee" || input.authorType === "agent" ? "employee" : "human",
    created_by_id: input.authorId,
    created_at: input.timestamp,
    updated_at: input.timestamp,
    messages: input.messages ?? [],
  };
}

export function registerOutsideDismiss(
  wrapRef: { current: { contains?: (node: Node) => boolean } | null },
  onClose: () => void,
): () => void {
  const onPointerDown = (ev: Event) => {
    const target = ev.target as Node | null;
    if (target && wrapRef.current?.contains?.(target)) return;
    onClose();
  };
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") onClose();
  };
  document.addEventListener?.("pointerdown", onPointerDown);
  document.addEventListener?.("mousedown", onPointerDown);
  window.addEventListener?.("keydown", onKeyDown);
  return () => {
    document.removeEventListener?.("pointerdown", onPointerDown);
    document.removeEventListener?.("mousedown", onPointerDown);
    window.removeEventListener?.("keydown", onKeyDown);
  };
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatTimeShort(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  return Number.isFinite(ts)
    ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : "";
}

export function formatDateShort(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  return Number.isFinite(ts)
    ? new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" })
    : "";
}

export function buildPresenceMap(detail: RoomDetailResponse | null): Map<string, PresenceInfo> {
  const map = new Map<string, PresenceInfo>();
  for (const p of detail?.presence ?? []) {
    map.set(p.employee_id, {
      state: p.state,
      activeWorkCount: p.active_work_count ?? 0,
      ...(p.delivery_mode ? { deliveryMode: p.delivery_mode } : {}),
    });
  }
  return map;
}

export function resolveAvatarStatus(
  info?: PresenceInfo,
): "online" | "working" | "idle" | "tripped" {
  const state = info?.state ?? "offline";
  if (state === "overloaded" || state === "tripped") return "tripped";
  if ((info?.activeWorkCount ?? 0) > 0 || state === "working") return "working";
  return state === "online" ? "online" : "idle";
}

export function isFountainName(name: string | null | undefined): boolean {
  return Boolean(name && name.toLowerCase().trim().endsWith(".fountain"));
}

export function isPendingApprovalEvent(ev: RoomEvent): boolean {
  return ev.type === "message.pending_approval" || ev.payload?.status === "pending_approval";
}

export function isApprovalEvent(ev: RoomEvent): boolean {
  if (isPendingApprovalEvent(ev)) return true;
  if (ev.type.includes("approval") || ev.type.includes("hitl") || ev.type.includes("gate")) {
    return true;
  }
  return Boolean(ev.payload?.requires_approval || ev.payload?.approval_id);
}

export function pendingFromEvent(ev: RoomEvent): PendingApprovalItem {
  const d = ev.payload ?? {};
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
  const titleOnly = d.title_only === true || metadata.title_only === true;
  return {
    id: String(d.id ?? d.draft_id ?? ev.id),
    seq: ev.seq,
    actor_id: ev.actor_id,
    actor_name: ev.actor_name ?? (ev.actor_id || "Agent"),
    body: ev.body ?? String(d.body ?? ""),
    created_at: ev.created_at,
    ...(typeof d.thread_id === "string" ? { thread_id: d.thread_id } : {}),
    ...(threadTitle ? { thread_title: threadTitle } : {}),
    ...(titleOnly ? { title_only: true } : {}),
  };
}

export function groupReactionsBySeq(
  items: readonly RoomReactionGroup[],
  base?: Map<number, RoomReactionGroup[]>,
): Map<number, RoomReactionGroup[]> {
  const next = new Map<number, RoomReactionGroup[]>(base ?? []);
  const touched = new Set<number>();
  for (const item of items) {
    if (!touched.has(item.seq)) {
      next.set(item.seq, []);
      touched.add(item.seq);
    }
    if (item.count > 0) next.get(item.seq)!.push(item);
  }
  return next;
}

export function applyReactionDelta(
  prev: Map<number, RoomReactionGroup[]>,
  seq: number,
  emoji: string,
  actorId: string,
  action: "add" | "remove",
  currentUserId: string,
): Map<number, RoomReactionGroup[]> {
  const next = new Map(prev);
  const list = [...(next.get(seq) ?? [])];
  const idx = list.findIndex((g) => g.emoji === emoji);
  if (action === "add") {
    if (idx === -1) {
      list.push({
        seq,
        emoji,
        count: 1,
        actor_ids: actorId ? [actorId] : [],
        reacted: Boolean(actorId && actorId === currentUserId),
      });
    } else {
      const existing = list[idx]!;
      if (!actorId || !existing.actor_ids.includes(actorId)) {
        list[idx] = {
          ...existing,
          count: existing.count + 1,
          actor_ids: actorId ? [...existing.actor_ids, actorId] : existing.actor_ids,
          reacted: existing.reacted || Boolean(actorId && actorId === currentUserId),
        };
      }
    }
  } else if (idx !== -1) {
    const existing = list[idx]!;
    const hadActor = Boolean(actorId && existing.actor_ids.includes(actorId));
    const filtered = actorId
      ? existing.actor_ids.filter((id) => id !== actorId)
      : existing.actor_ids;
    const nextCount = hadActor
      ? Math.max(0, existing.count - 1)
      : Math.max(0, existing.count - (existing.reacted && actorId === currentUserId ? 1 : 0));
    if (nextCount <= 0) list.splice(idx, 1);
    else {
      list[idx] = {
        ...existing,
        count: nextCount,
        actor_ids: filtered,
        reacted: actorId === currentUserId ? false : existing.reacted,
      };
    }
  }
  if (list.length === 0) next.delete(seq);
  else next.set(seq, list);
  return next;
}

export function computeLatestReadMarker(
  events: readonly { seq: number }[],
  readReceipts: readonly { user_id: string; last_read_seq: number; display_name?: string | null }[],
  currentUserId: string,
  memberNames: Map<string, string>,
): { seq: number; count: number; names: string[] } | null {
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
}
