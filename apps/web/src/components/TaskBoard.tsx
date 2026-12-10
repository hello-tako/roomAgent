import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  approveArtifact,
  approveAndMergeArtifact,
  createTask,
  fetchArtifactContent,
  getTask,
  listTasks,
  sendTaskCommand,
  type EmployeeSummary,
  type TaskDetailResponse,
} from "../api";
import { TASK_VIEWS, type TaskViewId } from "../task-views";

interface TaskBoardProps {
  orgId: string;
  roomId: string;
  employees: EmployeeSummary[];
  canApproveArtifacts: boolean;
}

export function TaskBoard({ orgId, roomId, employees, canApproveArtifacts }: TaskBoardProps) {
  const queryClient = useQueryClient();
  const [view, setView] = useState<TaskViewId | "all">("all");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [objective, setObjective] = useState("");
  const [assigneeId, setAssigneeId] = useState<string>("");
  const [artifactPreview, setArtifactPreview] = useState<{
    artifactId: string;
    version: number;
    filename: string;
    contentType: string;
    text: string;
  } | null>(null);
  const [mergeTarget, setMergeTarget] = useState<{ artifactId: string; headSha: string } | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);

  const tasksQuery = useQuery({
    queryKey: ["tasks", orgId, roomId, view],
    queryFn: () =>
      listTasks(orgId, {
        roomId,
        ...(view === "all" ? {} : { view }),
      }),
    refetchInterval: 8_000,
  });

  const detailQuery = useQuery({
    queryKey: ["task", orgId, selectedTaskId],
    queryFn: () => getTask(orgId, selectedTaskId ?? ""),
    enabled: Boolean(selectedTaskId),
    refetchInterval: 8_000,
  });

  const createMutation = useMutation({
    mutationFn: () =>
      createTask(orgId, {
        title: title.trim(),
        objective: objective.trim(),
        roomId,
        assigneeId: assigneeId || null,
      }),
    onSuccess: (created) => {
      setTitle("");
      setObjective("");
      setSelectedTaskId(created.task_id);
      void queryClient.invalidateQueries({ queryKey: ["tasks", orgId, roomId] });
    },
  });

  const mergeMutation = useMutation({
    mutationFn: (input: { artifactId: string; headSha: string }) =>
      approveAndMergeArtifact(orgId, input.artifactId, input.headSha),
    onSuccess: async (result) => {
      setMergeTarget(null);
      setActionError(
        result.task_completed
          ? null
          : "GitHub merged the PR; task completion is still being finalized.",
      );
      await queryClient.invalidateQueries({ queryKey: ["task", orgId, selectedTaskId] });
      await queryClient.invalidateQueries({ queryKey: ["tasks", orgId, roomId] });
    },
    onError: async (err) => {
      setActionError(err instanceof Error ? err.message : "Approve & Merge failed.");
      await queryClient.invalidateQueries({ queryKey: ["task", orgId, selectedTaskId] });
    },
  });

  async function handleFinalApprove() {
    const detail = detailQuery.data;
    if (!detail) {
      return;
    }
    setActionError(null);
    try {
      for (const art of detail.artifacts) {
        const alreadyApproved = detail.approvals.some(
          (a) =>
            a.artifact_id === art.id &&
            a.artifact_version === art.canonical_version &&
            a.kind === "final",
        );
        if (!alreadyApproved) {
          await approveArtifact(orgId, art.id, art.canonical_version);
        }
      }
      if (detail.task.state === "REVIEW" || detail.task.state === "SUBMITTED") {
        await sendTaskCommand(orgId, detail.task.id, "approve", null);
      }
      await queryClient.invalidateQueries({ queryKey: ["task", orgId, detail.task.id] });
      await queryClient.invalidateQueries({ queryKey: ["tasks", orgId, roomId] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Approval failed.");
    }
  }

  async function handleCompleteTask() {
    const detail = detailQuery.data;
    if (!detail) {
      return;
    }
    setActionError(null);
    try {
      await sendTaskCommand(orgId, detail.task.id, "complete", null);
      await queryClient.invalidateQueries({ queryKey: ["task", orgId, detail.task.id] });
      await queryClient.invalidateQueries({ queryKey: ["tasks", orgId, roomId] });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not complete task.");
    }
  }

  async function openArtifact(artifactId: string, version: number, filename: string) {
    setActionError(null);
    try {
      const data = await fetchArtifactContent(orgId, artifactId, version);
      setArtifactPreview({
        artifactId,
        version,
        filename,
        contentType: data.contentType,
        text: data.text,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to load artifact.");
    }
  }

  const tasks = tasksQuery.data?.items ?? [];
  const detail = detailQuery.data;

  return (
    <div className="stack">
      <div className="row">
        <button
          type="button"
          className={`tab-btn ${view === "all" ? "active" : ""}`}
          onClick={() => setView("all")}
        >
          All
        </button>
        {TASK_VIEWS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`tab-btn ${view === item.id ? "active" : ""}`}
            onClick={() => setView(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="task-layout">
        <div className="stack">
          <form
            className="card stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (title.trim() && objective.trim()) {
                createMutation.mutate();
              }
            }}
          >
            <h3>New Task</h3>
            <input
              type="text"
              placeholder="Task title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              aria-label="Task title"
            />
            <textarea
              rows={2}
              placeholder="Objective / acceptance criteria"
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              aria-label="Task objective"
            />
            <div className="row">
              <select
                value={assigneeId}
                onChange={(e) => setAssigneeId(e.target.value)}
                aria-label="Task assignee"
              >
                <option value="">Unassigned</option>
                {employees.map((emp) => (
                  <option key={emp.id} value={emp.id}>
                    {emp.display_name}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                className="primary"
                disabled={createMutation.isPending || !title.trim() || !objective.trim()}
              >
                Create task
              </button>
            </div>
            {createMutation.error && (
              <div className="error-banner">
                {createMutation.error instanceof Error
                  ? createMutation.error.message
                  : "Could not create task."}
              </div>
            )}
          </form>

          <div className="card">
            <h3>Tasks ({tasks.length})</h3>
            {tasks.length === 0 ? (
              <div className="meta-text">No tasks in this view.</div>
            ) : (
              tasks.map((task) => (
                <div
                  key={task.id}
                  className={`task-row ${selectedTaskId === task.id ? "selected" : ""}`}
                  onClick={() => setSelectedTaskId(task.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      setSelectedTaskId(task.id);
                    }
                  }}
                >
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <strong>{task.title}</strong>
                    <span className="badge">{task.state}</span>
                  </div>
                  <div className="meta-text" style={{ marginTop: 4 }}>
                    {task.id.slice(0, 12)} · Handoffs: {task.handoff_count}
                    {task.pause_reason ? ` · Paused: ${task.pause_reason}` : ""}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="card stack">
          <h3>Task Detail & Human Approval</h3>
          {!selectedTaskId ? (
            <div className="meta-text">
              Select a task to inspect artifacts, reviews, and approve.
            </div>
          ) : !detail ? (
            <div className="meta-text">Loading task...</div>
          ) : (
            <div className="stack">
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>{detail.task.title}</strong>
                <span className="badge" data-testid="task-detail-state">
                  {detail.task.state}
                </span>
              </div>
              <div>{detail.task.objective}</div>
              <div className="meta-text">
                Policy: {detail.task.completion_policy} · Handoffs: {detail.task.handoff_count}
              </div>

              {actionError && <div className="error-banner">{actionError}</div>}

              <div className="row">
                {(detail.task.state === "REVIEW" || detail.task.state === "SUBMITTED") && (
                  <button
                    type="button"
                    className="success"
                    onClick={() => void handleFinalApprove()}
                  >
                    Approve
                  </button>
                )}
                {detail.task.state === "APPROVED" && (
                  <button
                    type="button"
                    className="primary"
                    onClick={() => void handleCompleteTask()}
                  >
                    Mark Completed
                  </button>
                )}
              </div>

              <div className="stack">
                <strong>Artifacts ({detail.artifacts.length})</strong>
                {detail.artifacts.length === 0 ? (
                  <div className="meta-text">No artifacts submitted yet.</div>
                ) : (
                  detail.artifacts.map((art) => (
                    <div
                      key={art.id}
                      className="event-row row"
                      style={{ justifyContent: "space-between" }}
                    >
                      <div>
                        <div>{art.filename ?? art.id}</div>
                        <div className="meta-text">
                          v{art.canonical_version} · {art.media_type} · {art.size} bytes
                        </div>
                        {art.github_repo_full_name && (
                          <GitHubArtifactGate
                            artifact={art}
                            canApprove={canApproveArtifacts}
                            taskState={detail.task.state}
                            onMerge={() => {
                              if (art.github_head_sha) {
                                setActionError(null);
                                setMergeTarget({
                                  artifactId: art.id,
                                  headSha: art.github_head_sha,
                                });
                              }
                            }}
                          />
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void openArtifact(art.id, art.canonical_version, art.filename ?? art.id)
                        }
                      >
                        Open
                      </button>
                    </div>
                  ))
                )}
              </div>

              <div className="stack">
                <strong>Reviews ({detail.reviews.length})</strong>
                {detail.reviews.length === 0 ? (
                  <div className="meta-text">No peer reviews yet.</div>
                ) : (
                  detail.reviews.map((rev) => (
                    <div key={rev.id} className="event-row">
                      <div className="event-head">
                        <span>{rev.reviewer_id.slice(0, 12)}</span>
                        <span className="badge">{rev.result}</span>
                      </div>
                      <div className="meta-text">
                        Artifact {rev.artifact_id.slice(0, 12)} v{rev.artifact_version}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="stack">
                <strong>Approvals ({detail.approvals.length})</strong>
                {detail.approvals.length === 0 ? (
                  <div className="meta-text">No human approvals recorded yet.</div>
                ) : (
                  detail.approvals.map((app) => (
                    <div key={app.id} className="event-row">
                      <div className="event-head">
                        <span>
                          {app.kind} · {app.actor_type}
                        </span>
                        <span className="badge online">{app.decision}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {artifactPreview && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={artifactPreview.filename}
        >
          <div className="modal stack">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h3 style={{ margin: 0 }}>
                {artifactPreview.filename} (v{artifactPreview.version})
              </h3>
              <button type="button" onClick={() => setArtifactPreview(null)}>
                Close
              </button>
            </div>
            <ArtifactPreviewBody
              contentType={artifactPreview.contentType}
              text={artifactPreview.text}
            />
          </div>
        </div>
      )}

      {mergeTarget && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm GitHub merge"
        >
          <div className="modal stack">
            <h3>Approve & Merge GitHub PR?</h3>
            <div>
              This approves the artifact and asks GitHub to squash-merge the pull request at the
              verified head SHA below. The server rechecks lease coverage, CI, mergeability and SHA
              immediately before merging.
            </div>
            <code className="badge">{mergeTarget.headSha}</code>
            {mergeMutation.error && (
              <div className="error-banner">
                {mergeMutation.error instanceof Error
                  ? mergeMutation.error.message
                  : "Merge failed."}
              </div>
            )}
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button
                type="button"
                disabled={mergeMutation.isPending}
                onClick={() => setMergeTarget(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="success"
                disabled={mergeMutation.isPending}
                onClick={() => mergeMutation.mutate(mergeTarget)}
              >
                {mergeMutation.isPending ? "Merging…" : "Confirm squash merge"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function GitHubArtifactGate({
  artifact,
  canApprove,
  taskState,
  onMerge,
}: {
  artifact: TaskDetailResponse["artifacts"][number];
  canApprove: boolean;
  taskState: string;
  onMerge: () => void;
}) {
  const violations = parseViolationSummary(artifact.github_violation_paths_json);
  const canMerge =
    canApprove &&
    (taskState === "REVIEW" || taskState === "APPROVED") &&
    artifact.github_ci_state === "success" &&
    artifact.github_lease_check === "ok" &&
    artifact.github_mergeable === 1 &&
    Boolean(artifact.github_head_sha) &&
    artifact.github_review_state !== "merged";

  return (
    <div
      className="stack"
      style={{ marginTop: 8, gap: 4 }}
      data-testid={`github-gate-${artifact.id}`}
    >
      <div className="meta-text">
        GitHub PR: {artifact.github_repo_full_name}#{artifact.github_pr_number} · CI:{" "}
        {artifact.github_ci_state ?? "unknown"} · Review:{" "}
        {artifact.github_review_state ?? "unknown"} · Lease:{" "}
        {artifact.github_lease_check ?? "unchecked"} · Mergeable:{" "}
        {artifact.github_mergeable === 1
          ? "yes"
          : artifact.github_mergeable === 0
            ? "no"
            : "unknown"}
      </div>
      {artifact.github_head_sha && (
        <code className="meta-text">Head {artifact.github_head_sha.slice(0, 12)}</code>
      )}
      {violations.total > 0 && (
        <div className="error-banner">
          Lease violations ({violations.total}): {violations.paths.join(", ")}
          {violations.total > violations.paths.length ? " …" : ""}
        </div>
      )}
      {canApprove && artifact.github_review_state !== "merged" && (
        <button type="button" className="success" disabled={!canMerge} onClick={onMerge}>
          Approve & Merge
        </button>
      )}
      {artifact.github_review_state === "merged" && <span className="badge online">Merged</span>}
    </div>
  );
}

function parseViolationSummary(raw: string | null): { paths: string[]; total: number } {
  if (!raw) return { paths: [], total: 0 };
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value))
      return {
        paths: value.filter((item): item is string => typeof item === "string"),
        total: value.length,
      };
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const paths = Array.isArray(record.paths)
        ? record.paths.filter((item): item is string => typeof item === "string")
        : [];
      return { paths, total: typeof record.total === "number" ? record.total : paths.length };
    }
  } catch {
    return { paths: [], total: 0 };
  }
  return { paths: [], total: 0 };
}

function ArtifactPreviewBody({ contentType, text }: { contentType: string; text: string }) {
  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed.kind === "github_pr" && typeof parsed.pr_url === "string") {
        const paths = Array.isArray(parsed.changed_paths) ? parsed.changed_paths : [];
        return (
          <div className="stack">
            <div>
              <strong>GitHub PR: </strong>
              <a href={parsed.pr_url} target="_blank" rel="noreferrer">
                {parsed.pr_url}
              </a>
            </div>
            {typeof parsed.summary === "string" && <div>{parsed.summary}</div>}
            <div className="pill-row">
              {paths.map((p) => (
                <code key={String(p)} className="badge">
                  {String(p)}
                </code>
              ))}
            </div>
            <pre className="code-block">{JSON.stringify(parsed, null, 2)}</pre>
          </div>
        );
      }
    } catch {
      // fall through to raw text
    }
  }
  return <pre className="code-block">{text}</pre>;
}
