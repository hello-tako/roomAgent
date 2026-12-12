import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Folder, FolderLock, Kanban, Plus, UserRound, X } from "lucide-react";
import { useMemo, useState } from "react";
import { createTask, listLeases, listTasks, type EmployeeSummary, type TaskListItem } from "../api";
import { getAgentColor } from "../lib/agent-colors";
import { KANBAN_COLUMNS, mapTaskStateToColumn, type KanbanColumnId } from "../lib/kanban";
import { useToast } from "../lib/toast";
import { FileLeaseTree } from "./FileLeaseTree";
import { PrReviewPanel } from "./PrReviewPanel";
import { AgentAvatar, EmptyState, ErrorBanner, StatusPill } from "./ui/Primitives";

interface TaskBoardProps {
  orgId: string;
  roomId: string;
  employees: EmployeeSummary[];
  canApproveArtifacts: boolean;
  currentUserId?: string | null;
  showRightPanel: boolean;
  onToggleRightPanel: () => void;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  createDialogOpen: boolean;
  onCreateDialogOpenChange: (open: boolean) => void;
}

export function TaskBoard({
  orgId,
  roomId,
  employees,
  canApproveArtifacts,
  currentUserId,
  showRightPanel,
  onToggleRightPanel,
  selectedTaskId,
  onSelectTask,
  createDialogOpen,
  onCreateDialogOpenChange,
}: TaskBoardProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [pathsText, setPathsText] = useState("");
  const [assigneeId, setAssigneeId] = useState("");

  const tasksQuery = useQuery({
    queryKey: ["tasks", orgId, roomId, "all"],
    queryFn: () => listTasks(orgId, { roomId }),
    refetchInterval: 8_000,
  });

  const leasesQuery = useQuery({
    queryKey: ["leases", orgId, roomId],
    queryFn: () => listLeases(orgId, roomId),
    refetchInterval: 8_000,
  });

  const createMutation = useMutation({
    mutationFn: () => {
      const normalizedPaths = pathsText
        .split(/[,\n]+/)
        .map((p) => p.trim())
        .filter(Boolean);
      const composedObjective =
        normalizedPaths.length > 0
          ? `${objective.trim()}\n\nTarget paths: ${normalizedPaths.join(", ")}`
          : objective.trim();
      return createTask(orgId, {
        title: title.trim(),
        objective: composedObjective,
        roomId,
        assigneeId: assigneeId || null,
      });
    },
    onSuccess: (created) => {
      setTitle("");
      setObjective("");
      setPathsText("");
      setAssigneeId("");
      onCreateDialogOpenChange(false);
      onSelectTask(created.task_id);
      pushToast({ tone: "success", title: "Task created" });
      void queryClient.invalidateQueries({ queryKey: ["tasks", orgId, roomId] });
    },
    onError: (err) => {
      pushToast({
        tone: "error",
        title: "Could not create task",
        description: err instanceof Error ? err.message : "Request failed.",
      });
    },
  });

  const employeeById = useMemo(() => {
    const map = new Map<string, EmployeeSummary>();
    for (const emp of employees) {
      map.set(emp.id, emp);
    }
    return map;
  }, [employees]);

  const leasePathsByTask = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const lease of leasesQuery.data?.leases ?? []) {
      if (lease.status.toLowerCase() === "released") continue;
      const existing = map.get(lease.task_id) ?? [];
      for (const p of lease.paths) {
        if (!existing.includes(p)) existing.push(p);
      }
      map.set(lease.task_id, existing);
    }
    return map;
  }, [leasesQuery.data?.leases]);

  const tasks = tasksQuery.data?.items ?? [];

  const tasksByColumn = useMemo(() => {
    const grouped: Record<KanbanColumnId, Array<{ task: TaskListItem; note: string | null }>> = {
      todo: [],
      in_progress: [],
      awaiting_review: [],
      done: [],
    };
    for (const task of tasks) {
      const placement = mapTaskStateToColumn(task.state);
      grouped[placement.column].push({ task, note: placement.stateNote });
    }
    return grouped;
  }, [tasks]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col lg:flex-row">
      {/* Main Kanban Board */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-5 py-3">
          <div className="flex items-center gap-2.5">
            <h2 className="m-0 text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">
              Engineering Tasks
            </h2>
            <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[11.5px] text-[var(--text-muted)]">
              {tasks.length}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onToggleRightPanel}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <FolderLock className="h-3.5 w-3.5 text-[var(--accent)]" />
              File Leases ({leasesQuery.data?.leases.length ?? 0})
            </button>
            <button
              type="button"
              onClick={() => onCreateDialogOpenChange(true)}
              style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
              className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12.5px] font-semibold hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" />
              New task
            </button>
          </div>
        </div>

        {tasksQuery.error && (
          <div className="px-5 pt-3">
            <ErrorBanner
              message={
                tasksQuery.error instanceof Error
                  ? tasksQuery.error.message
                  : "Could not load tasks."
              }
              onRetry={() => void tasksQuery.refetch()}
            />
          </div>
        )}

        <div className="flex-1 overflow-x-auto overflow-y-auto p-5">
          {tasksQuery.isLoading ? (
            <div className="grid min-w-[760px] grid-cols-4 gap-3.5">
              {KANBAN_COLUMNS.map((col) => (
                <div key={col.id} className="space-y-2.5">
                  <div className="skeleton h-5 w-28" />
                  <div className="skeleton h-28 w-full rounded-lg" />
                  <div className="skeleton h-28 w-full rounded-lg" />
                </div>
              ))}
            </div>
          ) : tasks.length === 0 ? (
            <EmptyState
              icon={<Kanban className="h-5 w-5" />}
              title="No tasks in this room yet"
              description="Create a task with acceptance criteria and optional target file paths so agents can claim it, acquire file leases, and open a PR."
              action={
                <button
                  type="button"
                  onClick={() => onCreateDialogOpenChange(true)}
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                  className="inline-flex items-center gap-1.5 rounded-md px-3.5 py-2 text-[13px] font-medium hover:opacity-90"
                >
                  <Plus className="h-4 w-4" />
                  Create task
                </button>
              }
            />
          ) : (
            <div className="grid min-w-[680px] grid-cols-4 gap-3" data-testid="kanban-board">
              {KANBAN_COLUMNS.map((column) => {
                const entries = tasksByColumn[column.id];
                return (
                  <div
                    key={column.id}
                    data-testid={`kanban-col-${column.id}`}
                    className="flex min-w-0 flex-col gap-2.5"
                  >
                    <div className="flex items-center justify-between px-1 py-0.5">
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {column.label}
                        </span>
                        <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                          {entries.length}
                        </span>
                      </div>
                      <button
                        type="button"
                        aria-label={`Create task in ${column.label}`}
                        onClick={() => onCreateDialogOpenChange(true)}
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <div className="flex flex-col gap-2.5">
                      {entries.length === 0 ? (
                        <div className="rounded-lg border border-dashed border-[var(--border-subtle)] px-3 py-6 text-center text-[11.5px] text-[var(--text-subtle)]">
                          No tasks
                        </div>
                      ) : (
                        entries.map(({ task, note }) => {
                          const assignee = task.assignee_id
                            ? employeeById.get(task.assignee_id)
                            : null;
                          const leasedPaths = leasePathsByTask.get(task.id) ?? [];
                          const statusDotColor =
                            column.id === "done"
                              ? "var(--status-success)"
                              : column.id === "awaiting_review"
                                ? "var(--status-warning)"
                                : task.assignee_id
                                  ? getAgentColor(task.assignee_id).solidVar
                                  : "var(--status-idle)";

                          return (
                            <button
                              key={task.id}
                              type="button"
                              onClick={() => onSelectTask(task.id)}
                              style={{
                                borderLeftColor: task.assignee_id
                                  ? getAgentColor(task.assignee_id).solidVar
                                  : "var(--border-strong)",
                              }}
                              className="group flex w-full flex-col gap-2.5 rounded-xl border border-l-[3px] border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 text-left transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono text-[11.5px] text-[var(--text-muted)]">
                                  {task.id.slice(0, 10)}
                                </span>
                                <span
                                  aria-label={`Status: ${task.state}`}
                                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                                  style={{ backgroundColor: statusDotColor }}
                                />
                              </div>

                              <div className="text-[13.5px] font-medium leading-snug text-[var(--text-primary)] group-hover:text-[var(--text-primary)]">
                                {task.title}
                              </div>

                              <div className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                                {assignee ? (
                                  <>
                                    <AgentAvatar
                                      employeeId={assignee.id}
                                      name={assignee.display_name}
                                      size="xs"
                                    />
                                    <span className="truncate">{assignee.display_name}</span>
                                  </>
                                ) : (
                                  <span className="inline-flex items-center gap-1.5 text-[var(--text-subtle)]">
                                    <UserRound className="h-3.5 w-3.5" />
                                    Unassigned
                                  </span>
                                )}
                              </div>

                              {leasedPaths.length > 0 && (
                                <div className="flex flex-wrap gap-1">
                                  {leasedPaths.slice(0, 2).map((path) => (
                                    <span
                                      key={path}
                                      className="inline-flex max-w-full items-center gap-1 truncate rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-muted)]"
                                    >
                                      <Folder className="h-3 w-3 shrink-0" />
                                      <span className="truncate">{path}</span>
                                    </span>
                                  ))}
                                  {leasedPaths.length > 2 && (
                                    <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-subtle)]">
                                      +{leasedPaths.length - 2}
                                    </span>
                                  )}
                                </div>
                              )}

                              <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                                <span className="font-mono text-[11px] text-[var(--text-subtle)]">
                                  {task.state}
                                </span>
                                {note && (
                                  <StatusPill
                                    tone={
                                      task.state === "FAILED" || task.state === "CANCELLED"
                                        ? "danger"
                                        : "warning"
                                    }
                                  >
                                    {note}
                                  </StatusPill>
                                )}
                              </div>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Right Panel: File Leases Tree (matching Mockup #4) */}
      {showRightPanel && (
        <aside
          aria-label="File leases panel"
          className="flex w-full shrink-0 flex-col border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] lg:w-[310px] lg:border-t-0 lg:border-l"
        >
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
            <h3 className="m-0 text-[14px] font-semibold text-[var(--text-primary)]">
              File Leases
            </h3>
            <button
              type="button"
              onClick={onToggleRightPanel}
              aria-label="Close File Leases panel"
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto p-3.5">
            <FileLeaseTree
              leases={leasesQuery.data?.leases ?? []}
              loading={leasesQuery.isLoading}
              onSelectTask={(taskId) => onSelectTask(taskId)}
            />
          </div>
        </aside>
      )}

      {/* PR / Artifact review opens as a modal over the board (Mockup #3) */}
      {/* Non-blocking so the sidebar, header and Cmd+K stay usable; clicking outside closes it. */}
      <Dialog.Root
        modal={false}
        open={Boolean(selectedTaskId)}
        onOpenChange={(open) => {
          if (!open) onSelectTask(null);
        }}
      >
        <Dialog.Portal>
          <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-40 bg-black/55" />
          <Dialog.Content
            aria-describedby={undefined}
            onEscapeKeyDown={(e) => e.preventDefault()}
            style={{ boxShadow: "var(--shadow-modal)" }}
            className="fixed top-1/2 left-1/2 z-40 flex h-[min(90vh,860px)] w-[min(96vw,1180px)] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-[var(--border-default)] bg-[var(--bg-canvas)]"
          >
            <Dialog.Title className="sr-only">Pull request review</Dialog.Title>
            {selectedTaskId && (
              <PrReviewPanel
                orgId={orgId}
                roomId={roomId}
                taskId={selectedTaskId}
                employees={employees}
                canApproveArtifacts={canApproveArtifacts}
                currentUserId={currentUserId}
                onClose={() => onSelectTask(null)}
              />
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Create Task Dialog */}
      <Dialog.Root open={createDialogOpen} onOpenChange={onCreateDialogOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[1px]" />
          <Dialog.Content
            style={{ boxShadow: "var(--shadow-modal)" }}
            className="fixed top-1/2 left-1/2 z-50 w-[min(92vw,520px)] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5"
          >
            <div className="flex items-center justify-between">
              <Dialog.Title className="m-0 text-[16px] font-semibold text-[var(--text-primary)]">
                Create Task
              </Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="Close create task dialog"
                  className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="mt-1 text-[12.5px] text-[var(--text-muted)]">
              Define the task objective and assign an agent or leave unassigned for agents to claim.
            </Dialog.Description>

            <form
              className="mt-4 space-y-3.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (title.trim() && objective.trim()) {
                  createMutation.mutate();
                }
              }}
            >
              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">Title</span>
                <input
                  type="text"
                  required
                  placeholder="e.g. Fix API bottleneck in room polling"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  aria-label="Task title"
                  className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)]"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                  Objective / Acceptance criteria
                </span>
                <textarea
                  rows={3}
                  required
                  placeholder="Describe expected behavior, tests, and constraints..."
                  value={objective}
                  onChange={(e) => setObjective(e.target.value)}
                  aria-label="Task objective"
                  className="w-full resize-y rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)]"
                />
              </label>

              <label className="block space-y-1">
                <span className="flex items-center justify-between text-[12px] font-medium text-[var(--text-secondary)]">
                  <span>Target file paths (optional)</span>
                  <span className="text-[11px] font-normal text-[var(--text-subtle)]">
                    Appended to objective
                  </span>
                </span>
                <input
                  type="text"
                  placeholder="apps/api/src/mcp-route.ts, packages/bridge/*"
                  value={pathsText}
                  onChange={(e) => setPathsText(e.target.value)}
                  aria-label="Target file paths"
                  className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)]"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                  Assignee
                </span>
                <select
                  value={assigneeId}
                  onChange={(e) => setAssigneeId(e.target.value)}
                  aria-label="Task assignee"
                  className="w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px] text-[var(--text-primary)]"
                >
                  <option value="">Unassigned</option>
                  {employees.map((emp) => (
                    <option key={emp.id} value={emp.id}>
                      {emp.display_name}
                    </option>
                  ))}
                </select>
              </label>

              {createMutation.error && (
                <ErrorBanner
                  message={
                    createMutation.error instanceof Error
                      ? createMutation.error.message
                      : "Could not create task."
                  }
                />
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <Dialog.Close asChild>
                  <button
                    type="button"
                    className="rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    Cancel
                  </button>
                </Dialog.Close>
                <button
                  type="submit"
                  disabled={createMutation.isPending || !title.trim() || !objective.trim()}
                  style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                  className="rounded-md px-3.5 py-1.5 text-[13px] font-semibold hover:opacity-90 disabled:opacity-50"
                >
                  {createMutation.isPending ? "Creating…" : "Create task"}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
