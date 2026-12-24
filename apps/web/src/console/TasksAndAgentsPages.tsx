import {
  ArrowUpRight,
  Calendar,
  Check,
  CheckSquare,
  Copy,
  GitPullRequest,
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
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useSearchParams } from "react-router-dom";
import { listRoomBoard, type ExtendedEmployeeSummary, type RoomBoardTaskMeta } from "../api/agents";
import {
  createTask,
  errorText,
  getTask,
  markTaskCompensationPending,
  issueAgentJoinCode,
  listAgentSessions,
  listEmployees,
  listLinkedRepos,
  listTasks,
  resetBreaker,
  sendTaskCommand,
  suspendEmployee,
  type AgentSession,
  type EmployeeSummary,
  type TaskDetailResponse,
  type TaskListItem,
} from "../api/kumiro";
import {
  AGENT_BRANDS,
  AgentBadgeAvatar,
  AgentLogo,
  resolveAgentBrandId,
  resolveCatalogIconId,
} from "../shared/agent-logos";
import {
  DeterministicLeaseIcon,
  FinOpsBreakerIcon,
  OrchestratorNodeIcon,
  ProtocolMcpIcon,
  SequenceStreamIcon,
} from "../shared/kumiro-icons";
import { useI18n } from "../shared/i18n";
import { ConfirmDialog } from "@ai-company/ui/ConfirmDialog";
import { Badge, EmptyState, Modal, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";
import { AgentManagementDrawer } from "./agents/AgentManagementDrawer";
import { UniversalConnectAgentModal } from "./agents/UniversalConnectAgentModal";
import { TaskBoard, boardCommands } from "../shared/TaskBoard";
import { TASK_STATES } from "../../../../packages/domain/src/task-machine";
import {
  agentKindLabel,
  getTasksAgentsCopy,
  moderationLabel,
  taskStateLabel,
} from "./tasks-agents-copy";
import type { W2TabId } from "./W2RuntimePage";

const W2RuntimePage = lazy(() => import("./W2RuntimePage"));
const ApprovalsPage = lazy(() =>
  import("./PullRequestsAndGovernancePages").then((m) => ({ default: m.ApprovalsPage })),
);
const PullRequestsPage = lazy(() =>
  import("./PullRequestsAndGovernancePages").then((m) => ({ default: m.PullRequestsPage })),
);

type TasksTabId = "board" | "list" | "approvals" | "prs";
type AgentsTabId = "agents" | "directory" | "runtime";
type TaskWithMeta = TaskListItem & { rank?: number | null; due_at?: string | null };

const W2_RUNTIME_SUBTABS = new Set<string>(["dag", "cost", "schedules", "worktrees"]);

function parseTasksTab(raw: string | null): TasksTabId {
  if (raw === "list" || raw === "approvals" || raw === "prs") return raw;
  return "board";
}

function parseAgentsTab(raw: string | null): AgentsTabId {
  if (raw === "directory") return "directory";
  if (raw === "runtime" || (raw !== null && W2_RUNTIME_SUBTABS.has(raw))) return "runtime";
  return "agents";
}

function formatDueDate(iso?: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return iso.slice(0, 10);
}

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
  const { locale, t } = useI18n();
  const c = useMemo(() => getTasksAgentsCopy(locale), [locale]);
  const cRef = useRef(c);
  cRef.current = c;
  const { pushToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const activeTab = parseTasksTab(searchParams.get("tab"));
  const setActiveTab = useCallback(
    (next: TasksTabId) => {
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          if (next === "board") updated.delete("tab");
          else updated.set("tab", next);
          return updated;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const [tasks, setTasks] = useState<TaskWithMeta[]>([]);
  const [boardMeta, setBoardMeta] = useState<Map<string, RoomBoardTaskMeta>>(() => new Map());
  const [employees, setEmployees] = useState<EmployeeSummary[]>([]);
  const [hasGithub, setHasGithub] = useState(false);
  const [loading, setLoading] = useState(true);
  const [stateFilter, setStateFilter] = useState<string>("ALL");

  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newObjective, setNewObjective] = useState("");
  const [newRoomId, setNewRoomId] = useState("");
  const [newAssigneeId, setNewAssigneeId] = useState("");

  const [selectedTask, setSelectedTask] = useState<TaskDetailResponse | null>(null);
  const [compReviewTarget, setCompReviewTarget] = useState<string | null>(null);
  const [compReviewBusy, setCompReviewBusy] = useState(false);

  useEffect(() => {
    document.title = c.tasksDocTitle;
  }, [c.tasksDocTitle]);

  const load = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      const [taskRes, empRes] = await Promise.all([listTasks(orgId), listEmployees(orgId)]);
      setTasks(taskRes.items as TaskWithMeta[]);
      setEmployees(empRes.items);
      document.title = cRef.current.tasksDocTitle;
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, cRef.current.loadTasksErr) });
    } finally {
      setLoading(false);
    }
  }, [orgId, pushToast]);

  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    void listLinkedRepos(orgId)
      .then((res) => {
        if (!cancelled) {
          setHasGithub((res.repositories ?? []).some((r) => !r.installation_revoked));
        }
      })
      .catch(() => {
        if (!cancelled) setHasGithub(false);
      });
    return () => {
      cancelled = true;
    };
  }, [orgId]);

  useEffect(() => {
    if (!orgId || rooms.length === 0) {
      setBoardMeta(new Map());
      return;
    }
    let cancelled = false;
    void Promise.all(
      rooms.slice(0, 12).map((r) =>
        listRoomBoard(orgId, r.id)
          .then((res) => res.tasks ?? [])
          .catch(() => [] as RoomBoardTaskMeta[]),
      ),
    ).then((lists) => {
      if (cancelled) return;
      const map = new Map<string, RoomBoardTaskMeta>();
      for (const item of lists.flat()) {
        map.set(item.task_id, item);
      }
      setBoardMeta(map);
    });
    return () => {
      cancelled = true;
    };
  }, [orgId, rooms]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!newRoomId && rooms[0]) setNewRoomId(rooms[0].id);
  }, [newRoomId, rooms]);

  const employeeById = useMemo(() => new Map(employees.map((e) => [e.id, e])), [employees]);

  const roomById = useMemo(() => new Map(rooms.map((r) => [r.id, r])), [rooms]);

  const sortedTasks = useMemo(() => {
    return tasks
      .map((item, idx) => {
        const meta = boardMeta.get(item.id);
        return {
          ...item,
          rank: meta?.rank ?? item.rank ?? 0,
          due_at: meta?.due_at ?? item.due_at ?? null,
          blocked_by: meta?.blocked_by ?? [],
          _idx: idx,
        };
      })
      .sort((a, b) => a.rank - b.rank || a._idx - b._idx);
  }, [tasks, boardMeta]);

  const filteredTasks = useMemo(
    () =>
      stateFilter === "ALL"
        ? sortedTasks
        : sortedTasks.filter((tItem) => tItem.state === stateFilter),
    [stateFilter, sortedTasks],
  );

  const openTaskDetail = async (taskId: string) => {
    try {
      const detail = await getTask(orgId, taskId);
      setSelectedTask(detail);
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, c.loadTaskErr) });
    }
  };

  const handleCreateTask = async (e: FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newRoomId) return;
    try {
      await createTask(orgId, {
        title: newTitle.trim(),
        objective: newObjective.trim() || newTitle.trim(),
        roomId: newRoomId,
        assigneeId: newAssigneeId || null,
      });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, c.createTaskErr) });
      return;
    }
    setNewTitle("");
    setNewObjective("");
    setCreateOpen(false);
    pushToast({ tone: "success", title: c.taskCreated });
    await load();
  };

  const handleTaskCommand = async (taskId: string, command: string) => {
    try {
      await sendTaskCommand(orgId, taskId, command);
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, c.commandErr) });
      return;
    }
    pushToast({ tone: "info", title: c.commandApplied(command, taskId) });
    await load();
    try {
      const updated = await getTask(orgId, taskId);
      setSelectedTask(updated);
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, c.loadTaskErr) });
    }
  };

  const stateCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of tasks) {
      counts.set(item.state, (counts.get(item.state) ?? 0) + 1);
    }
    return counts;
  }, [tasks]);

  const handleCompensationReview = async (taskId: string) => {
    setCompReviewBusy(true);
    try {
      await markTaskCompensationPending(orgId, taskId);
      pushToast({ tone: "success", title: c.compReviewSuccess });
      await load();
      try {
        setSelectedTask(await getTask(orgId, taskId));
      } catch (err) {
        pushToast({ tone: "error", title: errorText(err, c.loadTaskErr) });
      }
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, c.compReviewError) });
    } finally {
      setCompReviewBusy(false);
      setCompReviewTarget(null);
    }
  };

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
              <Badge tone="accent">{c.totalCount(tasks.length)}</Badge>
            </div>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">{c.tasksSubtitle}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label={c.taskViewsAria}
            data-testid="tasks-tablist"
            className="flex gap-1 overflow-x-auto rounded-[12px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1 whitespace-nowrap"
          >
            {(
              [
                { id: "board", label: c.tabBoard, icon: Kanban },
                { id: "list", label: c.tabList, icon: List },
                { id: "approvals", label: c.tabApprovals, icon: CheckSquare },
                ...(hasGithub || activeTab === "prs"
                  ? [{ id: "prs" as const, label: c.tabPrs, icon: GitPullRequest }]
                  : []),
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const selected = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`tasks-tab-${item.id}`}
                  onClick={() => setActiveTab(item.id)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-[9px] px-3 py-1.5 text-[12px] font-medium whitespace-nowrap transition-all duration-[var(--k-motion-fast)] ${
                    selected
                      ? "border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                      : "border border-transparent text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {item.label}
                </button>
              );
            })}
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

      {activeTab === "approvals" ? (
        <Suspense fallback={<SkeletonRows rows={4} />}>
          <ApprovalsPage />
        </Suspense>
      ) : activeTab === "prs" ? (
        <Suspense fallback={<SkeletonRows rows={4} />}>
          <PullRequestsPage />
        </Suspense>
      ) : (
        <>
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
                  <span>{taskStateLabel(locale, st)}</span>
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
              <EmptyState title={c.noTasksTitle} description={c.noTasksDesc} />
            ) : activeTab === "board" ? (
              <TaskBoard
                tasks={filteredTasks.map((task) => ({
                  id: task.id,
                  title: task.title,
                  status: task.state,
                  blocked_by: task.blocked_by,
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
                  <table className="w-full min-w-[760px] border-collapse text-left text-[13px]">
                    <thead>
                      <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                        <th className="px-4 py-3">{c.colId}</th>
                        <th className="px-4 py-3">{c.colTitle}</th>
                        <th className="px-4 py-3">{c.colState}</th>
                        <th className="px-4 py-3">{c.colRoom}</th>
                        <th className="px-4 py-3">{c.colAssignee}</th>
                        <th className="px-4 py-3">{c.colDue}</th>
                        <th className="px-4 py-3">{c.colHandoffs}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredTasks.map((item) => {
                        const emp = item.assignee_id ? employeeById.get(item.assignee_id) : null;
                        const room = item.room_id ? roomById.get(item.room_id) : null;
                        const due = formatDueDate(item.due_at);
                        return (
                          <tr
                            key={item.id}
                            onClick={() => void openTaskDetail(item.id)}
                            className="cursor-pointer border-b border-[var(--k-border)] transition-colors hover:bg-[var(--k-hover)] last:border-b-0"
                          >
                            <td className="px-4 py-3 font-mono text-[12px] text-[var(--k-accent)]">
                              {item.id}
                              {item.rank !== 0 && (
                                <span className="ml-1.5 text-[10px] text-[var(--k-text-muted)]">
                                  r{item.rank}
                                </span>
                              )}
                            </td>
                            <td className="px-4 py-3 font-medium text-[var(--k-text)]">
                              {item.title}
                            </td>
                            <td className="px-4 py-3">
                              <Badge tone={taskTone(item.state)}>
                                {taskStateLabel(locale, item.state)}
                              </Badge>
                              {item.human_review_required === 1 &&
                                item.pause_reason === "COMPENSATION_PENDING" && (
                                  <div
                                    data-testid={`comp-review-pending-${item.id}`}
                                    className="mt-1 text-[11px] text-[var(--k-warning)]"
                                  >
                                    {c.compReviewPending}
                                  </div>
                                )}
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
                                <span className="text-[var(--k-text-muted)]">{c.unassigned}</span>
                              )}
                            </td>
                            <td className="px-4 py-3 font-mono text-[12px] text-[var(--k-text-muted)]">
                              {due ? (
                                <span className="inline-flex items-center gap-1">
                                  <Calendar className="h-3 w-3" />
                                  {due}
                                </span>
                              ) : (
                                "—"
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
        </>
      )}

      {/* Create Task Modal (Strictly API contract fields only — NO priority) */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title={c.createTaskTitle}
        subtitle={c.createTaskSub}
      >
        <form onSubmit={(e) => void handleCreateTask(e)} className="space-y-4">
          <div>
            <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
              {c.fieldTitle}
            </label>
            <input
              type="text"
              required
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder={c.fieldTitlePh}
              className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[14px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
            />
          </div>
          <div>
            <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
              {c.fieldObjective}
            </label>
            <textarea
              rows={3}
              value={newObjective}
              onChange={(e) => setNewObjective(e.target.value)}
              placeholder={c.fieldObjectivePh}
              className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                {c.fieldRoom}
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
                {c.fieldAssignee}
              </label>
              <select
                value={newAssigneeId}
                onChange={(e) => setNewAssigneeId(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13.5px] text-[var(--k-text)]"
              >
                <option value="">{c.unassigned}</option>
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
              {c.cancel}
            </button>
            <button
              type="submit"
              className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)]"
            >
              {c.createTaskTitle}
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
                  <Badge tone={taskTone(selectedTask.task.state)}>
                    {taskStateLabel(locale, selectedTask.task.state)}
                  </Badge>
                </div>
                <h2 className="mt-2 text-[18px] font-semibold text-[var(--k-text)]">
                  {selectedTask.task.title}
                </h2>
              </div>
              <button
                type="button"
                aria-label={c.closeDrawerAria}
                onClick={() => setSelectedTask(null)}
                className="rounded-lg p-1.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <p className="mt-3 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
              {selectedTask.task.objective}
            </p>

            {selectedTask.task.human_review_required === 1 &&
              selectedTask.task.pause_reason === "COMPENSATION_PENDING" && (
                <div
                  role="status"
                  data-testid="compensation-review-pending"
                  className="mt-4 rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] p-3.5"
                >
                  <div className="text-[13px] font-semibold text-[var(--k-warning)]">
                    {c.compReviewPending}
                  </div>
                  <p className="mt-1 text-[12px] leading-relaxed text-[var(--k-text-secondary)]">
                    {c.compReviewDetails}
                  </p>
                </div>
              )}

            <div className="mt-5 grid grid-cols-2 gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5 font-mono text-[11.5px]">
              <div>
                <span className="text-[var(--k-text-muted)]">{c.policyLabel}</span>{" "}
                <span className="text-[var(--k-text)]">{selectedTask.task.completion_policy}</span>
              </div>
              <div>
                <span className="text-[var(--k-text-muted)]">{c.handoffsLabel}</span>{" "}
                <span className="text-[var(--k-text)]">{selectedTask.task.handoff_count}</span>
              </div>
              {formatDueDate(boardMeta.get(selectedTask.task.id)?.due_at) && (
                <div>
                  <span className="text-[var(--k-text-muted)]">{c.dueLabel}</span>{" "}
                  <span className="text-[var(--k-text)]">
                    {formatDueDate(boardMeta.get(selectedTask.task.id)?.due_at)}
                  </span>
                </div>
              )}
              {(boardMeta.get(selectedTask.task.id)?.rank ?? 0) !== 0 && (
                <div>
                  <span className="text-[var(--k-text-muted)]">{c.rankLabel}</span>{" "}
                  <span className="text-[var(--k-text)]">
                    {boardMeta.get(selectedTask.task.id)?.rank}
                  </span>
                </div>
              )}
              <div className="col-span-2">
                <span className="text-[var(--k-text-muted)]">{c.dependenciesLabel}</span>{" "}
                <span className="text-[var(--k-text)]">
                  {selectedTask.dependencies.length > 0
                    ? selectedTask.dependencies.join(", ")
                    : c.none}
                </span>
              </div>
            </div>

            {/* Quick Commands */}
            <div className="mt-5 flex flex-wrap gap-2">
              {selectedTask.task.pause_reason !== "COMPENSATION_PENDING" && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleTaskCommand(selectedTask.task.id, "start")}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
                  >
                    <PlayCircle className="h-3.5 w-3.5 text-[var(--k-accent)]" />
                    {c.startResume}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleTaskCommand(selectedTask.task.id, "pause")}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-warning)]"
                  >
                    <PauseCircle className="h-3.5 w-3.5" />
                    {c.pause}
                  </button>
                </>
              )}
              {selectedTask.task.state === "CREATED" &&
                selectedTask.task.pause_reason !== "COMPENSATION_PENDING" && (
                  <button
                    type="button"
                    data-testid="compensation-review-start"
                    onClick={() => setCompReviewTarget(selectedTask.task.id)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-warning)]"
                  >
                    <ShieldAlert className="h-3.5 w-3.5" />
                    {c.compReviewAction}
                  </button>
                )}
            </div>

            {/* Artifacts */}
            <div className="mt-6">
              <div className="flex items-center gap-1.5 font-mono text-[11px] tracking-wider text-[var(--k-text-muted)] uppercase">
                <DeterministicLeaseIcon size={14} className="text-[var(--k-accent)]" />
                {c.artifactsHeading(selectedTask.artifacts.length)}
              </div>
              <div className="mt-2 space-y-2">
                {selectedTask.artifacts.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--k-border)] p-4 text-[12.5px] text-[var(--k-text-muted)]">
                    {c.noArtifacts}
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
                          {c.ciLabel} {art.github_ci_state ?? c.unknown}
                        </Badge>
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-[var(--k-text-muted)]">
                        {c.shaLabel} {art.github_head_sha?.slice(0, 10) ?? art.sha256.slice(0, 10)}{" "}
                        · {c.leaseLabel} {art.github_lease_check ?? c.unchecked}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={compReviewTarget !== null}
        tone="danger"
        title={c.compReviewConfirmTitle}
        description={c.compReviewConfirmDescription}
        confirmLabel={c.compReviewConfirmLabel}
        cancelLabel={c.cancel}
        busy={compReviewBusy}
        onCancel={() => {
          if (!compReviewBusy) setCompReviewTarget(null);
        }}
        onConfirm={async () => {
          const target = compReviewTarget;
          if (target) await handleCompensationReview(target);
        }}
      />
    </div>
  );
}

/* ---------- /app/agents ---------- */

export function AgentsPage() {
  const { orgId, rooms } = useConsole();
  const { locale, t } = useI18n();
  const c = useMemo(() => getTasksAgentsCopy(locale), [locale]);
  const cRef = useRef(c);
  cRef.current = c;
  const { pushToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const rawTab = searchParams.get("tab");
  const activeTab = parseAgentsTab(rawTab);
  const runtimeInitialTab: W2TabId =
    activeTab === "directory"
      ? "directory"
      : rawTab && W2_RUNTIME_SUBTABS.has(rawTab)
        ? (rawTab as W2TabId)
        : "dag";

  const setActiveTab = useCallback(
    (next: AgentsTabId) => {
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          if (next === "agents") updated.delete("tab");
          else updated.set("tab", next);
          return updated;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const [employees, setEmployees] = useState<ExtendedEmployeeSummary[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [loading, setLoading] = useState(true);

  const [connectOpen, setConnectOpen] = useState(() => searchParams.get("connect") === "1");
  const [drawerEmpId, setDrawerEmpId] = useState<string | null>(null);
  const [joinModalEmp, setJoinModalEmp] = useState<EmployeeSummary | null>(null);
  const [issuedCode, setIssuedCode] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [suspendTarget, setSuspendTarget] = useState<EmployeeSummary | null>(null);
  const [suspendBusy, setSuspendBusy] = useState(false);
  const issueReqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      issueReqRef.current += 1;
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    document.title = c.agentsDocTitle;
  }, [c.agentsDocTitle]);

  // Strip ?connect=1 once modal opens on mount
  useEffect(() => {
    if (searchParams.get("connect") !== "1") return;
    setConnectOpen(true);
    setSearchParams(
      (prev) => {
        const updated = new URLSearchParams(prev);
        updated.delete("connect");
        return updated;
      },
      { replace: true },
    );
  }, [searchParams, setSearchParams]);

  const load = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      const [empRes, sessRes] = await Promise.all([listEmployees(orgId), listAgentSessions(orgId)]);
      setEmployees(empRes.items as ExtendedEmployeeSummary[]);
      setSessions(sessRes);
      document.title = cRef.current.agentsDocTitle;
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, cRef.current.loadAgentsErr) });
    } finally {
      setLoading(false);
    }
  }, [orgId, pushToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleIssueCode = async (emp: EmployeeSummary) => {
    const seq = ++issueReqRef.current;
    setJoinModalEmp(emp);
    setIssuedCode(null);
    setCopiedCode(false);
    try {
      const res = await issueAgentJoinCode(orgId, emp.id);
      if (issueReqRef.current !== seq) return;
      setIssuedCode(res.code);
      pushToast({ tone: "info", title: c.joinCodeIssued });
    } catch (err) {
      if (issueReqRef.current !== seq) return;
      setJoinModalEmp(null);
      pushToast({
        tone: "error",
        title: c.joinCodeErr,
        description: errorText(err, c.tryAgain),
      });
    }
  };

  const handleResetBreaker = async (emp: EmployeeSummary) => {
    try {
      await resetBreaker(orgId, emp.id);
      pushToast({ tone: "success", title: c.resetBreakerOk(emp.display_name) });
      await load();
    } catch {
      pushToast({ tone: "error", title: c.resetBreakerErr });
    }
  };

  const handleSuspend = async (emp: EmployeeSummary) => {
    setSuspendBusy(true);
    try {
      await suspendEmployee(orgId, emp.id);
      pushToast({ tone: "warning", title: c.suspendedOk(emp.display_name) });
      await load();
    } catch {
      pushToast({ tone: "error", title: c.suspendErr });
    } finally {
      setSuspendBusy(false);
    }
  };

  const onlineCount = employees.filter((e) => e.online).length;
  const trippedCount = employees.filter((e) => e.status === "tripped").length;
  const drawerSummary = drawerEmpId ? employees.find((e) => e.id === drawerEmpId) : undefined;
  const drawerHasActiveSession = drawerEmpId
    ? sessions.some((s) => s.employee_id === drawerEmpId)
    : false;
  const cursorDeepLink = AGENT_BRANDS.cursor.oneClickDeepLink?.();
  const vscodeDeepLink = AGENT_BRANDS.copilot.oneClickDeepLink?.();

  return (
    <div className="space-y-5 p-4 sm:p-6">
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
              <Badge tone="success">{c.onlineCount(onlineCount)}</Badge>
              {trippedCount > 0 && <Badge tone="danger">{c.trippedCount(trippedCount)}</Badge>}
            </div>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">{c.agentsSubtitle}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label={c.agentSectionsAria}
            data-testid="agents-tablist"
            className="flex gap-1 overflow-x-auto rounded-[12px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1 whitespace-nowrap"
          >
            {(
              [
                { id: "agents", label: c.tabAgents },
                { id: "directory", label: c.tabDirectory },
                { id: "runtime", label: c.tabRuntime },
              ] as const
            ).map((item) => {
              const selected = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-testid={`agents-tab-${item.id}`}
                  onClick={() => setActiveTab(item.id)}
                  className={`shrink-0 rounded-[9px] px-3 py-1.5 text-[12px] font-medium whitespace-nowrap ${
                    selected
                      ? "border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                      : "border border-transparent text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={() => setConnectOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
          >
            <Plus className="h-4 w-4" />
            {c.addAgent}
          </button>
        </div>
      </div>

      {activeTab === "directory" || activeTab === "runtime" ? (
        <Suspense fallback={<SkeletonRows rows={4} />}>
          <W2RuntimePage key={activeTab} initialTab={runtimeInitialTab} />
        </Suspense>
      ) : (
        <>
          {/* 1-Click IDE MCP Deep-Link Pills */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-4 py-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <ProtocolMcpIcon size={18} className="shrink-0 text-[var(--k-accent)]" />
              <div className="min-w-0">
                <div className="text-[12.5px] font-semibold text-[var(--k-text)]">
                  {c.ideInstallTitle}
                </div>
                <div className="text-[11.5px] text-[var(--k-text-muted)]">{c.ideInstallSub}</div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {cursorDeepLink && (
                <a
                  href={cursorDeepLink}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-accent-border)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent)] shadow-[var(--k-shadow-xs)] transition-all hover:bg-[var(--k-accent-soft)]"
                >
                  <AgentLogo id="cursor" size={14} />
                  <span>{c.installCursor}</span>
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </a>
              )}
              {vscodeDeepLink && (
                <a
                  href={vscodeDeepLink}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-all hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
                >
                  <AgentLogo id="vscode" size={14} />
                  <span>{c.installVscode}</span>
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
          </div>

          <div>
            {loading ? (
              <SkeletonRows rows={4} />
            ) : employees.length === 0 ? (
              <EmptyState title={c.noAgentsTitle} description={c.noAgentsDesc} />
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                {employees.map((emp) => {
                  const brandId = resolveAgentBrandId(emp.display_name);
                  const iconId = resolveCatalogIconId(
                    emp.display_name,
                    emp.template_id,
                    emp.client_kind,
                  );
                  const brandMeta = AGENT_BRANDS[brandId];
                  const empSessions = sessions.filter((s) => s.employee_id === emp.id);
                  const isTripped = emp.status === "tripped";
                  const isSuspended = emp.status === "suspended";
                  const avatarStatus = isTripped
                    ? "tripped"
                    : isSuspended
                      ? "offline"
                      : emp.online || empSessions.length > 0
                        ? "online"
                        : "offline";
                  const modLabel = moderationLabel(locale, emp.moderation_mode);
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
                            onClick={() => setDrawerEmpId(emp.id)}
                            className="flex min-w-0 items-center gap-3 text-left transition-colors hover:text-[var(--k-accent)]"
                          >
                            <AgentBadgeAvatar
                              brandId={brandId}
                              iconId={iconId}
                              size={38}
                              status={avatarStatus}
                            />
                            <div className="min-w-0">
                              <div className="truncate text-[14.5px] font-semibold text-[var(--k-text)]">
                                {emp.display_name}
                              </div>
                              <div className="truncate font-mono text-[11px] text-[var(--k-text-muted)]">
                                {emp.id}
                              </div>
                            </div>
                          </button>

                          <Badge
                            tone={
                              isTripped
                                ? "danger"
                                : isSuspended
                                  ? "warning"
                                  : avatarStatus === "online"
                                    ? "success"
                                    : "neutral"
                            }
                          >
                            {isTripped && <FinOpsBreakerIcon size={12} />}
                            {isTripped
                              ? c.statusTripped
                              : isSuspended
                                ? c.statusSuspended
                                : avatarStatus === "online"
                                  ? c.statusOnline
                                  : c.statusOffline}
                          </Badge>
                        </div>

                        <div className="mt-3 flex flex-wrap items-center gap-1.5">
                          <Badge tone="neutral">{agentKindLabel(locale, emp.agent_kind)}</Badge>
                          {modLabel && <Badge tone="warning">{modLabel}</Badge>}
                        </div>

                        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[11.5px]">
                          <span className="text-[var(--k-text-muted)]">{c.sessionsLabel}</span>
                          <span className="font-semibold text-[var(--k-text)]">
                            {c.activeSessions(empSessions.length)}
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
                        ) : !isSuspended ? (
                          <button
                            type="button"
                            disabled={suspendBusy}
                            onClick={() => setSuspendTarget(emp)}
                            className="inline-flex items-center gap-1 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-danger)] disabled:opacity-50"
                          >
                            <ShieldAlert className="h-3.5 w-3.5" />
                            {t.console.suspend}
                          </button>
                        ) : null}
                        {deepLink && (
                          <a
                            href={deepLink}
                            className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--k-accent)] transition-opacity hover:opacity-90"
                          >
                            <AgentLogo id={brandId} size={13} />
                            {c.oneClickConnect(brandMeta.name)}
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
        </>
      )}

      <UniversalConnectAgentModal
        open={connectOpen}
        mode="modal"
        orgId={orgId}
        rooms={rooms}
        onClose={() => setConnectOpen(false)}
        onProvisioned={load}
        onAgentConnected={() => {
          void load();
        }}
      />

      {/* Issue Join Code Modal */}
      <Modal
        open={joinModalEmp !== null}
        onClose={() => {
          issueReqRef.current += 1;
          setJoinModalEmp(null);
          setIssuedCode(null);
          setCopiedCode(false);
        }}
        title={c.joinModalTitle(joinModalEmp?.display_name ?? "")}
        subtitle={c.joinModalSub}
      >
        {joinModalEmp && issuedCode ? (
          <div className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-4 text-[var(--k-text)]">
            <div className="mb-2 flex items-start justify-between gap-2">
              <span className="flex min-w-0 flex-1 items-start gap-1.5 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                <Terminal className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]" />
                <span className="min-w-0 break-all">{issuedCode}</span>
              </span>
              <button
                type="button"
                disabled={!issuedCode}
                onClick={() => {
                  const brandId = resolveAgentBrandId(joinModalEmp.display_name);
                  const text = AGENT_BRANDS[brandId].mcpSnippet(issuedCode);
                  if (!navigator.clipboard?.writeText) {
                    pushToast({ tone: "error", title: c.copyFailed });
                    return;
                  }
                  void navigator.clipboard
                    .writeText(text)
                    .then(() => {
                      setCopiedCode(true);
                      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
                      copyTimerRef.current = setTimeout(() => setCopiedCode(false), 1500);
                    })
                    .catch(() => {
                      pushToast({ tone: "error", title: c.copyFailed });
                    });
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--k-text-secondary)] hover:text-[var(--k-text)] disabled:opacity-50"
              >
                {copiedCode ? (
                  <Check className="h-3 w-3 text-[var(--k-success)]" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedCode ? c.copied : c.copy}
              </button>
            </div>
            <pre
              translate="no"
              className="notranslate m-0 overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--k-text)]"
            >
              <code>
                {AGENT_BRANDS[resolveAgentBrandId(joinModalEmp.display_name)].mcpSnippet(
                  issuedCode,
                )}
              </code>
            </pre>
          </div>
        ) : (
          <p className="text-[13px] text-[var(--k-text-muted)]">{c.issuingCode}</p>
        )}
      </Modal>

      <AgentManagementDrawer
        open={drawerEmpId !== null}
        orgId={orgId}
        employeeId={drawerEmpId}
        rooms={rooms}
        initialSummary={drawerSummary}
        hasActiveSession={drawerHasActiveSession}
        onClose={() => setDrawerEmpId(null)}
        onUpdated={() => {
          void load();
        }}
        onDeleted={() => {
          setDrawerEmpId(null);
          void load();
        }}
      />

      <ConfirmDialog
        open={suspendTarget !== null}
        tone="danger"
        title={c.suspendTitle}
        description={
          suspendTarget ? c.suspendDesc(suspendTarget.display_name, suspendTarget.id) : ""
        }
        confirmLabel={t.console.suspend}
        cancelLabel={c.cancel}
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
