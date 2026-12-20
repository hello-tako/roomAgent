import { isFeatureDisabledError } from "../../api/errors";
import {
  ApiError,
  getRoom,
  listEmployees,
  listLeases,
  listLinkedRepos,
  listRoomEvents,
  listTasks,
  makeIdempotencyKey,
  requestJson,
  type EmployeeSummary,
  type LeaseItem,
  type RoomDetailResponse,
  type RoomEvent,
  type RoomMemoryEntry,
} from "../../api/kumiro";
import { apiHref } from "../../api/origin";
import {
  listRoomMessagesPage,
  listRoomReadReceipts,
  type RoomReadReceipt,
} from "../../api/room-chat";
import { getHuman } from "../../api/session";
import {
  artifactMediaUrl,
  createRichArtifact,
  listThreads,
  uploadArtifactMedia,
  type MessageThreadRecord,
  type RichArtifactRecord,
} from "../../api/w3";
import { listPendingMessages } from "../../api/v11";
import { listRoomPacks } from "../../api/w4";
import type { ElicitationAnswerState } from "../RoomEventCard";
import {
  escapeMarkdownLabel,
  formatFileSize,
  resolveFileMime,
  type NormalizedMemoryNote,
  type PendingApprovalItem,
  type RoomBoardTask,
} from "./room-utils";

export const INITIAL_PAGE_LIMIT = 50;

export async function fetchRoomMemoryNotes(
  orgId: string,
  roomId: string,
): Promise<{ notes: NormalizedMemoryNote[]; disabled: boolean }> {
  try {
    const res = await requestJson<Record<string, unknown>>(
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/memory`,
    );
    const raw =
      (Array.isArray(res.notes) && res.notes) ||
      (Array.isArray(res.entries) && res.entries) ||
      (Array.isArray(res.memory) && res.memory) ||
      (Array.isArray(res.items) && res.items) ||
      [];
    const notes: NormalizedMemoryNote[] = raw
      .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
      .map((row, idx) => {
        const entry = row as unknown as Partial<RoomMemoryEntry> & Record<string, unknown>;
        const body =
          typeof entry.body === "string"
            ? entry.body
            : typeof entry.value === "string"
              ? entry.value
              : "";
        const kind = typeof entry.kind === "string" ? entry.kind : "fact";
        const key =
          typeof entry.key === "string" && entry.key.trim()
            ? entry.key.trim()
            : typeof entry.title === "string" && entry.title.trim()
              ? entry.title.trim()
              : kind;
        const tags = Array.isArray(entry.tags)
          ? entry.tags.filter((t): t is string => typeof t === "string")
          : [];
        return {
          id: typeof entry.id === "string" && entry.id ? entry.id : `mem_${idx}_${key}`,
          key,
          body,
          kind,
          tags,
          updated_at:
            typeof entry.updated_at === "string"
              ? entry.updated_at
              : typeof entry.created_at === "string"
                ? entry.created_at
                : "",
        };
      });
    return { notes, disabled: false };
  } catch (err) {
    return { notes: [], disabled: isFeatureDisabledError(err) };
  }
}

export async function createRoomMemoryNote(
  orgId: string,
  roomId: string,
  title: string,
  summary: string,
): Promise<void> {
  await requestJson(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/milestones`,
    {
      method: "POST",
      body: {
        title: title.trim().slice(0, 160),
        summary: summary.trim().slice(0, 4000),
        write_memory_note: true,
      },
      idempotencyKey: makeIdempotencyKey("note"),
    },
  );
}

export async function fetchRoomBoardMeta(
  orgId: string,
  roomId: string,
): Promise<Map<string, { rank?: number; due_at?: string | null; human_id?: string | null }>> {
  const map = new Map<
    string,
    { rank?: number; due_at?: string | null; human_id?: string | null }
  >();
  try {
    const res = await requestJson<{
      tasks?: Array<{
        task_id?: string;
        rank?: number;
        due_at?: string | null;
        human_id?: string | null;
      }>;
    }>(`/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/ops/board`);
    for (const row of res.tasks ?? []) {
      if (row.task_id) {
        map.set(row.task_id, {
          rank: row.rank,
          due_at: row.due_at ?? null,
          human_id: row.human_id ?? null,
        });
      }
    }
  } catch {
    // Best-effort metadata.
  }
  return map;
}

export interface RoomSnapshot {
  detail: RoomDetailResponse;
  events: RoomEvent[];
  hasMore: boolean;
  tasks: RoomBoardTask[];
  leases: LeaseItem[];
  memoryNotes: NormalizedMemoryNote[];
  memoryDisabled: boolean;
  orgEmployees: EmployeeSummary[];
  hasLinkedRepos: boolean;
  roomPackKind: "dev" | "creator" | null;
  readReceipts: RoomReadReceipt[];
  threads: MessageThreadRecord[];
  elicitationAnswers: Record<string, ElicitationAnswerState>;
  pendingMessages: PendingApprovalItem[];
}

async function fetchInitialEvents(orgId: string, roomId: string) {
  try {
    const page = await listRoomMessagesPage(orgId, roomId, { limit: INITIAL_PAGE_LIMIT });
    if (typeof page.head_seq === "number") {
      return { events: page.events, hasMore: page.has_more };
    }
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) throw err;
  }
  const fallback = await listRoomEvents(orgId, roomId, 0);
  return { events: fallback.events, hasMore: fallback.has_more };
}

export function fetchPendingMessages(orgId: string, roomId: string) {
  return listPendingMessages(orgId, roomId).catch((err: unknown) => {
    const status = typeof err === "object" && err && "status" in err ? err.status : undefined;
    const code = typeof err === "object" && err && "code" in err ? err.code : undefined;
    if (
      (status === 404 && code === "FEATURE_DISABLED") ||
      (status === 403 && code === "FORBIDDEN")
    ) {
      return { items: [] };
    }
    throw err;
  });
}

export function pendingItems(
  pendingRes: Awaited<ReturnType<typeof listPendingMessages>>,
  members: RoomDetailResponse["members"],
): PendingApprovalItem[] {
  const memberNameById = new Map((members ?? []).map((m) => [m.employee_id, m.display_name]));
  return (pendingRes.items ?? [])
    .filter((item) => !item.status || item.status === "pending")
    .map((item) => {
      const metadata =
        item.metadata && typeof item.metadata === "object" && !Array.isArray(item.metadata)
          ? item.metadata
          : {};
      const threadTitle =
        typeof metadata.thread_title === "string" ? metadata.thread_title.trim() : "";
      return {
        id: item.id,
        seq: 0,
        actor_id: item.employee_id,
        actor_name: item.employee_name || memberNameById.get(item.employee_id) || item.employee_id,
        body: item.body,
        created_at: item.created_at,
        ...(item.thread_id ? { thread_id: item.thread_id } : {}),
        ...(threadTitle ? { thread_title: threadTitle } : {}),
        ...(metadata.title_only === true ? { title_only: true } : {}),
      };
    });
}

export async function loadRoomSnapshot(orgId: string, roomId: string): Promise<RoomSnapshot> {
  const [
    detail,
    evRes,
    taskRes,
    boardMeta,
    leaseRes,
    memRes,
    empRes,
    repoRes,
    packRes,
    receiptRes,
    threadRes,
    elicRes,
    pendingRes,
  ] = await Promise.all([
    getRoom(orgId, roomId),
    fetchInitialEvents(orgId, roomId),
    listTasks(orgId, { roomId }),
    fetchRoomBoardMeta(orgId, roomId),
    listLeases(orgId, roomId),
    fetchRoomMemoryNotes(orgId, roomId),
    listEmployees(orgId).catch(() => ({ items: [] as EmployeeSummary[], next_cursor: null })),
    listLinkedRepos(orgId).catch(() => ({ repositories: [] })),
    listRoomPacks(orgId, roomId).catch(() => ({ installations: [] as unknown[] })),
    listRoomReadReceipts(orgId, roomId).catch(() => ({ items: [] as RoomReadReceipt[] })),
    listThreads(orgId, roomId).catch(() => ({ items: [] as MessageThreadRecord[] })),
    requestJson<{
      elicitations?: Array<{
        id: string;
        status: "pending" | "answered" | "cancelled" | "expired";
        selected_option_id: string | null;
        response_text: string | null;
        options?: Array<{ id: string; label: string }>;
      }>;
    }>(`/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/elicitations`).catch(
      () => ({ elicitations: [] }),
    ),
    fetchPendingMessages(orgId, roomId),
  ]);

  const hasLinkedRepos = (repoRes.repositories ?? []).some((r) => !r.installation_revoked);

  const packsObj = packRes as {
    installations?: Array<Record<string, unknown>>;
    items?: Array<Record<string, unknown>>;
  };
  const packSlug = (packsObj.installations ?? packsObj.items ?? [])
    .map((p) => String(p.pack_id ?? p.slug ?? p.category ?? "").toLowerCase())
    .join(" ");
  const roomPackKind: "dev" | "creator" | null =
    packSlug.includes("dev") || packSlug.includes("eng") || packSlug.includes("code")
      ? "dev"
      : packSlug.includes("creator") || packSlug.includes("media")
        ? "creator"
        : null;

  const elicitationAnswers: Record<string, ElicitationAnswerState> = {};
  for (const item of elicRes.elicitations ?? []) {
    if (item.status === "answered") {
      const matched = (item.options ?? []).find((o) => o.id === item.selected_option_id);
      elicitationAnswers[item.id] = {
        status: "answered",
        selectedOptionId: item.selected_option_id,
        selectedOptionLabel: matched?.label ?? null,
        responseText: item.response_text,
      };
    } else if (item.status === "expired" || item.status === "cancelled") {
      elicitationAnswers[item.id] = { status: "expired" };
    }
  }

  return {
    detail,
    events: [...evRes.events].sort((a, b) => a.seq - b.seq),
    hasMore: evRes.hasMore,
    tasks: (taskRes.items ?? []).map((item) => ({ ...item, ...(boardMeta.get(item.id) ?? {}) })),
    leases: leaseRes.leases ?? [],
    memoryNotes: memRes.notes,
    memoryDisabled: memRes.disabled,
    orgEmployees: (empRes.items ?? []).filter((e) => e.status === "active"),
    hasLinkedRepos,
    roomPackKind,
    readReceipts: Array.isArray(receiptRes.items) ? receiptRes.items : [],
    threads: Array.isArray(threadRes.items) ? threadRes.items : [],
    elicitationAnswers,
    pendingMessages: pendingItems(pendingRes, detail.members),
  };
}

export async function uploadInlineAttachment(
  orgId: string,
  roomId: string,
  file: File,
  signal?: AbortSignal,
): Promise<{ artifact: RichArtifactRecord; referenceText: string }> {
  const mime = resolveFileMime(file) || "application/octet-stream";
  const created = await createRichArtifact(
    orgId,
    roomId,
    {
      kind: "media",
      title: file.name.slice(0, 180) || "attachment",
      mime_type: mime,
    },
    signal,
  );
  const uploaded = await uploadArtifactMedia(orgId, roomId, created.id, file, mime, signal);
  const href = artifactMediaUrl(orgId, roomId, uploaded.id || created.id);
  const escapedName = escapeMarkdownLabel(file.name);
  const safeHref = /^https?:\/\//i.test(href) || /^\/api\/(?!\/)/.test(href) ? href : null;
  const referenceText = safeHref
    ? mime.startsWith("image/")
      ? `![${escapedName}](${safeHref})`
      : `[📎 ${escapedName}](${safeHref})`
    : `📎 ${escapedName} (${formatFileSize(file.size)})`;
  return { artifact: uploaded, referenceText };
}

export async function exportRoomData(
  orgId: string,
  roomId: string,
  format: "json" | "markdown",
  roomName: string,
): Promise<void> {
  const href = apiHref(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/ops/export?format=${encodeURIComponent(format)}`,
  );
  const human = getHuman();
  const headers: Record<string, string> = human?.token
    ? { authorization: `Bearer ${human.token}` }
    : {};
  const res = await fetch(href, { method: "GET", headers, credentials: "include" });
  if (!res.ok) {
    throw new ApiError(res.status, "EXPORT_FAILED", `Export failed (HTTP ${res.status}).`);
  }
  const blob = await res.blob();
  const ext = format === "markdown" ? "md" : "json";
  const clean = (roomName || roomId)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (
    typeof document !== "undefined" &&
    document.body &&
    typeof document.body.appendChild === "function" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${clean || roomId}.${ext}`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL?.(url);
  }
}

export function archiveRoom(orgId: string, roomId: string): Promise<{ status: string }> {
  return requestJson<{ status: string }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/ops/archive`,
    { method: "POST", body: {}, idempotencyKey: makeIdempotencyKey("arch") },
  );
}

export function decidePendingMessage(
  orgId: string,
  roomId: string,
  id: string,
  action: "approve" | "reject",
  body?: string,
): Promise<unknown> {
  return requestJson(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/pending-messages/${encodeURIComponent(id)}/${action}`,
    {
      method: "POST",
      body: body !== undefined ? { body } : {},
      idempotencyKey: makeIdempotencyKey("pend"),
    },
  );
}

export function respondElicitation(
  orgId: string,
  roomId: string,
  input: { elicitationId: string; selectedOptionId?: string; responseText?: string },
): Promise<unknown> {
  return requestJson(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/elicitations/${encodeURIComponent(input.elicitationId)}/respond`,
    {
      method: "POST",
      body: {
        ...(input.selectedOptionId ? { selected_option_id: input.selectedOptionId } : {}),
        ...(input.responseText ? { response_text: input.responseText } : {}),
      },
    },
  );
}
