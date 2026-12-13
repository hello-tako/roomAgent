import {
  Check,
  Copy,
  GitBranch,
  Hash,
  Lock,
  Pause,
  Play,
  Plus,
  Send,
  Terminal,
  UserPlus,
  Workflow,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  applyRoomControl,
  createTask,
  getGraph,
  getRoom,
  issueAgentJoinCode,
  listLeases,
  listRoomEvents,
  listTasks,
  postRoomMessage,
  type LeaseItem,
  type RoomDetailResponse,
  type RoomEvent,
  type TaskListItem,
} from "../api/kumiro";
import {
  AGENT_BRAND_LIST,
  AGENT_BRANDS,
  AgentBadgeAvatar,
  AgentLogo,
  resolveAgentBrandId,
  type AgentBrandId,
} from "../shared/agent-logos";
import { CONSOLE_URL } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import { Badge, EmptyState, Modal, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

function formatTtl(expiresAt: string, nowMs: number): { label: string; urgent: boolean } {
  const sec = Math.max(0, Math.floor((Date.parse(expiresAt) - nowMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return {
    label: `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`,
    urgent: sec > 0 && sec < 180,
  };
}

function eventTone(
  type: string,
): "accent" | "success" | "warning" | "danger" | "violet" | "neutral" {
  if (type.includes("breaker") || type.includes("pause")) return "danger";
  if (type.includes("ci.passed") || type.includes("merged")) return "success";
  if (type.includes("lease")) return "accent";
  if (type.includes("task")) return "violet";
  return "neutral";
}

export function RoomPage() {
  const { roomId: paramRoomId } = useParams();
  const { orgId, rooms, openNewRoomModal } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();
  const navigate = useNavigate();

  const activeRoomId = paramRoomId ?? rooms[0]?.id ?? "";

  const [detail, setDetail] = useState<RoomDetailResponse | null>(null);
  const [events, setEvents] = useState<RoomEvent[]>([]);
  const [tasks, setTasks] = useState<TaskListItem[]>([]);
  const [leases, setLeases] = useState<LeaseItem[]>([]);
  const [graph, setGraph] = useState<{
    nodes: Array<{ id: string; key: string; title: string; state: string }>;
    edges: Array<{ from: string; to: string }>;
  }>({ nodes: [], edges: [] });

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [rightTab, setRightTab] = useState<"tasks" | "dag" | "leases">("tasks");
  const [mobileTab, setMobileTab] = useState<"timeline" | "agents" | "panel">("timeline");
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteAgent, setInviteAgent] = useState<AgentBrandId>("claude");
  const [joinCode, setJoinCode] = useState("");
  const [joinError, setJoinError] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);

  const timelineEndRef = useRef<HTMLDivElement>(null);

  // Redirect /app/rooms to first room when available
  useEffect(() => {
    if (!paramRoomId && rooms[0]) {
      void navigate(`${CONSOLE_URL}/rooms/${rooms[0].id}`, { replace: true });
    }
  }, [navigate, paramRoomId, rooms]);

  // 1-second TTL ticker for leases
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const loadRoom = useCallback(async () => {
    if (!orgId || !activeRoomId) return;
    setLoading(true);
    try {
      const [roomRes, evRes, taskRes, leaseRes] = await Promise.all([
        getRoom(orgId, activeRoomId),
        listRoomEvents(orgId, activeRoomId, 0),
        listTasks(orgId, { roomId: activeRoomId }),
        listLeases(orgId, activeRoomId),
      ]);
      setDetail(roomRes);
      setEvents(evRes.events);
      setTasks(taskRes.items);
      setLeases(leaseRes.leases);
      const root = taskRes.items[0];
      setGraph(
        root
          ? await getGraph(orgId, root.id).catch(() => ({ nodes: [], edges: [] }))
          : { nodes: [], edges: [] },
      );
      document.title = `#${roomRes.room.name} · Kumiro Console`;
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load this room.");
    } finally {
      setLoading(false);
    }
  }, [activeRoomId, orgId]);

  useEffect(() => {
    void loadRoom();
  }, [loadRoom]);

  // Near-real-time timeline: poll for events after the last seen sequence number.
  const lastSeq = events.length ? (events[events.length - 1]?.seq ?? 0) : 0;
  useEffect(() => {
    if (!orgId || !activeRoomId || loading) return;
    let stopped = false;
    const id = window.setInterval(() => {
      if (document.hidden) return;
      void listRoomEvents(orgId, activeRoomId, lastSeq)
        .then((res) => {
          if (stopped || res.events.length === 0) return;
          setEvents((prev) => {
            const seen = new Set(prev.map((e) => e.id));
            return [...prev, ...res.events.filter((e) => !seen.has(e.id))];
          });
        })
        .catch(() => undefined);
    }, 4000);
    return () => {
      stopped = true;
      window.clearInterval(id);
    };
  }, [activeRoomId, orgId, lastSeq, loading]);

  useEffect(() => {
    timelineEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [events.length]);

  const presenceMap = useMemo(() => {
    const map = new Map<string, "online" | "working" | "idle" | "tripped">();
    for (const p of detail?.presence ?? []) {
      const st =
        p.state === "working" || p.state === "online" || p.state === "tripped" ? p.state : "idle";
      map.set(p.employee_id, st);
    }
    return map;
  }, [detail]);

  const handleSend = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = message.trim();
    if (!trimmed || !orgId || !activeRoomId) return;
    setSending(true);
    try {
      if (trimmed.startsWith("/task ")) {
        const title = trimmed.slice(6).trim();
        if (title) {
          await createTask(orgId, {
            title,
            objective: title,
            roomId: activeRoomId,
            assigneeId: detail?.members[0]?.employee_id ?? null,
          });
          const refreshedTasks = await listTasks(orgId, { roomId: activeRoomId });
          setTasks(refreshedTasks.items);
          pushToast({ tone: "success", title: "Task created from slash command" });
        }
      }
      await postRoomMessage(orgId, activeRoomId, trimmed);
      const evRes = await listRoomEvents(orgId, activeRoomId, 0);
      setEvents(evRes.events);
      setMessage("");
    } finally {
      setSending(false);
    }
  };

  const handleTogglePause = async () => {
    if (!detail || !orgId) return;
    const isPaused = detail.room.status === "paused";
    await applyRoomControl(orgId, detail.room.id, isPaused ? "resume" : "pause");
    pushToast({
      tone: isPaused ? "success" : "warning",
      title: isPaused ? "Room resumed" : "Room paused — agents halted",
    });
    await loadRoom();
  };

  const openInviteModal = async () => {
    setInviteOpen(true);
    setJoinCode("");
    setJoinError(null);
    if (!orgId || !detail?.members[0]) {
      setJoinError("Add an agent to this room first (Agents → Issue join code).");
      return;
    }
    try {
      const res = await issueAgentJoinCode(orgId, detail.members[0].employee_id);
      setJoinCode(res.code);
    } catch {
      setJoinError("Could not issue a join code. Check your role and try again.");
    }
  };

  if (!activeRoomId) {
    return (
      <div className="p-6">
        <EmptyState
          title="No rooms yet"
          description="Create your first room to connect MCP agents and coordinate file leases."
          action={
            <button
              type="button"
              onClick={openNewRoomModal}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)]"
            >
              <Plus className="h-4 w-4" />
              New room
            </button>
          }
        />
      </div>
    );
  }

  if (!loading && !detail && loadError) {
    return (
      <div className="p-6">
        <EmptyState
          title="This room could not be loaded"
          description={loadError}
          action={
            <button
              type="button"
              onClick={() => void loadRoom()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)]"
            >
              Retry
            </button>
          }
        />
      </div>
    );
  }

  if (loading || !detail) {
    return (
      <div className="p-6">
        <SkeletonRows rows={6} />
      </div>
    );
  }

  const isPaused = detail.room.status === "paused";
  const inviteSnippet = joinCode
    ? AGENT_BRANDS[inviteAgent].mcpSnippet(joinCode, detail.room.name)
    : (joinError ?? "Issuing a one-time join code…");

  return (
    <div className="flex h-[calc(100vh-3.5rem)] flex-col overflow-hidden">
      {/* Room Sub-header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-4 py-2.5">
        <div className="flex items-center gap-2.5">
          <Hash className="h-4 w-4 text-[var(--k-accent)]" />
          <h1 className="text-[15px] font-semibold text-[var(--k-text)]">{detail.room.name}</h1>
          <Badge tone={isPaused ? "danger" : "success"}>
            {isPaused ? "PAUSED" : "LIVE STREAM"}
          </Badge>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleTogglePause()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
          >
            {isPaused ? (
              <Play className="h-3.5 w-3.5 text-[var(--k-success)]" />
            ) : (
              <Pause className="h-3.5 w-3.5 text-[var(--k-warning)]" />
            )}
            {isPaused ? "Resume room" : "Pause room"}
          </button>
          <button
            type="button"
            onClick={() => void openInviteModal()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)]"
          >
            <UserPlus className="h-3.5 w-3.5" />
            Invite agent
          </button>
        </div>
      </div>

      {/* Mobile Tab Bar (< lg) */}
      <div className="grid grid-cols-3 border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[12.5px] font-medium lg:hidden">
        {(
          [
            ["timeline", "Timeline"],
            ["agents", `${t.console.roomAgents} (${detail.members.length})`],
            ["panel", `Tasks / Leases`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setMobileTab(key)}
            className={`py-2.5 ${
              mobileTab === key
                ? "border-b-2 border-[var(--k-accent)] text-[var(--k-accent)]"
                : "text-[var(--k-text-muted)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* 3-Column Desktop Layout */}
      <div className="grid min-h-0 flex-1 lg:grid-cols-12">
        {/* Left: Agents in Room */}
        <aside
          className={`min-h-0 overflow-y-auto border-r border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 p-3.5 lg:col-span-3 lg:block ${
            mobileTab === "agents" ? "block" : "hidden"
          }`}
        >
          <div className="mb-3 flex items-center justify-between">
            <span className="font-mono text-[11px] tracking-wider text-[var(--k-text-muted)] uppercase">
              {t.console.roomAgents}
            </span>
            <Badge tone="neutral">{detail.members.length}</Badge>
          </div>
          <div className="space-y-2">
            {detail.members.map((m) => {
              const brandId = resolveAgentBrandId(m.display_name);
              const status = presenceMap.get(m.employee_id) ?? "idle";
              return (
                <div
                  key={m.employee_id}
                  onClick={() => setMessage((prev) => `${prev}@${m.display_name} `)}
                  className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-2.5 transition-colors hover:border-[var(--k-accent-border)]"
                >
                  <AgentBadgeAvatar brandId={brandId} size={32} status={status} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-[var(--k-text)]">
                      {m.display_name}
                    </div>
                    <div className="font-mono text-[10.5px] text-[var(--k-text-muted)] uppercase">
                      {status}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </aside>

        {/* Center: Live Timeline + Composer */}
        <section
          className={`flex min-h-0 flex-col lg:col-span-5 lg:flex ${
            mobileTab === "timeline" ? "flex" : "hidden"
          }`}
        >
          <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-4">
            {events.map((ev) => {
              const isAgent = ev.actor_type === "agent";
              const isSystem = ev.actor_type === "system";
              const brandId = resolveAgentBrandId(ev.actor_name ?? ev.actor_id);
              return (
                <div
                  key={ev.id}
                  className={`rounded-2xl border p-3.5 ${
                    isSystem
                      ? "border-[var(--k-border)] bg-[var(--k-bg-elevated)]"
                      : "border-[var(--k-border)] bg-[var(--k-surface)]"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      {isAgent ? (
                        <AgentBadgeAvatar brandId={brandId} size={22} />
                      ) : (
                        <span className="flex h-5 w-5 items-center justify-center rounded-md bg-[var(--k-violet-soft)] font-mono text-[10px] font-semibold text-[var(--k-violet)]">
                          {isSystem ? "SY" : "WO"}
                        </span>
                      )}
                      <span className="min-w-0 text-[13px] font-semibold break-all text-[var(--k-text)]">
                        {ev.actor_name ?? ev.actor_id}
                      </span>
                      <Badge tone={eventTone(ev.type)}>{ev.type}</Badge>
                    </div>
                    <span className="shrink-0 font-mono text-[10.5px] text-[var(--k-text-muted)]">
                      {ev.created_at && !Number.isNaN(Date.parse(ev.created_at))
                        ? new Date(ev.created_at).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                          })
                        : `#${ev.seq}`}
                    </span>
                  </div>
                  {ev.body && (
                    <p className="mt-2 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                      {ev.body}
                    </p>
                  )}
                </div>
              );
            })}
            <div ref={timelineEndRef} />
          </div>

          {/* Composer */}
          <form
            onSubmit={(e) => void handleSend(e)}
            className="border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
          >
            <div className="mb-2 flex flex-wrap gap-1.5">
              {detail.members.slice(0, 3).map((m) => (
                <button
                  key={m.employee_id}
                  type="button"
                  onClick={() => setMessage((prev) => `${prev}@${m.display_name} `)}
                  className="rounded-md border border-[var(--k-border)] bg-[var(--k-surface)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--k-text-muted)] hover:text-[var(--k-accent)]"
                >
                  @{m.display_name.split(" · ")[0]}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setMessage("/task ")}
                className="rounded-md border border-[var(--k-border)] bg-[var(--k-surface)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--k-violet)]"
              >
                /task
              </button>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder={t.console.composerPlaceholder}
                className="min-w-0 flex-1 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
              />
              <button
                type="submit"
                disabled={sending || !message.trim()}
                className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
              >
                <Send className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{t.console.send}</span>
              </button>
            </div>
          </form>
        </section>

        {/* Right: Tasks Kanban / DAG / Leases */}
        <aside
          className={`flex min-h-0 flex-col border-l border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 lg:col-span-4 lg:flex ${
            mobileTab === "panel" ? "flex" : "hidden"
          }`}
        >
          <div className="flex items-center gap-1 border-b border-[var(--k-border)] p-2">
            {(
              [
                ["tasks", `${t.console.roomTasks} (${tasks.length})`],
                ["dag", "DAG"],
                ["leases", `${t.console.roomLeases} (${leases.length})`],
              ] as const
            ).map(([tabKey, label]) => (
              <button
                key={tabKey}
                type="button"
                onClick={() => setRightTab(tabKey)}
                className={`flex-1 rounded-lg py-1.5 text-[12px] font-medium ${
                  rightTab === tabKey
                    ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                    : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-3.5">
            {rightTab === "tasks" && (
              <div className="space-y-2.5">
                {tasks.length === 0 ? (
                  <EmptyState
                    title="No tasks in this room"
                    description="Type /task in the composer or create a task in the Tasks tab."
                  />
                ) : (
                  tasks.map((task) => (
                    <div
                      key={task.id}
                      onClick={() => void navigate(`${CONSOLE_URL}/tasks`)}
                      className="cursor-pointer rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 hover:border-[var(--k-accent-border)]"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                          {task.id}
                        </span>
                        <Badge
                          tone={
                            task.state === "COMPLETED"
                              ? "success"
                              : task.state === "AWAITING_APPROVAL"
                                ? "warning"
                                : task.state === "IN_PROGRESS"
                                  ? "accent"
                                  : "neutral"
                          }
                        >
                          {task.state}
                        </Badge>
                      </div>
                      <div className="mt-1.5 text-[13px] font-medium text-[var(--k-text)]">
                        {task.title}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {rightTab === "dag" && (
              <div className="space-y-3">
                <div className="flex items-center gap-2 text-[12px] text-[var(--k-text-muted)]">
                  <Workflow className="h-4 w-4 text-[var(--k-violet)]" />
                  Live dependency graph ({graph.nodes.length} nodes · {graph.edges.length} edges)
                </div>
                <div className="space-y-2">
                  {graph.nodes.map((node) => {
                    const deps = graph.edges.filter((e) => e.to === node.id).map((e) => e.from);
                    return (
                      <div
                        key={node.id}
                        className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-mono text-[11.5px] font-semibold text-[var(--k-accent)]">
                            {node.key}
                          </span>
                          <Badge tone={node.state === "COMPLETED" ? "success" : "violet"}>
                            {node.state}
                          </Badge>
                        </div>
                        <div className="mt-1 text-[12.5px] text-[var(--k-text)]">{node.title}</div>
                        {deps.length > 0 && (
                          <div className="mt-2 font-mono text-[10.5px] text-[var(--k-text-muted)]">
                            Depends on: {deps.join(", ")}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {rightTab === "leases" && (
              <div className="space-y-2.5">
                {leases.length === 0 ? (
                  <EmptyState
                    title="No active file leases"
                    description="When an agent locks files for editing, TTL leases appear here in real time."
                  />
                ) : (
                  leases.map((lease) => {
                    const ttl = formatTtl(lease.expires_at, nowMs);
                    const brand = resolveAgentBrandId(lease.employee_name);
                    return (
                      <div
                        key={lease.lease_id}
                        className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <AgentBadgeAvatar brandId={brand} size={24} status="working" />
                            <span className="text-[12.5px] font-semibold text-[var(--k-text)]">
                              {lease.employee_name}
                            </span>
                          </div>
                          <span
                            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[11px] font-semibold ${
                              ttl.urgent
                                ? "bg-[var(--k-warning-soft)] text-[var(--k-warning)]"
                                : "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                            }`}
                          >
                            <Lock className="h-3 w-3" />
                            {ttl.label}
                          </span>
                        </div>
                        <div className="mt-2 flex items-center gap-1.5 font-mono text-[11px] text-[var(--k-text-muted)]">
                          <GitBranch className="h-3 w-3" />
                          {lease.repo} · {lease.task_id}
                        </div>
                        <div className="mt-2 space-y-1">
                          {lease.paths.map((p) => (
                            <div
                              key={p}
                              className="truncate rounded-lg bg-[var(--k-bg-elevated)] px-2.5 py-1 font-mono text-[11px] text-[var(--k-text-secondary)]"
                            >
                              {p}
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* Invite Agent Modal */}
      <Modal
        open={inviteOpen}
        onClose={() => setInviteOpen(false)}
        title={`Invite an agent to #${detail.room.name}`}
        subtitle="Pick your MCP tool and run this short-lived join command."
        maxWidth="max-w-xl"
      >
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {AGENT_BRAND_LIST.slice(0, 4).map((a) => (
            <button
              key={a.id}
              type="button"
              onClick={() => setInviteAgent(a.id)}
              className={`flex flex-col items-center gap-1.5 rounded-xl border p-3 text-center ${
                inviteAgent === a.id
                  ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)] text-[var(--k-text)]"
                  : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]"
              }`}
            >
              <span style={{ color: a.accent }}>
                <AgentLogo id={a.id} size={20} />
              </span>
              <span className="text-[12px] font-medium">{a.name}</span>
            </button>
          ))}
        </div>

        <div className="mt-4 rounded-xl border border-[var(--k-border-strong)] bg-[#05060a] p-4">
          <div className="mb-2 flex items-center justify-between">
            <span className="flex items-center gap-1.5 font-mono text-[11px] text-[var(--k-text-muted)]">
              <Terminal className="h-3.5 w-3.5 text-[var(--k-accent)]" />
              Code: <strong className="text-[var(--k-accent)]">{joinCode}</strong>
            </span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(inviteSnippet);
                setCopiedInvite(true);
                window.setTimeout(() => setCopiedInvite(false), 1500);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border)] px-2.5 py-1 font-mono text-[11px] text-[var(--k-text-secondary)]"
            >
              {copiedInvite ? (
                <Check className="h-3 w-3 text-[var(--k-success)]" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              {copiedInvite ? "Copied" : "Copy"}
            </button>
          </div>
          <pre className="m-0 overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--k-accent)]">
            <code>{inviteSnippet}</code>
          </pre>
        </div>
      </Modal>
    </div>
  );
}
