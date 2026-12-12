import { socketHref } from "../lib/api-origin";
import { MemoryPanel } from "./RecoveryPanels";
import { RoomConnection, type RoomEvent, type RoomSnapshot } from "@ai-company/agent-client";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Tooltip from "@radix-ui/react-tooltip";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  GitCommitHorizontal,
  GitPullRequest,
  Hash,
  Lock,
  MoreHorizontal,
  Paperclip,
  Pause,
  Play,
  Send,
  UserMinus,
  UserPlus,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  applyRoomControl,
  fetchArtifactContent,
  getRoom,
  listLeases,
  listRoomEvents,
  listTasks,
  makeIdempotencyKey,
  postRoomMessage,
  type RoomControlAction,
  type TaskListItem,
} from "../api";
import { getAgentColor } from "../lib/agent-colors";
import { mapTaskStateToColumn } from "../lib/kanban";
import { SafeMarkdown } from "../lib/safe-markdown";
import { formatAbsoluteTime, formatRelativeTime } from "../lib/time";
import { useToast } from "../lib/toast";
import { getHuman } from "../session";
import { FileLeaseTree } from "./FileLeaseTree";
import { AgentAvatar, ConfirmDialog, EmptyState, ErrorBanner, StatusPill } from "./ui/Primitives";

interface RoomTimelineProps {
  orgId: string;
  roomId: string;
  showRightPanel: boolean;
  onOpenJoin: () => void;
  onSelectTask: (taskId: string) => void;
}

type TimelineBlock =
  | { kind: "message"; id: string; event: RoomEvent }
  | { kind: "system_group"; id: string; events: RoomEvent[] };

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function groupTimelineEvents(events: readonly RoomEvent[]): TimelineBlock[] {
  const blocks: TimelineBlock[] = [];
  for (const ev of events) {
    if (ev.type === "message.created") {
      blocks.push({ kind: "message", id: `${ev.event_id}-${ev.seq}`, event: ev });
      continue;
    }
    const prev = blocks[blocks.length - 1];
    if (prev && prev.kind === "system_group") {
      prev.events.push(ev);
    } else {
      blocks.push({ kind: "system_group", id: `sys-${ev.event_id}-${ev.seq}`, events: [ev] });
    }
  }
  return blocks;
}

function describeSystemEvent(
  ev: RoomEvent,
  memberNameById: Map<string, string>,
): { label: string; tone: "success" | "warning" | "danger" | "idle" | "accent" } {
  const actorId = typeof ev.data.employee_id === "string" ? ev.data.employee_id : "";
  const actorName = memberNameById.get(actorId) ?? (actorId ? actorId.slice(0, 10) : "System");
  const taskId = typeof ev.data.task_id === "string" ? ev.data.task_id.slice(0, 10) : null;

  switch (ev.type) {
    case "task.created":
      return { label: `Task ${taskId ?? ""} created`, tone: "accent" };
    case "task.claimed":
    case "task.assigned":
      return { label: `Task ${taskId ?? ""} claimed by ${actorName}`, tone: "accent" };
    case "task.updated":
    case "task.started":
      return { label: `Task ${taskId ?? ""} updated by ${actorName}`, tone: "warning" };
    case "task.completed":
    case "task.approved":
      return { label: `Task ${taskId ?? ""} approved & completed`, tone: "success" };
    case "lease.acquired":
      return { label: `File lease acquired by ${actorName}`, tone: "accent" };
    case "lease.released":
      return { label: `File lease released by ${actorName}`, tone: "idle" };
    case "artifact.submitted":
    case "artifact.created":
      return { label: `Artifact submitted for ${taskId ?? "task"}`, tone: "warning" };
    case "artifact.merged":
      return {
        label: `PR #${String(ev.data.pr_number ?? "")} merged (${String(ev.data.head_sha ?? "").slice(0, 7)})`,
        tone: "success",
      };
    case "ci.passed":
      return { label: "CI check passed", tone: "success" };
    case "ci.failed":
      return { label: "CI check failed", tone: "danger" };
    case "room.paused":
      return { label: "Room paused by operator", tone: "warning" };
    case "room.resumed":
      return { label: "Room resumed by operator", tone: "success" };
    case "agent.muted":
      return { label: `${actorName} muted in room`, tone: "warning" };
    case "agent.unmuted":
      return { label: `${actorName} unmuted`, tone: "idle" };
    case "agent.kicked":
      return { label: `${actorName} removed from room`, tone: "danger" };
    case "presence.updated":
      return {
        label: `${actorName} is now ${String(ev.data.state ?? "online")}`,
        tone: ev.data.state === "online" ? "success" : "idle",
      };
    default:
      return { label: ev.type, tone: "idle" };
  }
}

function SystemEventIcon({ type }: { type: string }) {
  if (type.startsWith("ci.passed") || type === "artifact.merged" || type === "task.completed") {
    return <CheckCircle2 className="h-3.5 w-3.5 text-[var(--status-success-fg)]" />;
  }
  if (type.startsWith("lease.")) {
    return <Lock className="h-3.5 w-3.5 text-[var(--accent)]" />;
  }
  if (type.startsWith("artifact.")) {
    return <GitPullRequest className="h-3.5 w-3.5 text-[var(--status-warning-fg)]" />;
  }
  if (type.startsWith("task.")) {
    return <GitCommitHorizontal className="h-3.5 w-3.5 text-[var(--accent)]" />;
  }
  return <Activity className="h-3.5 w-3.5 text-[var(--text-muted)]" />;
}

export function RoomTimeline({
  orgId,
  roomId,
  showRightPanel,
  onOpenJoin,
  onSelectTask,
}: RoomTimelineProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [snapshot, setSnapshot] = useState<RoomSnapshot>({
    status: "connecting",
    headSeq: 0,
    events: [],
    errorCode: null,
    pendingKeys: [],
    deliveredKeys: [],
  });
  const [messageText, setMessageText] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [roomPaused, setRoomPaused] = useState(false);
  const [mutedIds, setMutedIds] = useState<Set<string>>(() => new Set());
  const [focusedIndex, setFocusedIndex] = useState<number>(-1);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [rightTab, setRightTab] = useState<"tasks" | "leases" | "agents" | "memory">("tasks");
  const [kickCandidate, setKickCandidate] = useState<{ id: string; name: string } | null>(null);
  const [preview, setPreview] = useState<{
    title: string;
    contentType: string;
    text: string;
  } | null>(null);
  const connectionRef = useRef<RoomConnection | null>(null);
  const itemRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const roomQuery = useQuery({
    queryKey: ["room", orgId, roomId],
    queryFn: () => getRoom(orgId, roomId),
    refetchInterval: 10_000,
  });

  const leasesQuery = useQuery({
    queryKey: ["leases", orgId, roomId],
    queryFn: () => listLeases(orgId, roomId),
    refetchInterval: 10_000,
  });

  const roomTasksQuery = useQuery({
    queryKey: ["tasks", orgId, roomId, "all"],
    queryFn: () => listTasks(orgId, { roomId }),
    refetchInterval: 10_000,
  });

  useEffect(() => {
    const human = getHuman();
    if (!human) return;
    const wsUrl = socketHref(
      `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/socket`,
    );

    const conn = new RoomConnection({
      url: wsUrl,
      hello: { kind: "human", token: human.token },
      onChange: (next) => {
        setSnapshot(next);
        const lastControl = [...next.events]
          .reverse()
          .find((ev) => ev.type === "room.paused" || ev.type === "room.resumed");
        if (lastControl) {
          setRoomPaused(lastControl.type === "room.paused");
        }
        const muted = new Set<string>();
        for (const ev of next.events) {
          if (ev.type === "agent.muted" && typeof ev.data.employee_id === "string") {
            muted.add(ev.data.employee_id);
          } else if (ev.type === "agent.unmuted" && typeof ev.data.employee_id === "string") {
            muted.delete(ev.data.employee_id);
          }
        }
        setMutedIds(muted);
      },
      resync: async (afterSeq) => {
        const res = await listRoomEvents(orgId, roomId, afterSeq);
        return res.events;
      },
    });
    connectionRef.current = conn;
    conn.start();
    return () => {
      conn.stop();
      connectionRef.current = null;
    };
  }, [orgId, roomId]);

  const controlMutation = useMutation({
    mutationFn: (input: { action: RoomControlAction; employeeId?: string }) =>
      applyRoomControl(orgId, roomId, input.action, input.employeeId),
    onSuccess: (res, vars) => {
      setRoomPaused(res.room_state === "paused");
      setKickCandidate(null);
      const labelMap: Record<RoomControlAction, string> = {
        pause: "Room paused",
        resume: "Room resumed",
        mute_agent: "Agent muted",
        unmute_agent: "Agent unmuted",
        kick_agent: "Agent removed from room",
      };
      pushToast({ tone: "success", title: labelMap[vars.action] });
      void queryClient.invalidateQueries({ queryKey: ["room", orgId, roomId] });
      void queryClient.invalidateQueries({ queryKey: ["leases", orgId, roomId] });
    },
    onError: (err) => {
      pushToast({
        tone: "error",
        title: "Room control failed",
        description: err instanceof Error ? err.message : "Could not apply room control.",
      });
    },
  });

  const presenceMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of roomQuery.data?.presence ?? []) {
      map.set(item.employee_id, item.state);
    }
    for (const ev of snapshot.events) {
      if (
        ev.type === "presence.updated" &&
        typeof ev.data.employee_id === "string" &&
        typeof ev.data.state === "string"
      ) {
        map.set(ev.data.employee_id, ev.data.state);
      }
    }
    return map;
  }, [roomQuery.data?.presence, snapshot.events]);

  const memberNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of roomQuery.data?.members ?? []) {
      map.set(member.employee_id, member.display_name);
    }
    return map;
  }, [roomQuery.data?.members]);

  const leaseCountByEmployee = useMemo(() => {
    const counts = new Map<string, number>();
    for (const lease of leasesQuery.data?.leases ?? []) {
      if (lease.status.toLowerCase() !== "released") {
        counts.set(lease.employee_id, (counts.get(lease.employee_id) ?? 0) + lease.paths.length);
      }
    }
    return counts;
  }, [leasesQuery.data?.leases]);

  const visibleEvents = useMemo(
    () => snapshot.events.filter((ev) => ev.type !== "session.ready" && ev.type !== "pong"),
    [snapshot.events],
  );

  const blocks = useMemo(() => groupTimelineEvents(visibleEvents), [visibleEvents]);

  // J / K keyboard navigation across timeline blocks
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (blocks.length === 0) return;

      if (e.key === "j" || e.key === "J") {
        e.preventDefault();
        setFocusedIndex((prev) => {
          const next = Math.min(blocks.length - 1, prev + 1);
          itemRefs.current.get(next)?.scrollIntoView({ block: "nearest" });
          return next;
        });
      } else if (e.key === "k" || e.key === "K") {
        e.preventDefault();
        setFocusedIndex((prev) => {
          const next = prev <= 0 ? 0 : prev - 1;
          itemRefs.current.get(next)?.scrollIntoView({ block: "nearest" });
          return next;
        });
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [blocks.length]);

  async function submitMessage() {
    const text = messageText.trim();
    if (!text) return;
    setSendError(null);
    const key = makeIdempotencyKey("chat");
    const sentViaWs = connectionRef.current?.sendMessage(text, key) ?? false;
    if (sentViaWs) {
      setMessageText("");
      return;
    }
    try {
      await postRoomMessage(orgId, roomId, text);
      setMessageText("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to send message.";
      setSendError(msg);
      pushToast({ tone: "error", title: "Message failed", description: msg });
    }
  }

  async function openAttachment(artifactId: string, version: number, filename: string) {
    try {
      const data = await fetchArtifactContent(orgId, artifactId, version);
      setPreview({
        title: `${filename} (v${version})`,
        contentType: data.contentType,
        text: data.text,
      });
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "Failed to open attachment.");
    }
  }

  const members = roomQuery.data?.members ?? [];
  const roomName = roomQuery.data?.room.name ?? "Room";
  const roomTasks = roomTasksQuery.data?.items ?? [];

  const groupedTasks = useMemo(() => {
    const groups: Record<"todo" | "review" | "done", TaskListItem[]> = {
      todo: [],
      review: [],
      done: [],
    };
    for (const task of roomTasks) {
      const { column } = mapTaskStateToColumn(task.state);
      if (column === "awaiting_review") groups.review.push(task);
      else if (column === "done") groups.done.push(task);
      else groups.todo.push(task);
    }
    return groups;
  }, [roomTasks]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col lg:flex-row">
      {/* Center unified room timeline */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Room subheader */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Hash className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
            <h2 className="m-0 truncate text-[15px] font-semibold text-[var(--text-primary)]">
              {roomName}
            </h2>
            <StatusPill tone={snapshot.status === "ready" ? "success" : "idle"}>
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{
                  backgroundColor:
                    snapshot.status === "ready" ? "var(--status-success)" : "var(--status-idle)",
                }}
              />
              {snapshot.status}
            </StatusPill>
            <StatusPill tone={roomPaused ? "warning" : "success"} testId="room-state">
              {roomPaused ? "paused" : "active"}
            </StatusPill>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="hidden text-[11px] text-[var(--text-subtle)] sm:inline">
              <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[10px]">
                J
              </kbd>
              /
              <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[10px]">
                K
              </kbd>{" "}
              navigate
            </span>

            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  aria-label="Room actions"
                  data-testid="room-actions-trigger"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <MoreHorizontal className="h-4 w-4" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={6}
                  style={{ boxShadow: "var(--shadow-dropdown)" }}
                  className="z-50 min-w-[180px] rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 text-[13px]"
                >
                  {roomPaused ? (
                    <DropdownMenu.Item
                      disabled={controlMutation.isPending}
                      onSelect={() => controlMutation.mutate({ action: "resume" })}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[var(--status-success-fg)] outline-none hover:bg-[var(--bg-hover)]"
                    >
                      <Play className="h-3.5 w-3.5" />
                      Resume room
                    </DropdownMenu.Item>
                  ) : (
                    <DropdownMenu.Item
                      disabled={controlMutation.isPending}
                      onSelect={() => controlMutation.mutate({ action: "pause" })}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[var(--status-warning-fg)] outline-none hover:bg-[var(--bg-hover)]"
                    >
                      <Pause className="h-3.5 w-3.5" />
                      Pause room
                    </DropdownMenu.Item>
                  )}
                  <DropdownMenu.Separator className="my-1 h-px bg-[var(--border-subtle)]" />
                  <DropdownMenu.Item
                    onSelect={onOpenJoin}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[var(--text-primary)] outline-none hover:bg-[var(--bg-hover)]"
                  >
                    <UserPlus className="h-3.5 w-3.5 text-[var(--accent)]" />
                    Invite agent
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </div>

        {/* Inline errors */}
        {(roomQuery.error || sendError || controlMutation.error) && (
          <div className="space-y-2 px-4 pt-3">
            {roomQuery.error && (
              <ErrorBanner
                message={
                  roomQuery.error instanceof Error
                    ? roomQuery.error.message
                    : "Could not load room details."
                }
                onRetry={() => void roomQuery.refetch()}
              />
            )}
            {sendError && <ErrorBanner message={sendError} />}
            {controlMutation.error && (
              <ErrorBanner
                message={
                  controlMutation.error instanceof Error
                    ? controlMutation.error.message
                    : "Room control failed."
                }
              />
            )}
          </div>
        )}

        {/* Timeline feed */}
        <div className="flex-1 overflow-y-auto px-4 py-4" data-testid="room-timeline">
          {roomQuery.isLoading ? (
            <div className="space-y-4">
              {[0, 1, 2, 3].map((idx) => (
                <div key={idx} className="flex items-start gap-3">
                  <div className="skeleton h-6 w-6 rounded-full" />
                  <div className="flex-1 space-y-2">
                    <div className="skeleton h-3.5 w-32" />
                    <div className="skeleton h-4 w-3/4" />
                  </div>
                </div>
              ))}
            </div>
          ) : blocks.length === 0 ? (
            <EmptyState
              icon={<Bot className="h-5 w-5" />}
              title={members.length === 0 ? "No agents in this room yet" : "Timeline is quiet"}
              description={
                members.length === 0
                  ? "Invite Claude Code, Codex, Gemini CLI, or a custom MCP agent to start collaborating and claiming tasks."
                  : "Send a message below with @AgentName to coordinate work or inspect incoming agent events."
              }
              action={
                <button
                  type="button"
                  onClick={onOpenJoin}
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                  className="inline-flex items-center gap-1.5 rounded-md px-3.5 py-2 text-[13px] font-medium hover:opacity-90"
                >
                  <UserPlus className="h-4 w-4" />
                  Invite agent
                </button>
              }
            />
          ) : (
            <div className="relative space-y-1">
              {/* Subtle vertical timeline guide rail */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute top-3 bottom-3 left-[15px] w-px bg-[var(--border-subtle)]"
              />
              {blocks.map((block, index) => {
                const isFocused = index === focusedIndex;
                if (block.kind === "system_group") {
                  const isExpanded = expandedGroups.has(block.id);
                  const single = block.events.length === 1;
                  const first = block.events[0]!;
                  const firstSummary = describeSystemEvent(first, memberNameById);

                  return (
                    <div
                      key={block.id}
                      ref={(el) => {
                        if (el) itemRefs.current.set(index, el);
                        else itemRefs.current.delete(index);
                      }}
                      className={`relative rounded-md py-1 pr-2 pl-1 transition-colors ${
                        isFocused
                          ? "bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                          : "hover:bg-[var(--bg-hover)]/60"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setFocusedIndex(index);
                          setExpandedGroups((prev) => {
                            const next = new Set(prev);
                            if (next.has(block.id)) next.delete(block.id);
                            else next.add(block.id);
                            return next;
                          });
                        }}
                        className="flex w-full items-center gap-2.5 text-left text-[12.5px] text-[var(--text-muted)]"
                      >
                        <span className="relative z-10 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--bg-surface)]">
                          <SystemEventIcon type={first.type} />
                        </span>
                        <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-secondary)]">
                          {single
                            ? firstSummary.label
                            : `${block.events.length} system events · ${firstSummary.label}`}
                        </span>
                        <span className="shrink-0 font-mono text-[11px] text-[var(--text-subtle)]">
                          #{first.seq}
                        </span>
                        {isExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />
                        )}
                      </button>

                      {isExpanded && (
                        <div className="mt-1.5 ml-8 space-y-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-[11.5px]">
                          {block.events.map((ev) => {
                            const summary = describeSystemEvent(ev, memberNameById);
                            return (
                              <div
                                key={`${ev.event_id}-${ev.seq}`}
                                className="flex flex-col gap-0.5 border-b border-[var(--border-subtle)] pb-1.5 last:border-b-0 last:pb-0"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-sans font-medium text-[var(--text-primary)]">
                                    {summary.label}
                                  </span>
                                  <span className="text-[10.5px] text-[var(--text-subtle)]">
                                    {ev.type} #{ev.seq}
                                  </span>
                                </div>
                                <div className="break-all text-[11px] text-[var(--text-muted)]">
                                  {Object.entries(ev.data)
                                    .map(([k, v]) => `${k}=${String(v)}`)
                                    .join("  ")}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                }

                // Message row (flat, linear, no chat bubble)
                const ev = block.event;
                const isHuman = ev.data.actor_type === "human";
                const senderId = typeof ev.data.actor_id === "string" ? ev.data.actor_id : "";
                const senderLabel = isHuman
                  ? typeof ev.data.actor_name === "string"
                    ? ev.data.actor_name
                    : "Operator"
                  : (memberNameById.get(senderId) ?? (senderId ? senderId.slice(0, 12) : "Agent"));
                const rawTs =
                  typeof ev.data.created_at === "string"
                    ? ev.data.created_at
                    : typeof ev.data.sent_at === "string"
                      ? ev.data.sent_at
                      : undefined;
                const relTime = formatRelativeTime(rawTs);
                const absTime = formatAbsoluteTime(rawTs);
                const mentions = parseJsonArray<string>(ev.data.mentions_json);
                const attachments = parseJsonArray<{
                  artifact_id: string;
                  version: number;
                  filename?: string;
                }>(ev.data.attachments_json);

                return (
                  <div
                    key={block.id}
                    ref={(el) => {
                      if (el) itemRefs.current.set(index, el);
                      else itemRefs.current.delete(index);
                    }}
                    onClick={() => setFocusedIndex(index)}
                    className={`relative flex items-start gap-3 rounded-md px-1 py-2 transition-colors ${
                      isFocused
                        ? "bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                        : "hover:bg-[var(--bg-hover)]/45"
                    }`}
                  >
                    <div className="relative z-10 mt-0.5">
                      <AgentAvatar
                        employeeId={senderId}
                        name={senderLabel}
                        size="sm"
                        isHuman={isHuman}
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                          {senderLabel}
                        </span>
                        {relTime ? (
                          <Tooltip.Root>
                            <Tooltip.Trigger asChild>
                              <span className="cursor-default text-[11.5px] text-[var(--text-subtle)]">
                                {relTime}
                              </span>
                            </Tooltip.Trigger>
                            <Tooltip.Portal>
                              <Tooltip.Content
                                side="top"
                                sideOffset={4}
                                className="z-50 rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)]"
                              >
                                {absTime}
                              </Tooltip.Content>
                            </Tooltip.Portal>
                          </Tooltip.Root>
                        ) : (
                          <span className="font-mono text-[11px] text-[var(--text-subtle)]">
                            #{ev.seq}
                          </span>
                        )}
                      </div>

                      <div className="mt-0.5">
                        <SafeMarkdown content={String(ev.data.body ?? "")} />
                      </div>

                      {(mentions.length > 0 || attachments.length > 0) && (
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {mentions.map((mention) => (
                            <span
                              key={mention}
                              className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent)]"
                            >
                              @{memberNameById.get(mention) ?? mention.replace(/^@/, "")}
                            </span>
                          ))}
                          {attachments.map((att) => (
                            <button
                              key={`${att.artifact_id}-${att.version}`}
                              type="button"
                              onClick={() =>
                                void openAttachment(
                                  att.artifact_id,
                                  att.version,
                                  att.filename ?? att.artifact_id,
                                )
                              }
                              className="inline-flex items-center gap-1 rounded border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]"
                            >
                              <Paperclip className="h-3 w-3" />
                              {att.filename ?? att.artifact_id} (v{att.version})
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Composer */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitMessage();
          }}
          className="border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-3"
        >
          <div className="flex items-end gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 focus-within:border-[var(--accent)]">
            <textarea
              rows={1}
              value={messageText}
              onChange={(e) => setMessageText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void submitMessage();
                }
              }}
              placeholder={`Message #${roomName} or press Cmd+K`}
              aria-label="Room message"
              className="max-h-32 min-h-[24px] flex-1 resize-none border-0 bg-transparent p-0 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)] focus:outline-none focus:ring-0"
              style={{ boxShadow: "none" }}
            />
            <button
              type="submit"
              disabled={!messageText.trim()}
              aria-label="Send"
              style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-3 text-[12.5px] font-medium hover:opacity-90 disabled:opacity-40"
            >
              <Send className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Send</span>
            </button>
          </div>
          <div className="mt-1 flex items-center justify-between text-[11px] text-[var(--text-subtle)]">
            <span>Enter to send · Shift+Enter for newline · Use @Name to mention</span>
          </div>
        </form>
      </div>

      {/* Right Context Panel (Collapsible on desktop, tab strip below 1024px) */}
      {showRightPanel && (
        <aside
          aria-label="Room context panel"
          className="flex w-full shrink-0 flex-col border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] lg:w-[320px] lg:border-t-0 lg:border-l xl:w-[400px]"
        >
          <div
            role="tablist"
            aria-label="Context views"
            className="flex items-center border-b border-[var(--border-subtle)] px-2 pt-2"
          >
            {(
              [
                ["tasks", `Tasks (${roomTasks.length})`],
                ["leases", `Leases (${leasesQuery.data?.leases.length ?? 0})`],
                ["memory", "Memory"],
                ["agents", `Agents (${members.length})`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                role="tab"
                type="button"
                aria-selected={rightTab === id}
                onClick={() => setRightTab(id)}
                className={`border-b-2 px-2.5 pb-2 text-[12px] font-medium transition-colors ${
                  rightTab === id
                    ? "border-[var(--accent)] text-[var(--text-primary)]"
                    : "border-transparent text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto p-3">
            {rightTab === "memory" && <MemoryPanel org={orgId} id={roomId} />}
            {rightTab === "tasks" && (
              <div className="space-y-3">
                {roomTasksQuery.isLoading ? (
                  <div className="space-y-2.5">
                    <div className="skeleton h-14 w-full" />
                    <div className="skeleton h-14 w-full" />
                    <div className="skeleton h-14 w-full" />
                  </div>
                ) : roomTasks.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[var(--border-default)] p-4 text-center text-[12px] text-[var(--text-muted)]">
                    No tasks in this room yet.
                  </div>
                ) : (
                  <div className="space-y-4" data-testid="room-mini-kanban">
                    {(
                      [
                        ["Todo", groupedTasks.todo, "var(--accent)"],
                        ["Review", groupedTasks.review, "var(--status-warning)"],
                        ["Done", groupedTasks.done, "var(--status-success)"],
                      ] as const
                    ).map(([sectionLabel, list, tone]) => (
                      <div key={sectionLabel} className="space-y-2">
                        <div className="flex items-center justify-between px-0.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              aria-hidden="true"
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ backgroundColor: tone }}
                            />
                            {sectionLabel}
                          </span>
                          <span className="rounded-full bg-[var(--bg-elevated)] px-1.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                            {list.length}
                          </span>
                        </div>
                        {list.length === 0 && (
                          <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-2 py-4 text-center text-[11px] text-[var(--text-subtle)]">
                            —
                          </div>
                        )}
                        {list.map((task) => {
                          const assigneeName = task.assignee_id
                            ? (memberNameById.get(task.assignee_id) ?? task.assignee_id.slice(0, 8))
                            : "Unassigned";
                          const borderAccent = task.assignee_id
                            ? getAgentColor(task.assignee_id).solidVar
                            : sectionLabel === "Review"
                              ? "var(--status-warning)"
                              : "var(--border-strong)";

                          return (
                            <button
                              key={task.id}
                              type="button"
                              onClick={() => onSelectTask(task.id)}
                              style={{ borderLeftColor: borderAccent }}
                              className="block w-full rounded-lg border border-[var(--border-subtle)] border-l-[3px] bg-[var(--bg-surface)] px-3 py-2.5 text-left transition-colors hover:border-[var(--border-default)] hover:bg-[var(--bg-elevated)]"
                            >
                              <div className="flex items-center gap-1.5 text-[12px] text-[var(--text-muted)]">
                                {task.assignee_id && (
                                  <AgentAvatar
                                    employeeId={task.assignee_id}
                                    name={assigneeName}
                                    size="xs"
                                  />
                                )}
                                <span className="truncate">{assigneeName}</span>
                              </div>
                              <div className="mt-1 line-clamp-2 text-[14px] leading-snug font-semibold text-[var(--text-primary)]">
                                {task.title}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {rightTab === "leases" &&
              (leasesQuery.isError ? (
                <p role="status">Room leases are unavailable for this session.</p>
              ) : (
                <FileLeaseTree
                  leases={leasesQuery.data?.leases ?? []}
                  loading={leasesQuery.isLoading}
                  onSelectTask={onSelectTask}
                />
              ))}

            {rightTab === "agents" && (
              <div className="space-y-2">
                {members.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[var(--border-default)] p-4 text-center">
                    <div className="text-[12.5px] text-[var(--text-muted)]">
                      No agents have joined this room.
                    </div>
                    <button
                      type="button"
                      onClick={onOpenJoin}
                      className="mt-2.5 inline-flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <UserPlus className="h-3.5 w-3.5 text-[var(--accent)]" />
                      Invite agent
                    </button>
                  </div>
                ) : (
                  members.map((member) => {
                    const state = presenceMap.get(member.employee_id) ?? "offline";
                    const isMuted = mutedIds.has(member.employee_id);
                    const leaseCount = leaseCountByEmployee.get(member.employee_id) ?? 0;

                    return (
                      <div
                        key={member.employee_id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <AgentAvatar
                            employeeId={member.employee_id}
                            name={member.display_name}
                            size="sm"
                          />
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span
                                className="h-2 w-2 shrink-0 rounded-full"
                                style={{
                                  backgroundColor:
                                    state === "online"
                                      ? "var(--status-success)"
                                      : "var(--status-idle)",
                                }}
                              />
                              <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                                {member.display_name}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                              <span>
                                {leaseCount} {leaseCount === 1 ? "lease" : "leases"}
                              </span>
                              {isMuted && (
                                <span className="text-[var(--status-warning-fg)]">· muted</span>
                              )}
                            </div>
                          </div>
                        </div>

                        <DropdownMenu.Root>
                          <DropdownMenu.Trigger asChild>
                            <button
                              type="button"
                              aria-label={`Agent actions for ${member.display_name}`}
                              className="inline-flex h-7 w-7 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            >
                              <MoreHorizontal className="h-4 w-4" />
                            </button>
                          </DropdownMenu.Trigger>
                          <DropdownMenu.Portal>
                            <DropdownMenu.Content
                              align="end"
                              sideOffset={4}
                              style={{ boxShadow: "var(--shadow-dropdown)" }}
                              className="z-50 min-w-[155px] rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 text-[12.5px]"
                            >
                              <DropdownMenu.Item
                                disabled={controlMutation.isPending}
                                onSelect={() =>
                                  controlMutation.mutate({
                                    action: isMuted ? "unmute_agent" : "mute_agent",
                                    employeeId: member.employee_id,
                                  })
                                }
                                className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[var(--text-primary)] outline-none hover:bg-[var(--bg-hover)]"
                              >
                                {isMuted ? (
                                  <>
                                    <Volume2 className="h-3.5 w-3.5" />
                                    Unmute agent
                                  </>
                                ) : (
                                  <>
                                    <VolumeX className="h-3.5 w-3.5 text-[var(--status-warning-fg)]" />
                                    Mute agent
                                  </>
                                )}
                              </DropdownMenu.Item>
                              <DropdownMenu.Item
                                disabled={controlMutation.isPending}
                                onSelect={() =>
                                  setKickCandidate({
                                    id: member.employee_id,
                                    name: member.display_name,
                                  })
                                }
                                className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[var(--status-danger-fg)] outline-none hover:bg-[var(--status-danger-bg)]"
                              >
                                <UserMinus className="h-3.5 w-3.5" />
                                Kick from room
                              </DropdownMenu.Item>
                            </DropdownMenu.Content>
                          </DropdownMenu.Portal>
                        </DropdownMenu.Root>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </aside>
      )}

      {/* Kick confirmation dialog */}
      <ConfirmDialog
        open={Boolean(kickCandidate)}
        onOpenChange={(open) => {
          if (!open) setKickCandidate(null);
        }}
        title={`Kick ${kickCandidate?.name ?? "agent"} from #${roomName}?`}
        description="This immediately disconnects the agent from the room timeline and revokes its active room participation. You can invite them back later."
        confirmLabel="Kick agent"
        confirmTone="danger"
        pending={controlMutation.isPending}
        onConfirm={() => {
          if (kickCandidate) {
            controlMutation.mutate({ action: "kick_agent", employeeId: kickCandidate.id });
          }
        }}
      />

      {/* Attachment preview modal */}
      <Dialog.Root
        open={Boolean(preview)}
        onOpenChange={(open) => {
          if (!open) setPreview(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
          <Dialog.Content
            style={{ boxShadow: "var(--shadow-modal)" }}
            className="fixed top-1/2 left-1/2 z-50 flex max-h-[84vh] w-[min(92vw,720px)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <FileCode2 className="h-4 w-4 text-[var(--accent)]" />
                <Dialog.Title className="m-0 truncate text-[15px] font-semibold text-[var(--text-primary)]">
                  {preview?.title}
                </Dialog.Title>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="Close attachment preview"
                  className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </Dialog.Close>
            </div>
            <div className="mt-1 font-mono text-[11.5px] text-[var(--text-muted)]">
              {preview?.contentType}
            </div>
            <pre className="mt-3 flex-1 overflow-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-code)] p-3.5 font-mono text-[12px] leading-5 text-[#e2e8f0]">
              {preview?.text}
            </pre>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
