import { handoffCanBeApproved } from "../lib/typed-handoff";
import { DagPanel } from "./RecoveryPanels";
import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  RotateCcw,
  ShieldAlert,
  X,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  approveAndMergeArtifact,
  approveArtifact,
  fetchArtifactContent,
  getTask,
  sendTaskCommand,
  type EmployeeSummary,
} from "../api";
import { evaluateMergeGate, formatMergeServerError, type ArtifactRow } from "../lib/merge-gate";
import { formatRelativeTime } from "../lib/time";
import { useToast } from "../lib/toast";
import { BrandGlyph } from "./ui/BrandGlyph";
import { AgentAvatar, ConfirmDialog, ErrorBanner, StatusPill } from "./ui/Primitives";

interface PrReviewPanelProps {
  orgId: string;
  roomId: string;
  taskId: string;
  employees: EmployeeSummary[];
  canApproveArtifacts: boolean;
  currentUserId?: string | null;
  onClose: () => void;
}

interface ParsedPrMetadata {
  prUrl: string | null;
  branch: string | null;
  summary: string | null;
  changedPaths: string[];
  fileStats: Map<string, { additions?: number; deletions?: number }>;
}

function isSafeHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function parsePrArtifactJson(text: string): ParsedPrMetadata {
  const empty: ParsedPrMetadata = {
    prUrl: null,
    branch: null,
    summary: null,
    changedPaths: [],
    fileStats: new Map(),
  };
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const prUrl =
      typeof parsed.pr_url === "string" && isSafeHttpsUrl(parsed.pr_url) ? parsed.pr_url : null;
    const branch =
      typeof parsed.head_ref === "string"
        ? parsed.head_ref
        : typeof parsed.branch === "string"
          ? parsed.branch
          : null;
    const summary = typeof parsed.summary === "string" ? parsed.summary : null;
    const changedPaths = Array.isArray(parsed.changed_paths)
      ? parsed.changed_paths.filter((p): p is string => typeof p === "string")
      : [];
    const fileStats = new Map<string, { additions?: number; deletions?: number }>();
    if (Array.isArray(parsed.files)) {
      for (const entry of parsed.files) {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const rec = entry as Record<string, unknown>;
          const path =
            typeof rec.path === "string"
              ? rec.path
              : typeof rec.filename === "string"
                ? rec.filename
                : null;
          if (path) {
            if (!changedPaths.includes(path)) changedPaths.push(path);
            fileStats.set(path, {
              additions: typeof rec.additions === "number" ? rec.additions : undefined,
              deletions: typeof rec.deletions === "number" ? rec.deletions : undefined,
            });
          }
        }
      }
    }
    return { prUrl, branch, summary, changedPaths, fileStats };
  } catch {
    return empty;
  }
}

export function PrReviewPanel({
  orgId,
  roomId,
  taskId,
  employees,
  canApproveArtifacts,
  currentUserId,
  onClose,
}: PrReviewPanelProps) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [confirmMergeOpen, setConfirmMergeOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [rawPreview, setRawPreview] = useState<{
    title: string;
    contentType: string;
    text: string;
  } | null>(null);

  const detailQuery = useQuery({
    queryKey: ["task", orgId, taskId],
    queryFn: () => getTask(orgId, taskId),
    refetchInterval: 8_000,
  });

  const detail = detailQuery.data;
  const receipt = detail?.task.artifact_handoff;
  const typed = Boolean(detail?.task.typed_handoff_required);
  const canApproveReceipt = detail
    ? handoffCanBeApproved(detail.task.state, canApproveArtifacts, receipt, detail.artifacts)
    : false;

  const primaryPrArtifact: ArtifactRow | null = useMemo(() => {
    if (!detail) return null;
    return (
      detail.artifacts.find(
        (art) =>
          Boolean(art.github_repo_full_name && art.github_pr_number) &&
          (!detail.task.typed_handoff_required ||
            (detail.task.artifact_handoff?.artifact_id === art.id &&
              detail.task.artifact_handoff?.version === art.canonical_version &&
              detail.task.artifact_handoff.sha256 === art.sha256)),
      ) ?? null
    );
  }, [detail]);

  const prContentQuery = useQuery({
    queryKey: [
      "artifact-content",
      orgId,
      primaryPrArtifact?.id,
      primaryPrArtifact?.canonical_version,
    ],
    queryFn: () =>
      fetchArtifactContent(orgId, primaryPrArtifact!.id, primaryPrArtifact!.canonical_version),
    enabled: Boolean(primaryPrArtifact),
  });

  const prMetadata = useMemo(() => {
    if (!prContentQuery.data) {
      return {
        prUrl: null,
        branch: null,
        summary: null,
        changedPaths: [] as string[],
        fileStats: new Map<string, { additions?: number; deletions?: number }>(),
      };
    }
    return parsePrArtifactJson(prContentQuery.data.text);
  }, [prContentQuery.data]);

  const mergeGate = useMemo(() => {
    if (!primaryPrArtifact || !detail) return null;
    return evaluateMergeGate({
      artifact: primaryPrArtifact,
      taskState: detail.task.state,
      canApprove: canApproveArtifacts,
      currentUserId,
    });
  }, [primaryPrArtifact, detail, canApproveArtifacts, currentUserId]);

  const employeeById = useMemo(() => {
    const map = new Map<string, EmployeeSummary>();
    for (const emp of employees) {
      map.set(emp.id, emp);
    }
    return map;
  }, [employees]);

  const mergeMutation = useMutation({
    mutationFn: (input: { artifactId: string; headSha: string }) =>
      approveAndMergeArtifact(orgId, input.artifactId, input.headSha),
    onSuccess: async (result) => {
      setConfirmMergeOpen(false);
      setActionError(null);
      pushToast({
        tone: "success",
        title: "Pull request approved & squash-merged",
        description: result.task_completed
          ? `Merged at ${result.head_sha.slice(0, 7)} and task completed.`
          : "GitHub merged the PR; task completion is finalizing.",
      });
      await queryClient.invalidateQueries({ queryKey: ["task", orgId, taskId] });
      await queryClient.invalidateQueries({ queryKey: ["tasks", orgId, roomId] });
      await queryClient.invalidateQueries({ queryKey: ["leases", orgId, roomId] });
    },
    onError: async (err) => {
      setConfirmMergeOpen(false);
      const readable = formatMergeServerError(err);
      setActionError(readable);
      pushToast({ tone: "error", title: "Merge blocked", description: readable });
      await queryClient.invalidateQueries({ queryKey: ["task", orgId, taskId] });
    },
  });

  const requestChangesMutation = useMutation({
    mutationFn: () => sendTaskCommand(orgId, taskId, "request_revision", null),
    onSuccess: async () => {
      setActionError(null);
      pushToast({
        tone: "info",
        title: "Changes requested",
        description: "Task moved back to REVISION for the agent.",
      });
      await queryClient.invalidateQueries({ queryKey: ["task", orgId, taskId] });
      await queryClient.invalidateQueries({ queryKey: ["tasks", orgId, roomId] });
    },
    onError: (err) => {
      const readable = formatMergeServerError(err);
      setActionError(readable);
      pushToast({ tone: "error", title: "Could not request changes", description: readable });
    },
  });

  const approveNonGitHubMutation = useMutation({
    mutationFn: async () => {
      if (!detail) return;
      if (typed) {
        if (!receipt || !canApproveReceipt)
          throw Error("The displayed handoff is stale or cannot be approved.");
        await sendTaskCommand(orgId, taskId, "approve", null, receipt);
        return;
      }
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
    },
    onSuccess: async () => {
      setActionError(null);
      pushToast({ tone: "success", title: "Task approved" });
      await queryClient.invalidateQueries({ queryKey: ["task", orgId, taskId] });
      await queryClient.invalidateQueries({ queryKey: ["tasks", orgId, roomId] });
    },
    onError: (err) => {
      const readable = formatMergeServerError(err);
      setActionError(readable);
      pushToast({ tone: "error", title: "Approval failed", description: readable });
    },
  });

  const completeTaskMutation = useMutation({
    mutationFn: () => sendTaskCommand(orgId, taskId, "complete", null),
    onSuccess: async () => {
      setActionError(null);
      pushToast({ tone: "success", title: "Task marked completed" });
      await queryClient.invalidateQueries({ queryKey: ["task", orgId, taskId] });
      await queryClient.invalidateQueries({ queryKey: ["tasks", orgId, roomId] });
    },
    onError: (err) => {
      const readable = formatMergeServerError(err);
      setActionError(readable);
    },
  });

  const canRequestChanges = detail?.task.state === "REVIEW";

  // Keyboard shortcuts: A (open 2nd-step confirm for Approve & Merge) and R (Request changes)
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || confirmMergeOpen || rawPreview) return;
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
      if (
        (e.key === "a" || e.key === "A") &&
        mergeGate?.canMerge &&
        primaryPrArtifact?.github_head_sha
      ) {
        e.preventDefault();
        setActionError(null);
        setConfirmMergeOpen(true);
      } else if (
        (e.key === "r" || e.key === "R") &&
        canRequestChanges &&
        !requestChangesMutation.isPending
      ) {
        e.preventDefault();
        requestChangesMutation.mutate();
      } else if (e.key === "Escape") {
        onClose();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    mergeGate?.canMerge,
    primaryPrArtifact?.github_head_sha,
    canRequestChanges,
    requestChangesMutation,
    confirmMergeOpen,
    rawPreview,
    onClose,
  ]);

  async function openArtifactRaw(artifactId: string, version: number, filename: string) {
    try {
      const data = await fetchArtifactContent(orgId, artifactId, version);
      setRawPreview({
        title: `${filename} (v${version})`,
        contentType: data.contentType,
        text: data.text,
      });
    } catch (err) {
      setActionError(formatMergeServerError(err));
    }
  }

  // Merge changed paths from artifact content + violation paths
  const changedFileRows = useMemo(() => {
    const violationSet = new Set(mergeGate?.violations.paths ?? []);
    const allPaths = Array.from(
      new Set([...prMetadata.changedPaths, ...(mergeGate?.violations.paths ?? [])]),
    );
    return allPaths.map((path) => ({
      path,
      inLease: !violationSet.has(path),
      stats: prMetadata.fileStats.get(path) ?? null,
    }));
  }, [prMetadata, mergeGate]);

  const githubPrUrl =
    prMetadata.prUrl ??
    (primaryPrArtifact?.github_repo_full_name && primaryPrArtifact.github_pr_number
      ? `https://github.com/${primaryPrArtifact.github_repo_full_name}/pull/${primaryPrArtifact.github_pr_number}`
      : null);

  if (detailQuery.isLoading) {
    return (
      <div className="flex flex-1 flex-col gap-4 p-5">
        <div className="skeleton h-8 w-80" />
        <div className="grid gap-4 lg:grid-cols-[260px_1fr_290px]">
          <div className="skeleton h-56 w-full" />
          <div className="skeleton h-72 w-full" />
          <div className="skeleton h-56 w-full" />
        </div>
      </div>
    );
  }

  if (detailQuery.error || !detail) {
    return (
      <div className="p-5">
        <ErrorBanner
          message={
            detailQuery.error instanceof Error
              ? detailQuery.error.message
              : "Could not load task details."
          }
          onRetry={() => void detailQuery.refetch()}
        />
      </div>
    );
  }

  const authorId =
    primaryPrArtifact?.creator_id ?? detail.task.assignee_id ?? detail.task.creator_id;
  const authorName = employeeById.get(authorId)?.display_name ?? authorId.slice(0, 12);
  const shortSha = primaryPrArtifact?.github_head_sha?.slice(0, 7) ?? null;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto bg-[var(--bg-canvas)]">
      {/* Header matching Mockup #3 */}
      <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[12px] text-[var(--text-muted)]">
              <button
                type="button"
                onClick={onClose}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                Back to board
              </button>
              <span>/</span>
              <span className="font-mono">{detail.task.id.slice(0, 12)}</span>
              <StatusPill tone="accent" testId="task-detail-state">
                {detail.task.state}
              </StatusPill>
            </div>

            <h2 className="mt-2 mb-0 flex flex-wrap items-center gap-2 text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
              {primaryPrArtifact?.github_pr_number && (
                <span className="font-mono text-[var(--text-muted)]">
                  PR #{primaryPrArtifact.github_pr_number}
                </span>
              )}
              <span>{detail.task.title}</span>
            </h2>

            <DagPanel org={orgId} id={taskId} />
            <div className="mt-2 flex flex-wrap items-center gap-3 text-[12.5px] text-[var(--text-muted)]">
              <div className="flex items-center gap-2">
                <AgentAvatar employeeId={authorId} name={authorName} size="sm" />
                <span className="font-medium text-[var(--text-secondary)]">{authorName}</span>
              </div>
              {primaryPrArtifact?.github_repo_full_name && (
                <span className="font-mono text-[12px]">
                  {primaryPrArtifact.github_repo_full_name}
                </span>
              )}
              <span>Policy: {detail.task.completion_policy}</span>
            </div>
          </div>

          {/* Right chips: Branch + Short SHA + GitHub link + Close */}
          <div className="flex flex-wrap items-center gap-2">
            {prMetadata.branch && (
              <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 py-1 font-mono text-[12px] text-[var(--text-secondary)]">
                <GitBranch className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                {prMetadata.branch}
              </span>
            )}
            {shortSha && (
              <span
                className="inline-flex items-center rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 py-1 font-mono text-[12px] text-[var(--text-primary)]"
                title={primaryPrArtifact?.github_head_sha ?? undefined}
              >
                {shortSha}
              </span>
            )}
            {githubPrUrl && (
              <a
                href={githubPrUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <BrandGlyph id="github" size={14} />
                GitHub
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close review view"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-default)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>

      {/* Main 3-column PR Review Grid */}
      <div className="mx-auto w-full max-w-[1360px] flex-1 space-y-4 p-5">
        {actionError && <ErrorBanner message={actionError} />}

        <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)_300px]">
          {/* LEFT: Verification Checklist */}
          <section
            aria-label="Verification checklist"
            className="h-fit rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]"
          >
            <div className="border-b border-[var(--border-subtle)] px-4 py-3 text-[13px] font-semibold text-[var(--text-primary)]">
              Checklist
            </div>
            {mergeGate ? (
              <ul className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
                {mergeGate.checklist.map((item) => {
                  const Icon =
                    item.tone === "pass" ? CheckCircle2 : item.tone === "fail" ? XCircle : Clock;
                  const color =
                    item.tone === "pass"
                      ? "var(--status-success-fg)"
                      : item.tone === "fail"
                        ? "var(--status-danger-fg)"
                        : "var(--status-warning-fg)";
                  return (
                    <li key={item.id} className="px-4 py-3">
                      <div className="flex items-start gap-2.5">
                        <Icon className="mt-0.5 h-4 w-4 shrink-0" style={{ color }} />
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium text-[var(--text-primary)]">
                            {item.label}
                          </div>
                          <div className="mt-0.5 text-[11.5px] leading-snug text-[var(--text-muted)]">
                            {item.detail}
                          </div>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="space-y-2 p-4 text-[12.5px] text-[var(--text-muted)]">
                <div className="flex items-center gap-2 text-[var(--text-secondary)]">
                  <GitPullRequest className="h-4 w-4" />
                  <span>No GitHub PR linked yet</span>
                </div>
                <p className="m-0 text-[12px]">
                  This task has {detail.artifacts.length} submitted{" "}
                  {detail.artifacts.length === 1 ? "artifact" : "artifacts"}. You can still review
                  and approve it directly.
                </p>
              </div>
            )}
          </section>

          {/* CENTER: Objective, Changed Files & Artifacts */}
          <section className="min-w-0 space-y-4">
            <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4">
              <div className="text-[12px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                Objective
              </div>
              <p className="mt-1.5 mb-0 whitespace-pre-wrap text-[13.5px] text-[var(--text-secondary)]">
                {detail.task.objective}
              </p>
              {prMetadata.summary && (
                <p className="mt-2 mb-0 border-t border-[var(--border-subtle)] pt-2 text-[13px] text-[var(--text-muted)]">
                  {prMetadata.summary}
                </p>
              )}
            </div>

            {primaryPrArtifact && (
              <div className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3">
                  <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                    Changed files ({changedFileRows.length})
                  </span>
                  {mergeGate && mergeGate.violations.total > 0 && (
                    <StatusPill tone="danger">
                      <ShieldAlert className="h-3 w-3" />
                      {mergeGate.violations.total} outside lease
                    </StatusPill>
                  )}
                </div>

                {changedFileRows.length === 0 ? (
                  <div className="px-4 py-6 text-center text-[12.5px] text-[var(--text-muted)]">
                    File diff list not yet returned by API for this PR artifact.
                  </div>
                ) : (
                  <ul className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
                    {changedFileRows.map((row) => (
                      <li
                        key={row.path}
                        style={
                          row.inLease ? undefined : { backgroundColor: "var(--status-danger-bg)" }
                        }
                        className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                          <code className="truncate font-mono text-[12.5px] text-[var(--text-primary)]">
                            {row.path}
                          </code>
                        </div>
                        <div className="flex shrink-0 items-center gap-2.5">
                          <span className="font-mono text-[11.5px]">
                            {row.stats &&
                            (row.stats.additions !== undefined ||
                              row.stats.deletions !== undefined) ? (
                              <>
                                {row.stats.additions !== undefined && (
                                  <span className="text-[var(--status-success-fg)]">
                                    +{row.stats.additions}
                                  </span>
                                )}{" "}
                                {row.stats.deletions !== undefined && (
                                  <span className="text-[var(--status-danger-fg)]">
                                    -{row.stats.deletions}
                                  </span>
                                )}
                              </>
                            ) : (
                              <span
                                className="text-[var(--text-subtle)]"
                                title="Line diff stats not provided by API yet"
                              >
                                +/− n/a
                              </span>
                            )}
                          </span>
                          <StatusPill tone={row.inLease ? "success" : "danger"}>
                            {row.inLease ? "in lease" : "outside lease"}
                          </StatusPill>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* All submitted artifacts */}
            <div className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]">
              <div className="border-b border-[var(--border-subtle)] px-4 py-3 text-[13px] font-semibold text-[var(--text-primary)]">
                Artifacts ({detail.artifacts.length})
              </div>
              {detail.artifacts.length === 0 ? (
                <div className="px-4 py-5 text-[12.5px] text-[var(--text-muted)]">
                  No artifacts submitted for this task yet.
                </div>
              ) : (
                <ul className="m-0 list-none divide-y divide-[var(--border-subtle)] p-0">
                  {detail.artifacts.map((art) => (
                    <li
                      key={art.id}
                      className="flex items-center justify-between gap-3 px-4 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[12.5px] text-[var(--text-primary)]">
                          {art.filename ?? art.id}
                        </div>
                        <div className="text-[11.5px] text-[var(--text-muted)]">
                          v{art.canonical_version} · {art.media_type} · {art.size} bytes
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void openArtifactRaw(
                            art.id,
                            art.canonical_version,
                            art.filename ?? art.id,
                          )
                        }
                        className="rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        Inspect
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          {/* RIGHT: Approve & Merge Actions + Activity */}
          <aside className="space-y-4">
            {typed && (
              <section
                aria-label="Version-bound handoff"
                className="rounded-xl border border-[var(--border-default)] p-4 space-y-2"
              >
                <h3 className="font-semibold">Review this {detail.task.work_kind} handoff</h3>
                <p className="text-sm">
                  {detail.task.work_kind === "support"
                    ? "Approval records a draft for this room. It never sends a reply."
                    : detail.task.work_kind === "media"
                      ? "Approval records this file version. It does not publish or distribute it."
                      : "Handoff approval is separate from merging a pull request."}
                </p>
                {receipt ? (
                  <p className="break-all text-xs">
                    v{receipt.version} · {receipt.approval}
                    <br />
                    SHA-256: <code>{receipt.sha256}</code>
                  </p>
                ) : (
                  <p className="text-sm">Waiting for a submitted artifact.</p>
                )}
                {detail.task.state === "REVIEW" && (
                  <button
                    type="button"
                    className="rounded border px-3 py-2"
                    disabled={!canApproveReceipt || approveNonGitHubMutation.isPending}
                    onClick={() => approveNonGitHubMutation.mutate()}
                  >
                    Approve this version
                  </button>
                )}
              </section>
            )}
            <div
              className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4"
              data-testid={
                primaryPrArtifact ? `github-gate-${primaryPrArtifact.id}` : "task-actions"
              }
            >
              {primaryPrArtifact && mergeGate ? (
                <div className="space-y-2.5">
                  {mergeGate.isMerged ? (
                    <div
                      style={{
                        backgroundColor: "var(--status-success-bg)",
                        borderColor: "var(--status-success-border)",
                        color: "var(--status-success-fg)",
                      }}
                      className="flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-[13px] font-semibold"
                    >
                      <GitMerge className="h-4 w-4" />
                      Merged on GitHub
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={!mergeGate.canMerge || mergeMutation.isPending}
                        onClick={() => {
                          setActionError(null);
                          setConfirmMergeOpen(true);
                        }}
                        style={{
                          backgroundColor: mergeGate.canMerge
                            ? "var(--status-success)"
                            : "var(--bg-elevated)",
                          color: mergeGate.canMerge ? "#ffffff" : "var(--text-muted)",
                        }}
                        className="flex w-full items-center justify-between rounded-lg px-3.5 py-2.5 text-[13.5px] font-semibold transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <span className="inline-flex items-center gap-2">
                          <GitMerge className="h-4 w-4" />
                          Approve &amp; Merge (squash)
                        </span>
                        <kbd className="rounded bg-black/20 px-1.5 py-0.5 font-mono text-[11px]">
                          A
                        </kbd>
                      </button>

                      {!mergeGate.canMerge && mergeGate.disabledReasons.length > 0 && (
                        <ul className="m-0 space-y-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 text-[11.5px] text-[var(--text-muted)]">
                          {mergeGate.disabledReasons.map((reason) => (
                            <li key={reason} className="flex items-start gap-1.5">
                              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--status-warning-fg)]" />
                              <span>{reason}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}

                  <button
                    type="button"
                    disabled={!canRequestChanges || requestChangesMutation.isPending}
                    onClick={() => requestChangesMutation.mutate()}
                    className="flex w-full items-center justify-between rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3.5 py-2 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="inline-flex items-center gap-2">
                      <RotateCcw className="h-3.5 w-3.5" />
                      Request changes
                    </span>
                    <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                      R
                    </kbd>
                  </button>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {!typed &&
                    (detail.task.state === "REVIEW" || detail.task.state === "SUBMITTED") && (
                      <button
                        type="button"
                        disabled={approveNonGitHubMutation.isPending}
                        onClick={() => approveNonGitHubMutation.mutate()}
                        style={{ backgroundColor: "var(--status-success)", color: "#ffffff" }}
                        className="flex w-full items-center justify-center gap-2 rounded-lg px-3.5 py-2.5 text-[13.5px] font-semibold hover:opacity-90 disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-4 w-4" />
                        Approve
                      </button>
                    )}
                  {detail.task.state === "APPROVED" && (
                    <button
                      type="button"
                      disabled={completeTaskMutation.isPending}
                      onClick={() => completeTaskMutation.mutate()}
                      style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                      className="flex w-full items-center justify-center gap-2 rounded-lg px-3.5 py-2.5 text-[13.5px] font-semibold hover:opacity-90 disabled:opacity-50"
                    >
                      Mark Completed
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!canRequestChanges || requestChangesMutation.isPending}
                    onClick={() => requestChangesMutation.mutate()}
                    className="flex w-full items-center justify-between rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3.5 py-2 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="inline-flex items-center gap-2">
                      <RotateCcw className="h-3.5 w-3.5" />
                      Request changes
                    </span>
                    <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                      R
                    </kbd>
                  </button>
                </div>
              )}
            </div>

            {/* Reviews & Approvals Activity */}
            <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4">
              <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                Review Activity ({detail.reviews.length + detail.approvals.length})
              </div>
              {detail.reviews.length === 0 && detail.approvals.length === 0 ? (
                <div className="mt-2.5 text-[12px] text-[var(--text-muted)]">
                  No reviews or approvals recorded yet.
                </div>
              ) : (
                <div className="mt-3 space-y-3">
                  {detail.reviews.map((rev) => {
                    const name =
                      employeeById.get(rev.reviewer_id)?.display_name ??
                      rev.reviewer_id.slice(0, 10);
                    return (
                      <div key={rev.id} className="flex items-start gap-2.5 text-[12.5px]">
                        <AgentAvatar employeeId={rev.reviewer_id} name={name} size="xs" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-[var(--text-primary)]">{name}</span>
                            <span className="text-[11px] text-[var(--text-subtle)]">
                              {formatRelativeTime(rev.created_at)}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[12px] text-[var(--text-muted)]">
                            Peer review:{" "}
                            <strong className="text-[var(--text-secondary)]">{rev.result}</strong>{" "}
                            (v{rev.artifact_version})
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  {detail.approvals.map((app) => (
                    <div key={app.id} className="flex items-start gap-2.5 text-[12.5px]">
                      <AgentAvatar
                        employeeId={app.actor_id}
                        name={app.actor_type === "human" ? "Operator" : app.actor_id.slice(0, 8)}
                        size="xs"
                        isHuman={app.actor_type === "human"}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-[var(--text-primary)]">
                            {app.kind} ({app.actor_type})
                          </span>
                          <span className="text-[11px] text-[var(--text-subtle)]">
                            {formatRelativeTime(app.created_at)}
                          </span>
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5">
                          <StatusPill tone="success">{app.decision}</StatusPill>
                          {app.reason && (
                            <span className="text-[11.5px] text-[var(--text-muted)]">
                              {app.reason}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>
        </div>
      </div>

      {/* 2nd-step SHA confirmation modal for Approve & Merge */}
      {primaryPrArtifact?.github_head_sha && (
        <ConfirmDialog
          open={confirmMergeOpen}
          onOpenChange={setConfirmMergeOpen}
          title={`Approve & Merge PR #${primaryPrArtifact.github_pr_number ?? ""}?`}
          description="This approves the artifact and instructs GitHub to squash-merge at the exact verified head SHA below. The server rechecks CI, file leases, mergeability, and commit SHA immediately before merging."
          confirmLabel="Confirm squash merge"
          confirmTone="success"
          pending={mergeMutation.isPending}
          extraContent={
            <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-code)] px-3 py-2 font-mono text-[12px] text-[#e2e8f0]">
              <div className="text-[10.5px] uppercase tracking-wide text-[#94a3b8]">
                Verified Head SHA
              </div>
              <div className="mt-0.5 break-all" data-testid="confirm-merge-sha">
                {primaryPrArtifact.github_head_sha}
              </div>
            </div>
          }
          onConfirm={() =>
            mergeMutation.mutate({
              artifactId: primaryPrArtifact.id,
              headSha: primaryPrArtifact.github_head_sha!,
            })
          }
        />
      )}

      {/* Raw artifact inspect modal */}
      <Dialog.Root
        open={Boolean(rawPreview)}
        onOpenChange={(open) => {
          if (!open) setRawPreview(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
          <Dialog.Content
            style={{ boxShadow: "var(--shadow-modal)" }}
            className="fixed top-1/2 left-1/2 z-50 flex max-h-[84vh] w-[min(92vw,720px)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5"
          >
            <div className="flex items-center justify-between gap-3">
              <Dialog.Title className="m-0 truncate text-[15px] font-semibold text-[var(--text-primary)]">
                {rawPreview?.title}
              </Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="Close artifact preview"
                  className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </Dialog.Close>
            </div>
            <pre className="mt-3 flex-1 overflow-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-code)] p-3.5 font-mono text-[12px] leading-5 text-[#e2e8f0]">
              {rawPreview?.text}
            </pre>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
