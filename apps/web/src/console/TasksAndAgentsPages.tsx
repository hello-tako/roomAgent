import {
  ArrowUpRight,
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
import {
  AGENT_BRANDS,
  AgentBadgeAvatar,
  AgentLogo,
  resolveAgentBrandId,
} from "../shared/agent-logos";
import {
  DeterministicLeaseIcon,
  FinOpsBreakerIcon,
  OrchestratorNodeIcon,
  ProtocolMcpIcon,
  SequenceStreamIcon,
} from "../shared/kumiro-icons";
import { useI18n } from "../shared/i18n";
import { ConfirmDialog } from "../../../../packages/ui/src/ConfirmDialog";
import { Badge, EmptyState, Modal, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";
import { TaskBoard, boardCommands } from "../shared/TaskBoard";
import { TASK_STATES } from "../../../../packages/domain/src/task-machine";

function taskTone(state: string): "success" | "warning" | "accent" | "danger" | "neutral" {
  if (state === "COMPLETED") return "success";
  if (state === "AWAITING_APPROVAL") return "warning";
  if (state === "IN_PROGRESS") return "accent";
  if (state === "PAUSED" || state === "CANCELLED" || state === "BLOCKED") return "danger";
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

  const stateCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of tasks) {
      counts.set(item.state, (counts.get(item.state) ?? 0) + 1);
    }
    return counts;
  }, [tasks]);

  return (
    <div className="space-y-5 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex min-w-0 items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <SequenceStreamIcon size={20} />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
                {t.console.nav.tasks}
              </h1>
              <Badge tone="accent">{tasks.length} total</Badge>
            </div>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
              Track room work items, handoffs, and review states across all connected agents.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-[12px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1">
            <button
              type="button"
              onClick={() => setViewMode("board")}
              className={`inline-flex items-center gap-1.5 rounded-[9px] px-3 py-1.5 text-[12px] font-medium transition-all duration-[var(--k-motion-fast)] ${
                viewMode === "board"
                  ? "border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                  : "border border-transparent text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
              }`}
            >
              <Kanban className="h-3.5 w-3.5" />
              Board
            </button>
            <button
              type="button"
              onClick={() => setViewMode("list")}
              className={`inline-flex items-center gap-1.5 rounded-[9px] px-3 py-1.5 text-[12px] font-medium transition-all duration-[var(--k-motion-fast)] ${
                viewMode === "list"
                  ? "border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                  : "border border-transparent text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
              }`}
            >
              <List className="h-3.5 w-3.5" />
              List
            </button>
          </div>

          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
          >
            <Plus className="h-4 w-4" />
            {t.console.newTask}
          </button>
        </div>
      </div>

      {/* State Filter Pills */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-surface)] p-2 shadow-[var(--k-shadow-xs)]">
        {["ALL", ...TASK_STATES].map((st) => {
          const count = st === "ALL" ? tasks.length : (stateCounts.get(st) ?? 0);
          return (
            <button
              key={st}
              type="button"
              onClick={() => setStateFilter(st)}
              className={`inline-flex items-center gap-1.5 rounded-[9px] border px-2.5 py-1 font-mono text-[11px] font-medium transition-colors ${
                stateFilter === st
                  ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                  : "border-transparent bg-transparent text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              }`}
            >
              <span>{st}</span>
              <span className="rounded-full bg-[var(--k-bg-elevated)] px-1.5 py-0.25 text-[10px] text-[var(--k-text-secondary)]">
                {count}
              </span>
            </button>
          );
        })}
      </div>

      <div>
        {loading ? (
          <SkeletonRows rows={5} />
        ) : filteredTasks.length === 0 ? (
          <EmptyState
            title="No matching tasks"
            description="Create a task and assign an MCP agent to start parallel work."
          />
        ) : viewMode === "board" ? (
          <TaskBoard
            tasks={filteredTasks.map((task) => ({
              id: task.id,
              title: task.title,
              status: task.state,
              blocked_by: [],
            }))}
            move={async (task, status) => {
              const result = await sendTaskCommand(orgId, task.id, boardCommands[status]!);
              await load();
              return result.state;
            }}
          />
        ) : (
          <div className="overflow-hidden rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]">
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
                        className="cursor-pointer border-b border-[var(--k-border)] transition-colors hover:bg-[var(--k-hover)] last:border-b-0"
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
            className="fixed inset-0 bg-[var(--k-backdrop)]"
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
              <div className="flex items-center gap-1.5 font-mono text-[11px] tracking-wider text-[var(--k-text-muted)] uppercase">
                <DeterministicLeaseIcon size={14} className="text-[var(--k-accent)]" />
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
                      <div className="flex flex-wrap items-center justify-between gap-2">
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
  const [suspendTarget, setSuspendTarget] = useState<EmployeeSummary | null>(null);
  const [suspendBusy, setSuspendBusy] = useState(false);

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
    setSuspendBusy(true);
    try {
      await suspendEmployee(orgId, emp.id);
      pushToast({ tone: "warning", title: `Suspended ${emp.display_name}` });
      await load();
    } catch {
      pushToast({ tone: "error", title: "Could not suspend this agent" });
    } finally {
      setSuspendBusy(false);
    }
  };

  const onlineCount = employees.filter((e) => e.online).length;
  const trippedCount = employees.filter((e) => e.status === "tripped").length;
  const drawerSummary = drawerEmp ? employees.find((e) => e.id === drawerEmp.id) : undefined;
  const drawerHasActiveSession = drawerEmp
    ? sessions.some((s) => s.employee_id === drawerEmp.id)
    : false;
  const drawerAvatarStatus: "tripped" | "online" | "offline" =
    drawerEmp?.status === "tripped"
      ? "tripped"
      : drawerEmp?.status === "suspended"
        ? "offline"
        : drawerHasActiveSession || drawerSummary?.online
          ? "online"
          : "offline";
  const cursorDeepLink = AGENT_BRANDS.cursor.oneClickDeepLink?.();
  const vscodeDeepLink = AGENT_BRANDS.copilot.oneClickDeepLink?.();

  return (
    <div className="space-y-5 p-4 sm:p-6">
      {/* V9 Precision Optical Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex min-w-0 items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <OrchestratorNodeIcon size={20} />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
                {t.console.nav.agents}
              </h1>
              <Badge tone="success">{onlineCount} online</Badge>
              {trippedCount > 0 && <Badge tone="danger">{trippedCount} tripped</Badge>}
            </div>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
              Manage connected MCP coding agents, active sessions, join codes, and circuit breakers.
            </p>
          </div>
        </div>
        <button
          type="button"
          disabled={adding}
          onClick={() => void handleAddAgent()}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
        >
          <Plus className="h-4 w-4" />
          {adding ? "Adding…" : "Add agent"}
        </button>
      </div>

      {/* 1-Click IDE MCP Deep-Link Pills */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <ProtocolMcpIcon size={18} className="shrink-0 text-[var(--k-accent)]" />
          <div className="min-w-0">
            <div className="text-[12.5px] font-semibold text-[var(--k-text)]">
              1-Click IDE MCP Install
            </div>
            <div className="text-[11.5px] text-[var(--k-text-muted)]">
              Install the Kumiro Streamable HTTP server directly into Cursor or VS Code.
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {cursorDeepLink && (
            <a
              href={cursorDeepLink}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-accent-border)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent)] shadow-[var(--k-shadow-xs)] transition-all hover:bg-[var(--k-accent-soft)]"
            >
              <AgentLogo id="cursor" size={14} />
              <span>Install in Cursor</span>
              <ArrowUpRight className="h-3.5 w-3.5" />
            </a>
          )}
          {vscodeDeepLink && (
            <a
              href={vscodeDeepLink}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-all hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
            >
              <AgentLogo id="copilot" size={14} />
              <span>Install in VS Code</span>
              <ArrowUpRight className="h-3.5 w-3.5" />
            </a>
          )}
        </div>
      </div>

      <div>
        {loading ? (
          <SkeletonRows rows={4} />
        ) : employees.length === 0 ? (
          <EmptyState
            title="No agents registered"
            description="Add an agent, then paste its one-time join code into your MCP client."
          />
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {employees.map((emp) => {
              const brandId = resolveAgentBrandId(emp.display_name);
              const brandMeta = AGENT_BRANDS[brandId];
              const empSessions = sessions.filter((s) => s.employee_id === emp.id);
              const isTripped = emp.status === "tripped";
              const avatarStatus = isTripped ? "tripped" : emp.online ? "online" : "idle";
              const deepLink = brandMeta.oneClickDeepLink?.();
              return (
                <div
                  key={emp.id}
                  className={`flex flex-col justify-between rounded-[18px] border bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] transition-all duration-[var(--k-motion)] hover:shadow-[var(--k-shadow)] ${
                    isTripped
                      ? "border-[var(--k-danger-border)]"
                      : "border-[var(--k-border)] hover:border-[var(--k-accent-border)]"
                  }`}
                >
                  <div>
                    <div className="flex items-start justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => void handleOpenDetail(emp.id)}
                        className="flex min-w-0 items-center gap-3 text-left transition-colors hover:text-[var(--k-accent)]"
                      >
                        <AgentBadgeAvatar brandId={brandId} size={38} status={avatarStatus} />
                        <div className="min-w-0">
                          <div className="truncate text-[14.5px] font-semibold text-[var(--k-text)]">
                            {emp.display_name}
                          </div>
                          <div className="truncate font-mono text-[11px] text-[var(--k-text-muted)]">
                            {brandMeta.vendor} · {emp.id}
                          </div>
                        </div>
                      </button>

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
                        {isTripped && <FinOpsBreakerIcon size={12} />}
                        {isTripped ? "BREAKER TRIPPED" : emp.status.toUpperCase()}
                      </Badge>
                    </div>

                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[11.5px]">
                      <span className="text-[var(--k-text-muted)]">MCP Sessions</span>
                      <span className="font-semibold text-[var(--k-text)]">
                        {empSessions.length} active
                      </span>
                    </div>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[var(--k-border-subtle)] pt-3.5">
                    <button
                      type="button"
                      onClick={() => void handleIssueCode(emp)}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
                    >
                      <KeyRound className="h-3.5 w-3.5 text-[var(--k-accent)]" />
                      {t.console.issueJoinCode}
                    </button>
                    {isTripped ? (
                      <button
                        type="button"
                        onClick={() => void handleResetBreaker(emp)}
                        className="inline-flex items-center gap-1 rounded-xl bg-[var(--k-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)]"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        {t.console.resetBreaker}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={suspendBusy}
                        onClick={() => setSuspendTarget(emp)}
                        className="inline-flex items-center gap-1 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-danger)] disabled:opacity-50"
                      >
                        <ShieldAlert className="h-3.5 w-3.5" />
                        {t.console.suspend}
                      </button>
                    )}
                    {deepLink && (
                      <a
                        href={deepLink}
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--k-accent)] transition-opacity hover:opacity-90"
                      >
                        <AgentLogo id={brandId} size={13} />
                        1-Click Connect ({brandMeta.name})
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </a>
                    )}
                  </div>
                </div>
              );
            })}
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
          <div className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-4 text-[var(--k-text)]">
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
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
              >
                {copiedCode ? (
                  <Check className="h-3 w-3 text-[var(--k-success)]" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedCode ? "Copied" : "Copy"}
              </button>
            </div>
            <pre className="m-0 overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--k-text)]">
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
        <div data-testid="agent-detail-drawer" className="fixed inset-0 z-[75] flex justify-end">
          <div
            className="fixed inset-0 bg-[var(--k-backdrop)]"
            onClick={() => setDrawerEmp(null)}
            aria-hidden="true"
          />
          <div className="relative z-10 flex h-full w-full max-w-md flex-col overflow-y-auto border-l border-[var(--k-border-strong)] bg-[var(--k-surface)] p-6">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-3">
                <AgentBadgeAvatar
                  brandId={resolveAgentBrandId(drawerEmp.display_name)}
                  size={38}
                  status={drawerAvatarStatus}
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

      <ConfirmDialog
        open={suspendTarget !== null}
        tone="danger"
        title="Suspend agent?"
        description={
          suspendTarget
            ? `Suspend ${suspendTarget.display_name} (${suspendTarget.id})? Active MCP sessions will be blocked until the agent is reinstated.`
            : ""
        }
        confirmLabel={t.console.suspend}
        busy={suspendBusy}
        onCancel={() => setSuspendTarget(null)}
        onConfirm={async () => {
          const target = suspendTarget;
          if (!target) return;
          try {
            await handleSuspend(target);
          } finally {
            setSuspendTarget(null);
          }
        }}
      />
    </div>
  );
}
