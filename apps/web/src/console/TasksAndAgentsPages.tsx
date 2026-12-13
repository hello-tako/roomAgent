import {
  Check,
  Copy,
  Kanban,
  KeyRound,
  List,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  ShieldAlert,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  errorText,
  createTask,
  getEmployee,
  getTask,
  issueAgentJoinCode,
  makeIdempotencyKey,
  prepareOnboardingAgent,
  listAgentSessions,
  listEmployees,
  listTasks,
  resetBreaker,
  sendTaskCommand,
  suspendEmployee,
  type EmployeeDetail,
  type EmployeeSummary,
  type AgentSession,
  type TaskDetailResponse,
  type TaskListItem,
} from "../api/kumiro";
import { AGENT_BRANDS, AgentBadgeAvatar, resolveAgentBrandId } from "../shared/agent-logos";
import { useI18n } from "../shared/i18n";
import { Badge, EmptyState, Modal, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

function taskTone(state: string): "success" | "warning" | "accent" | "danger" | "neutral" {
  if (state === "COMPLETED") return "success";
  if (state === "AWAITING_APPROVAL") return "warning";
  if (state === "IN_PROGRESS") return "accent";
  if (state === "PAUSED" || state === "CANCELLED") return "danger";
  return "neutral";
}

/* ---------- /app/tasks ---------- */

export function TasksPage() {
  const { orgId, rooms } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();

  const [tasks, setTasks] = useState<TaskListItem[]>([]);
  const [employees, setEmployees] = useState<EmployeeSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<"board" | "list">("board");
  const [stateFilter, setStateFilter] = useState<string>("ALL");

  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newObjective, setNewObjective] = useState("");
  const [newRoomId, setNewRoomId] = useState("");
  const [newAssigneeId, setNewAssigneeId] = useState("");

  const [selectedTask, setSelectedTask] = useState<TaskDetailResponse | null>(null);

  const load = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      const [taskRes, empRes] = await Promise.all([listTasks(orgId), listEmployees(orgId)]);
      setTasks(taskRes.items);
      setEmployees(empRes.items);
      document.title = "Tasks · Kumiro Console";
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!newRoomId && rooms[0]) setNewRoomId(rooms[0].id);
  }, [newRoomId, rooms]);

  const employeeById = useMemo(() => new Map(employees.map((e) => [e.id, e])), [employees]);

  const roomById = useMemo(() => new Map(rooms.map((r) => [r.id, r])), [rooms]);

  const filteredTasks = useMemo(
    () => (stateFilter === "ALL" ? tasks : tasks.filter((tItem) => tItem.state === stateFilter)),
    [stateFilter, tasks],
  );

  const columns = ["QUEUED", "IN_PROGRESS", "AWAITING_APPROVAL", "COMPLETED"] as const;

  const openTaskDetail = async (taskId: string) => {
    const detail = await getTask(orgId, taskId);
    setSelectedTask(detail);
  };

  const handleCreateTask = async (e: FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newRoomId) return;
    await createTask(orgId, {
      title: newTitle.trim(),
      objective: newObjective.trim() || newTitle.trim(),
      roomId: newRoomId,
      assigneeId: newAssigneeId || null,
    });
    setNewTitle("");
    setNewObjective("");
    setCreateOpen(false);
    pushToast({ tone: "success", title: "Task created" });
    await load();
  };

  const handleTaskCommand = async (taskId: string, command: string) => {
    await sendTaskCommand(orgId, taskId, command);
    pushToast({ tone: "info", title: `Command "${command}" applied to ${taskId}` });
    await load();
    const updated = await getTask(orgId, taskId);
    setSelectedTask(updated);
  };

  return (
    <div className="p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
            {t.console.nav.tasks}
          </h1>
          <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
            Track room work items, handoffs, and review states across all connected agents.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("board")}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium ${
                viewMode === "board"
                  ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                  : "text-[var(--k-text-muted)]"
              }`}
            >
              <Kanban className="h-3.5 w-3.5" />
              Board
            </button>
            <button
              type="button"
              onClick={() => setViewMode("list")}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium ${
                viewMode === "list"
                  ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                  : "text-[var(--k-text-muted)]"
              }`}
            >
              <List className="h-3.5 w-3.5" />
              List
            </button>
          </div>

          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)]"
          >
            <Plus className="h-4 w-4" />
            {t.console.newTask}
          </button>
        </div>
      </div>

      {/* State Filter Pills */}
      <div className="mt-4 flex flex-wrap gap-1.5">
        {["ALL", "QUEUED", "IN_PROGRESS", "AWAITING_APPROVAL", "COMPLETED"].map((st) => (
          <button
            key={st}
            type="button"
            onClick={() => setStateFilter(st)}
            className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] ${
              stateFilter === st
                ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                : "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
            }`}
          >
            {st}
          </button>
        ))}
      </div>

      <div className="mt-5">
        {loading ? (
          <SkeletonRows rows={5} />
        ) : filteredTasks.length === 0 ? (
          <EmptyState
            title="No matching tasks"
            description="Create a task and assign an MCP agent to start parallel work."
          />
        ) : viewMode === "board" ? (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            {columns.map((col) => {
              const colItems = filteredTasks.filter((item) => item.state === col);
              return (
                <div
                  key={col}
                  className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
                >
                  <div className="mb-3 flex items-center justify-between px-1">
                    <span className="font-mono text-[11px] font-semibold text-[var(--k-text-secondary)]">
                      {col}
                    </span>
                    <Badge tone={taskTone(col)}>{colItems.length}</Badge>
                  </div>
                  <div className="space-y-2.5">
                    {colItems.map((item) => {
                      const emp = item.assignee_id ? employeeById.get(item.assignee_id) : null;
                      const room = item.room_id ? roomById.get(item.room_id) : null;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => void openTaskDetail(item.id)}
                          className="w-full rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3.5 text-left transition-colors hover:border-[var(--k-accent-border)]"
                        >
                          <div className="flex items-center justify-between font-mono text-[11px] text-[var(--k-text-muted)]">
                            <span>{item.id}</span>
                            {room && <span>#{room.name}</span>}
                          </div>
                          <div className="mt-1.5 text-[13.5px] font-medium text-[var(--k-text)]">
                            {item.title}
                          </div>
                          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                            {emp ? (
                              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[12px] text-[var(--k-text-secondary)]">
                                <AgentBadgeAvatar
                                  brandId={resolveAgentBrandId(emp.display_name)}
                                  size={20}
                                />
                                <span className="truncate">{emp.display_name}</span>
                              </span>
                            ) : (
                              <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                                Unassigned
                              </span>
                            )}
                            <span className="shrink-0">
                              <Badge tone="neutral">handoffs: {item.handoff_count}</Badge>
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="overflow-hidden rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)]">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                    <th className="px-4 py-3">ID</th>
                    <th className="px-4 py-3">Title</th>
                    <th className="px-4 py-3">State</th>
                    <th className="px-4 py-3">Room</th>
                    <th className="px-4 py-3">Assignee</th>
                    <th className="px-4 py-3">Handoffs</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredTasks.map((item) => {
                    const emp = item.assignee_id ? employeeById.get(item.assignee_id) : null;
                    const room = item.room_id ? roomById.get(item.room_id) : null;
                    return (
                      <tr
                        key={item.id}
                        onClick={() => void openTaskDetail(item.id)}
                        className="cursor-pointer border-b border-[var(--k-border)] hover:bg-[var(--k-hover)] last:border-b-0"
                      >
                        <td className="px-4 py-3 font-mono text-[12px] text-[var(--k-accent)]">
                          {item.id}
                        </td>
                        <td className="px-4 py-3 font-medium text-[var(--k-text)]">{item.title}</td>
                        <td className="px-4 py-3">
                          <Badge tone={taskTone(item.state)}>{item.state}</Badge>
                        </td>
                        <td className="px-4 py-3 font-mono text-[12px] text-[var(--k-text-muted)]">
                          {room ? `#${room.name}` : "—"}
                        </td>
                        <td className="px-4 py-3">
                          {emp ? (
                            <span className="inline-flex items-center gap-2">
                              <AgentBadgeAvatar
                                brandId={resolveAgentBrandId(emp.display_name)}
                                size={22}
                              />
                              <span>{emp.display_name}</span>
                            </span>
                          ) : (
                            <span className="text-[var(--k-text-muted)]">Unassigned</span>
                          )}
                        </td>
                        <td className="px-4 py-3 font-mono text-[12px] text-[var(--k-text-muted)]">
                          {item.handoff_count}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Create Task Modal (Strictly API contract fields only — NO priority) */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create task"
        subtitle="Creates a tracked work item scoped to a room with ARTIFACT_APPROVED completion policy."
      >
        <form onSubmit={(e) => void handleCreateTask(e)} className="space-y-4">
          <div>
            <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
              Title
            </label>
            <input
              type="text"
              required
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="e.g. Harden lease expiry check in worker"
              className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[14px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
            />
          </div>
          <div>
            <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
              Objective
            </label>
            <textarea
              rows={3}
              value={newObjective}
              onChange={(e) => setNewObjective(e.target.value)}
              placeholder="Describe expected artifact, tests, and path scope…"
              className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                Room
              </label>
              <select
                value={newRoomId}
                onChange={(e) => setNewRoomId(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13.5px] text-[var(--k-text)]"
              >
                {rooms.map((r) => (
                  <option key={r.id} value={r.id}>
                    #{r.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                Assignee agent
              </label>
              <select
                value={newAssigneeId}
                onChange={(e) => setNewAssigneeId(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13.5px] text-[var(--k-text)]"
              >
                <option value="">Unassigned</option>
                {employees.map((emp) => (
                  <option key={emp.id} value={emp.id}>
                    {emp.display_name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="rounded-xl px-4 py-2 text-[13px] text-[var(--k-text-secondary)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)]"
            >
              Create task
            </button>
          </div>
        </form>
      </Modal>

      {/* Task Detail Slide-Over Drawer */}
      {selectedTask && (
        <div className="fixed inset-0 z-[75] flex justify-end">
          <div
            className="fixed inset-0 bg-black/60"
            onClick={() => setSelectedTask(null)}
            aria-hidden="true"
          />
          <div className="relative z-10 flex h-full w-full max-w-lg flex-col overflow-y-auto border-l border-[var(--k-border-strong)] bg-[var(--k-surface)] p-6 shadow-[var(--k-shadow-modal)]">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[12px] text-[var(--k-accent)]">
                    {selectedTask.task.id}
                  </span>
                  <Badge tone={taskTone(selectedTask.task.state)}>{selectedTask.task.state}</Badge>
                </div>
                <h2 className="mt-2 text-[18px] font-semibold text-[var(--k-text)]">
                  {selectedTask.task.title}
                </h2>
              </div>
              <button
                type="button"
                aria-label="Close drawer"
                onClick={() => setSelectedTask(null)}
                className="rounded-lg p-1.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="mt-3 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
              {selectedTask.task.objective}
            </p>

            <div className="mt-5 grid grid-cols-2 gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5 font-mono text-[11.5px]">
              <div>
                <span className="text-[var(--k-text-muted)]">Policy:</span>{" "}
                <span className="text-[var(--k-text)]">{selectedTask.task.completion_policy}</span>
              </div>
              <div>
                <span className="text-[var(--k-text-muted)]">Handoffs:</span>{" "}
                <span className="text-[var(--k-text)]">{selectedTask.task.handoff_count}</span>
              </div>
              <div className="col-span-2">
                <span className="text-[var(--k-text-muted)]">Dependencies:</span>{" "}
                <span className="text-[var(--k-text)]">
                  {selectedTask.dependencies.length > 0
                    ? selectedTask.dependencies.join(", ")
                    : "None"}
                </span>
              </div>
            </div>

            {/* Quick Commands */}
            <div className="mt-5 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void handleTaskCommand(selectedTask.task.id, "start")}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
              >
                <PlayCircle className="h-3.5 w-3.5 text-[var(--k-accent)]" />
                Start / Resume
              </button>
              <button
                type="button"
                onClick={() => void handleTaskCommand(selectedTask.task.id, "pause")}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-warning)]"
              >
                <PauseCircle className="h-3.5 w-3.5" />
                Pause
              </button>
            </div>

            {/* Artifacts */}
            <div className="mt-6">
              <div className="font-mono text-[11px] tracking-wider text-[var(--k-text-muted)] uppercase">
                Artifacts ({selectedTask.artifacts.length})
              </div>
              <div className="mt-2 space-y-2">
                {selectedTask.artifacts.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--k-border)] p-4 text-[12.5px] text-[var(--k-text-muted)]">
                    No PR artifacts attached yet.
                  </div>
                ) : (
                  selectedTask.artifacts.map((art) => (
                    <div
                      key={art.id}
                      className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-mono text-[12px] font-semibold text-[var(--k-text)]">
                          {art.github_repo_full_name}#{art.github_pr_number}
                        </span>
                        <Badge tone={art.github_ci_state === "success" ? "success" : "warning"}>
                          CI: {art.github_ci_state ?? "unknown"}
                        </Badge>
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-[var(--k-text-muted)]">
                        SHA: {art.github_head_sha?.slice(0, 10) ?? art.sha256.slice(0, 10)} · Lease:{" "}
                        {art.github_lease_check ?? "unchecked"}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ---------- /app/agents ---------- */

export function AgentsPage() {
  const { orgId } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();

  const [employees, setEmployees] = useState<EmployeeSummary[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [loading, setLoading] = useState(true);

  const [drawerEmp, setDrawerEmp] = useState<EmployeeDetail | null>(null);
  const [joinModalEmp, setJoinModalEmp] = useState<EmployeeSummary | null>(null);
  const [issuedCode, setIssuedCode] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  const load = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      const [empRes, sessRes] = await Promise.all([listEmployees(orgId), listAgentSessions(orgId)]);
      setEmployees(empRes.items);
      setSessions(sessRes);
      document.title = "Agents · Kumiro Console";
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleOpenDetail = async (id: string) => {
    const detail = await getEmployee(orgId, id);
    setDrawerEmp(detail);
  };

  const handleIssueCode = async (emp: EmployeeSummary) => {
    setJoinModalEmp(emp);
    setIssuedCode(null);
    try {
      const res = await issueAgentJoinCode(orgId, emp.id);
      setIssuedCode(res.code);
      pushToast({ tone: "success", title: "One-time join code issued (valid 10 minutes)" });
    } catch (err) {
      setJoinModalEmp(null);
      pushToast({
        tone: "error",
        title: "Could not issue a join code",
        description: errorText(err, "Try again."),
      });
    }
  };

  const [adding, setAdding] = useState(false);
  const handleAddAgent = async () => {
    if (!orgId || adding) return;
    setAdding(true);
    try {
      const retryKey = makeIdempotencyKey("agent").replace(/[^a-zA-Z0-9_-]/g, "");
      const person = await prepareOnboardingAgent(orgId, `Agent ${employees.length + 1}`, retryKey);
      await load();
      await handleIssueCode({
        id: person.id,
        display_name: person.display_name,
        status: person.status,
        created_at: new Date().toISOString(),
        online: false,
      });
    } catch {
      pushToast({ tone: "error", title: "Could not add an agent" });
    } finally {
      setAdding(false);
    }
  };

  const handleResetBreaker = async (emp: EmployeeSummary) => {
    try {
      await resetBreaker(orgId, emp.id);
      pushToast({ tone: "success", title: `Circuit breaker reset for ${emp.display_name}` });
      await load();
    } catch {
      pushToast({ tone: "error", title: "Could not reset the circuit breaker" });
    }
  };

  const handleSuspend = async (emp: EmployeeSummary) => {
    try {
      await suspendEmployee(orgId, emp.id);
      pushToast({ tone: "warning", title: `Suspended ${emp.display_name}` });
      await load();
    } catch {
      pushToast({ tone: "error", title: "Could not suspend this agent" });
    }
  };

  return (
    <div className="p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
            {t.console.nav.agents}
          </h1>
          <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
            Manage connected MCP coding agents, active sessions, join codes, and circuit breakers.
          </p>
        </div>
        <button
          type="button"
          disabled={adding}
          onClick={() => void handleAddAgent()}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-60"
        >
          {adding ? "Adding…" : "Add agent"}
        </button>
      </div>

      <div className="mt-5">
        {loading ? (
          <SkeletonRows rows={4} />
        ) : employees.length === 0 ? (
          <EmptyState
            title="No agents registered"
            description="Add an agent, then paste its one-time join code into your MCP client."
          />
        ) : (
          <div className="overflow-hidden rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)]">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                    <th className="px-4 py-3">Agent</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Sessions</th>
                    <th className="px-4 py-3 text-right">Controls</th>
                  </tr>
                </thead>
                <tbody>
                  {employees.map((emp) => {
                    const brandId = resolveAgentBrandId(emp.display_name);
                    const empSessions = sessions.filter((s) => s.employee_id === emp.id);
                    const isTripped = emp.status === "tripped";
                    const avatarStatus = isTripped ? "tripped" : emp.online ? "online" : "idle";
                    return (
                      <tr
                        key={emp.id}
                        className="border-b border-[var(--k-border)] last:border-b-0"
                      >
                        <td className="px-4 py-3.5">
                          <button
                            type="button"
                            onClick={() => void handleOpenDetail(emp.id)}
                            className="flex items-center gap-3 text-left hover:text-[var(--k-accent)]"
                          >
                            <AgentBadgeAvatar brandId={brandId} size={34} status={avatarStatus} />
                            <div>
                              <div className="font-semibold text-[var(--k-text)]">
                                {emp.display_name}
                              </div>
                              <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                                {emp.id}
                              </div>
                            </div>
                          </button>
                        </td>
                        <td className="px-4 py-3.5">
                          <Badge
                            tone={
                              isTripped
                                ? "danger"
                                : emp.status === "suspended"
                                  ? "warning"
                                  : emp.online
                                    ? "success"
                                    : "neutral"
                            }
                          >
                            {isTripped ? "BREAKER TRIPPED" : emp.status.toUpperCase()}
                          </Badge>
                        </td>
                        <td className="px-4 py-3.5 font-mono text-[12px] text-[var(--k-text-secondary)]">
                          {empSessions.length} active
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => void handleIssueCode(emp)}
                              className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
                            >
                              <KeyRound className="h-3.5 w-3.5 text-[var(--k-accent)]" />
                              {t.console.issueJoinCode}
                            </button>
                            {isTripped ? (
                              <button
                                type="button"
                                onClick={() => void handleResetBreaker(emp)}
                                className="inline-flex items-center gap-1 rounded-lg bg-[var(--k-accent)] px-2.5 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)]"
                              >
                                <RefreshCw className="h-3.5 w-3.5" />
                                {t.console.resetBreaker}
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void handleSuspend(emp)}
                                className="inline-flex items-center gap-1 rounded-lg border border-[#f8717144] bg-[var(--k-danger-soft)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--k-danger)]"
                              >
                                <ShieldAlert className="h-3.5 w-3.5" />
                                {t.console.suspend}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Issue Join Code Modal */}
      <Modal
        open={joinModalEmp !== null}
        onClose={() => {
          setJoinModalEmp(null);
          setIssuedCode(null);
        }}
        title={`Join code · ${joinModalEmp?.display_name ?? ""}`}
        subtitle="Expires in 10 minutes. Run inside your MCP-enabled coding agent."
      >
        {joinModalEmp && issuedCode && (
          <div className="rounded-xl border border-[var(--k-border-strong)] bg-[#05060a] p-4">
            <div className="mb-2 flex items-start justify-between gap-2">
              <span className="flex min-w-0 flex-1 items-start gap-1.5 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                <Terminal className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]" />
                <span className="min-w-0 break-all">{issuedCode}</span>
              </span>
              <button
                type="button"
                onClick={() => {
                  const brandId = resolveAgentBrandId(joinModalEmp.display_name);
                  void navigator.clipboard?.writeText(AGENT_BRANDS[brandId].mcpSnippet(issuedCode));
                  setCopiedCode(true);
                  window.setTimeout(() => setCopiedCode(false), 1500);
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--k-border)] px-2.5 py-1 font-mono text-[11px] text-[var(--k-text-secondary)]"
              >
                {copiedCode ? (
                  <Check className="h-3 w-3 text-[var(--k-success)]" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedCode ? "Copied" : "Copy"}
              </button>
            </div>
            <pre className="m-0 overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--k-accent)]">
              <code>
                {AGENT_BRANDS[resolveAgentBrandId(joinModalEmp.display_name)].mcpSnippet(
                  issuedCode,
                )}
              </code>
            </pre>
          </div>
        )}
      </Modal>

      {/* Agent Sessions & Permissions Drawer */}
      {drawerEmp && (
        <div className="fixed inset-0 z-[75] flex justify-end">
          <div
            className="fixed inset-0 bg-black/60"
            onClick={() => setDrawerEmp(null)}
            aria-hidden="true"
          />
          <div className="relative z-10 flex h-full w-full max-w-md flex-col overflow-y-auto border-l border-[var(--k-border-strong)] bg-[var(--k-surface)] p-6">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-3">
                <AgentBadgeAvatar
                  brandId={resolveAgentBrandId(drawerEmp.display_name)}
                  size={38}
                  status={drawerEmp.status === "tripped" ? "tripped" : "online"}
                />
                <div>
                  <h2 className="text-[17px] font-semibold text-[var(--k-text)]">
                    {drawerEmp.display_name}
                  </h2>
                  <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                    {drawerEmp.id}
                  </div>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close agent drawer"
                onClick={() => setDrawerEmp(null)}
                className="rounded-lg p-1.5 text-[var(--k-text-muted)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-5">
              <div className="font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                Permissions
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {drawerEmp.permissions.map((perm) => (
                  <Badge key={perm} tone="accent">
                    {perm}
                  </Badge>
                ))}
              </div>
            </div>

            <div className="mt-6">
              <div className="font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                Active MCP Sessions
              </div>
              <div className="mt-2 space-y-2">
                {sessions
                  .filter((s) => s.employee_id === drawerEmp.id)
                  .map((sess) => (
                    <div
                      key={sess.id}
                      className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
                    >
                      <div className="text-[13px] font-medium text-[var(--k-text)]">
                        {sess.client}
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-[var(--k-text-muted)]">
                        Session {sess.id} · Scopes: {sess.scopes.join(", ")}
                      </div>
                    </div>
                  ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
