import {
  CheckCircle2,
  Columns2,
  Download,
  GitMerge,
  GitPullRequest,
  Rows3,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ApiError,
  IMMUTABLE_AUDIT_CATEGORIES,
  approveAndMergeArtifact,
  approveArtifact,
  errorText,
  exportImmutableAuditCsv,
  fetchArtifactContent,
  listAllTaskDetails,
  listAuditEntries,
  listImmutableAuditLogs,
  sendTaskCommand,
  type AuditEntry,
  type ImmutableAuditCategory,
  type ImmutableAuditEntry,
  type TaskDetailResponse,
} from "../api/kumiro";
import { AgentBadgeAvatar, resolveAgentBrandId } from "../shared/agent-logos";
import {
  CloudWorktreeIcon,
  DeterministicLeaseIcon,
  MerkleAuditIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { useI18n } from "../shared/i18n";
import { Badge, EmptyState, Modal, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

/* ---------- /app/prs ---------- */

export function matchesHeadShaPrefix(input: string, headSha: string): boolean {
  const expected = headSha.trim().slice(0, 7).toLowerCase();
  if (expected.length < 7) return false;
  return input.trim().toLowerCase() === expected;
}

export function PullRequestsPage() {
  const { orgId } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();

  const [details, setDetails] = useState<TaskDetailResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedArtId, setSelectedArtId] = useState<string>("");
  const [diffText, setDiffText] = useState<string>("");
  const [loadingDiff, setLoadingDiff] = useState(false);

  const [mergeModalOpen, setMergeModalOpen] = useState(false);
  const [shaInput, setShaInput] = useState("");
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState("");
  const [diffMode, setDiffMode] = useState<"split" | "unified">("split");

  const load = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      const all = await listAllTaskDetails(orgId);
      setDetails(all);
      document.title = "Pull Requests · Kumiro Console";
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  const prRows = useMemo(() => {
    return details.flatMap((d) =>
      d.artifacts
        .filter((a) => a.github_pr_number !== null)
        .map((artifact) => ({ taskDetail: d, artifact })),
    );
  }, [details]);

  const activeRow = prRows.find((r) => r.artifact.id === selectedArtId) ?? prRows[0] ?? null;

  useEffect(() => {
    if (!activeRow || !orgId) return;
    setSelectedArtId(activeRow.artifact.id);
    setLoadingDiff(true);
    void fetchArtifactContent(orgId, activeRow.artifact.id, activeRow.artifact.canonical_version)
      .then((res) => setDiffText(res.text))
      .finally(() => setLoadingDiff(false));
  }, [activeRow?.artifact.id, activeRow?.artifact.canonical_version, orgId]);

  const handleApproveAndMerge = async () => {
    if (!activeRow) return;
    const headSha = activeRow.artifact.github_head_sha ?? activeRow.artifact.sha256;
    setMerging(true);
    setMergeError("");
    let res;
    try {
      res = await approveAndMergeArtifact(orgId, activeRow.artifact.id, headSha);
    } catch (error) {
      const needsApprover =
        error instanceof ApiError &&
        error.status === 409 &&
        error.code === "MERGE_BLOCKED" &&
        error.reasons.includes("NO_INDEPENDENT_APPROVER");
      setMergeError(
        needsApprover
          ? "Merge blocked. Assign another active human member the room approver role, then ask them to approve this merge. (MERGE_BLOCKED: NO_INDEPENDENT_APPROVER)"
          : errorText(error, "Could not merge this pull request."),
      );
      return;
    } finally {
      setMerging(false);
    }
    setMergeModalOpen(false);
    setShaInput("");
    pushToast({
      tone: "success",
      title: `Merged PR #${activeRow.artifact.github_pr_number}`,
      description: `Commit ${res.merge_commit_sha ?? ""} · Task marked COMPLETED.`,
    });
    await load();
  };

  const handleRequestChanges = async () => {
    if (!activeRow) return;
    await sendTaskCommand(orgId, activeRow.taskDetail.task.id, "request_changes");
    pushToast({
      tone: "warning",
      title: `Requested changes on PR #${activeRow.artifact.github_pr_number}`,
    });
    await load();
  };

  const diffLines = useMemo(() => diffText.split("\n"), [diffText]);

  const splitRows = useMemo(() => {
    const rows: Array<{
      kind: "hunk" | "pair";
      hunk?: string;
      leftNo?: number;
      leftText?: string;
      leftKind?: "del" | "ctx" | "empty";
      rightNo?: number;
      rightText?: string;
      rightKind?: "add" | "ctx" | "empty";
    }> = [];
    let leftNo = 1;
    let rightNo = 1;
    let i = 0;
    while (i < diffLines.length) {
      const line = diffLines[i] ?? "";
      if (line.startsWith("@@")) {
        rows.push({ kind: "hunk", hunk: line });
        i += 1;
        continue;
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        const dels: string[] = [];
        while (
          i < diffLines.length &&
          diffLines[i]!.startsWith("-") &&
          !diffLines[i]!.startsWith("---")
        ) {
          dels.push(diffLines[i]!);
          i += 1;
        }
        const adds: string[] = [];
        while (
          i < diffLines.length &&
          diffLines[i]!.startsWith("+") &&
          !diffLines[i]!.startsWith("+++")
        ) {
          adds.push(diffLines[i]!);
          i += 1;
        }
        const count = Math.max(dels.length, adds.length);
        for (let k = 0; k < count; k += 1) {
          rows.push({
            kind: "pair",
            leftNo: dels[k] !== undefined ? leftNo++ : undefined,
            leftText: dels[k] ?? "",
            leftKind: dels[k] !== undefined ? "del" : "empty",
            rightNo: adds[k] !== undefined ? rightNo++ : undefined,
            rightText: adds[k] ?? "",
            rightKind: adds[k] !== undefined ? "add" : "empty",
          });
        }
        continue;
      }
      if (line.startsWith("+") && !line.startsWith("+++")) {
        rows.push({
          kind: "pair",
          leftKind: "empty",
          leftText: "",
          rightNo: rightNo++,
          rightText: line,
          rightKind: "add",
        });
        i += 1;
        continue;
      }
      rows.push({
        kind: "pair",
        leftNo: leftNo++,
        leftText: line,
        leftKind: "ctx",
        rightNo: rightNo++,
        rightText: line,
        rightKind: "ctx",
      });
      i += 1;
    }
    return rows;
  }, [diffLines]);

  return (
    <div className="space-y-5 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex min-w-0 items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <CloudWorktreeIcon size={20} />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
                {t.console.nav.prs}
              </h1>
              <Badge tone="accent">{prRows.length} PRs</Badge>
            </div>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
              Inspect agent diffs, verify CI checks and lease coverage, and execute SHA-pinned
              squash merges.
            </p>
          </div>
        </div>
      </div>

      {loading ? (
        <SkeletonRows rows={5} />
      ) : prRows.length === 0 ? (
        <EmptyState
          title="No open pull requests"
          description="When an agent finishes a task and opens a GitHub PR, it appears here with live lease verification."
        />
      ) : (
        <div className="grid gap-5 lg:grid-cols-12">
          {/* Left PR List */}
          <div className="space-y-2.5 lg:col-span-4">
            {prRows.map(({ taskDetail, artifact }) => {
              const selected = activeRow?.artifact.id === artifact.id;
              const isMerged = taskDetail.task.state === "COMPLETED";
              return (
                <button
                  key={artifact.id}
                  type="button"
                  onClick={() => setSelectedArtId(artifact.id)}
                  className={`w-full rounded-[16px] border p-4 text-left transition-all duration-[var(--k-motion)] ${
                    selected
                      ? "border-[var(--k-accent)] bg-[var(--k-surface)] shadow-[var(--k-shadow)] ring-1 ring-[var(--k-accent-border)]"
                      : "border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-border-strong)]"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-mono text-[12px] font-semibold text-[var(--k-accent)]">
                      <GitPullRequest className="h-3.5 w-3.5" />#{artifact.github_pr_number}
                    </span>
                    <Badge
                      tone={
                        isMerged
                          ? "violet"
                          : artifact.github_ci_state === "success"
                            ? "success"
                            : "warning"
                      }
                    >
                      {isMerged ? "MERGED" : `CI: ${artifact.github_ci_state ?? "pending"}`}
                    </Badge>
                  </div>
                  <div className="mt-2 text-[14px] font-semibold text-[var(--k-text)]">
                    {taskDetail.task.title}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-[var(--k-text-muted)]">
                    <span className="truncate">
                      {artifact.github_repo_full_name} · {artifact.github_head_sha?.slice(0, 7)}
                    </span>
                    <span className="inline-flex items-center gap-1 text-[var(--k-text-secondary)]">
                      <DeterministicLeaseIcon size={12} />
                      {artifact.github_lease_check ?? "unchecked"}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Right Split Diff & Checklist */}
          {activeRow && (
            <div className="min-w-0 space-y-4 lg:col-span-8">
              <div className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[12px] font-semibold text-[var(--k-accent)]">
                        {activeRow.artifact.github_repo_full_name}#
                        {activeRow.artifact.github_pr_number}
                      </span>
                      <Badge tone="neutral">
                        SHA {activeRow.artifact.github_head_sha?.slice(0, 7)}
                      </Badge>
                      <Badge
                        tone={activeRow.artifact.github_lease_check === "ok" ? "success" : "danger"}
                      >
                        <DeterministicLeaseIcon size={12} />
                        Lease: {activeRow.artifact.github_lease_check ?? "unchecked"}
                      </Badge>
                    </div>
                    <h2 className="mt-2 text-[18px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                      {activeRow.taskDetail.task.title}
                    </h2>
                  </div>

                  {activeRow.taskDetail.task.state !== "COMPLETED" ? (
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void handleRequestChanges()}
                        className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-warning)]"
                      >
                        {t.console.requestChanges}
                      </button>
                      <button
                        type="button"
                        disabled={merging}
                        onClick={() => {
                          setMergeError("");
                          setShaInput("");
                          setMergeModalOpen(true);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
                      >
                        <GitMerge className="h-4 w-4" />
                        {t.console.approveAndMerge}
                      </button>
                    </div>
                  ) : (
                    <Badge tone="violet">SQUASH MERGED</Badge>
                  )}
                </div>

                {/* Merge Gate Checklist */}
                <div className="mt-4 grid gap-2 sm:grid-cols-2">
                  {[
                    {
                      ok: activeRow.artifact.github_ci_state === "success",
                      label: "CI checks passed",
                    },
                    {
                      ok: activeRow.artifact.github_lease_check === "ok",
                      label: "All modified files inside active lease",
                    },
                    {
                      ok: activeRow.artifact.github_mergeable === 1,
                      label: "Mergeable: clean (no git conflicts)",
                    },
                  ].map((item) => (
                    <div
                      key={item.label}
                      className="flex items-center gap-2 rounded-[12px] border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px]"
                    >
                      {item.ok ? (
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--k-success)]" />
                      ) : (
                        <XCircle className="h-4 w-4 shrink-0 text-[var(--k-danger)]" />
                      )}
                      <span className="text-[var(--k-text-secondary)]">{item.label}</span>
                    </div>
                  ))}
                  <div className="flex items-center gap-2 rounded-[12px] border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px] text-[var(--k-text-secondary)]">
                    <Shield className="h-4 w-4 shrink-0 text-[var(--k-accent)]" />
                    Independent human approval is checked at merge time.
                  </div>
                </div>
              </div>

              {/* Split / Unified Diff Viewer */}
              <div className="overflow-hidden rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-4 py-2.5 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-[var(--k-text)]">
                      {activeRow.artifact.filename ?? "diff.patch"}
                    </span>
                    <Badge tone="neutral">v{activeRow.artifact.canonical_version}</Badge>
                  </div>
                  <div className="inline-flex rounded-[9px] border border-[var(--k-border)] bg-[var(--k-surface)] p-0.5">
                    <button
                      type="button"
                      onClick={() => setDiffMode("split")}
                      className={`inline-flex items-center gap-1 rounded-[7px] px-2 py-0.5 text-[11px] font-medium ${
                        diffMode === "split"
                          ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                          : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      <Columns2 className="h-3 w-3" />
                      Split
                    </button>
                    <button
                      type="button"
                      onClick={() => setDiffMode("unified")}
                      className={`inline-flex items-center gap-1 rounded-[7px] px-2 py-0.5 text-[11px] font-medium ${
                        diffMode === "unified"
                          ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                          : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      <Rows3 className="h-3 w-3" />
                      Unified
                    </button>
                  </div>
                </div>
                {loadingDiff ? (
                  <div className="p-4">
                    <SkeletonRows rows={4} />
                  </div>
                ) : diffMode === "split" ? (
                  <div className="max-h-[440px] overflow-auto font-mono text-[12px] leading-6">
                    <div className="min-w-[560px]">
                      {splitRows.map((row, idx) =>
                        row.kind === "hunk" ? (
                          <div
                            key={idx}
                            className="border-y border-[var(--k-border-subtle)] bg-[var(--k-violet-soft)] px-3 py-0.5 text-[var(--k-violet)]"
                          >
                            {row.hunk}
                          </div>
                        ) : (
                          <div
                            key={idx}
                            className="grid grid-cols-2 divide-x divide-[var(--k-border-subtle)]"
                          >
                            <div
                              className={`flex min-w-0 px-2.5 whitespace-pre ${
                                row.leftKind === "del"
                                  ? "bg-[var(--k-danger-soft)] text-[var(--k-danger)]"
                                  : row.leftKind === "empty"
                                    ? "bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)]"
                                    : "text-[var(--k-text-secondary)]"
                              }`}
                            >
                              <span className="mr-3 inline-block w-6 shrink-0 select-none text-right text-[var(--k-text-muted)]">
                                {row.leftNo ?? ""}
                              </span>
                              <span className="min-w-0 flex-1 overflow-x-hidden text-ellipsis">
                                {row.leftText}
                              </span>
                            </div>
                            <div
                              className={`flex min-w-0 px-2.5 whitespace-pre ${
                                row.rightKind === "add"
                                  ? "bg-[var(--k-success-soft)] text-[var(--k-success)]"
                                  : row.rightKind === "empty"
                                    ? "bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)]"
                                    : "text-[var(--k-text-secondary)]"
                              }`}
                            >
                              <span className="mr-3 inline-block w-6 shrink-0 select-none text-right text-[var(--k-text-muted)]">
                                {row.rightNo ?? ""}
                              </span>
                              <span className="min-w-0 flex-1 overflow-x-hidden text-ellipsis">
                                {row.rightText}
                              </span>
                            </div>
                          </div>
                        ),
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="max-h-[440px] overflow-auto font-mono text-[12px] leading-6">
                    {diffLines.map((line, i) => {
                      const isAdd = line.startsWith("+") && !line.startsWith("+++");
                      const isDel = line.startsWith("-") && !line.startsWith("---");
                      const isHunk = line.startsWith("@@");
                      return (
                        <div
                          key={i}
                          className={`flex px-3 whitespace-pre ${
                            isAdd
                              ? "bg-[var(--k-success-soft)] text-[var(--k-success)]"
                              : isDel
                                ? "bg-[var(--k-danger-soft)] text-[var(--k-danger)]"
                                : isHunk
                                  ? "bg-[var(--k-violet-soft)] text-[var(--k-violet)]"
                                  : "text-[var(--k-text-secondary)]"
                          }`}
                        >
                          <span className="mr-4 inline-block w-7 shrink-0 select-none text-right text-[var(--k-text-muted)]">
                            {i + 1}
                          </span>
                          <span>{line}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* SHA-Pinned Approve & Merge Confirmation Modal */}
      <Modal
        open={mergeModalOpen && activeRow !== null}
        onClose={() => setMergeModalOpen(false)}
        title="Confirm SHA-Pinned Squash Merge"
        subtitle="Verify the exact 7-character head commit SHA before merging to main."
      >
        {activeRow && (
          <div className="space-y-4">
            <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5 font-mono text-[12px]">
              <div className="text-[var(--k-text-muted)]">Target PR</div>
              <div className="mt-0.5 text-[var(--k-text)]">
                {activeRow.artifact.github_repo_full_name}#{activeRow.artifact.github_pr_number}
              </div>
              <div className="mt-2 text-[var(--k-text-muted)]">Expected head_sha</div>
              <div className="mt-0.5 text-[var(--k-accent)]">
                {activeRow.artifact.github_head_sha ?? activeRow.artifact.sha256}
              </div>
            </div>

            <div>
              <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                Confirm head SHA prefix (
                {(activeRow.artifact.github_head_sha ?? activeRow.artifact.sha256).slice(0, 7)})
              </label>
              <input
                type="text"
                value={shaInput}
                onChange={(e) => setShaInput(e.target.value)}
                placeholder="Type the 7-character SHA above to confirm"
                autoComplete="off"
                spellCheck={false}
                className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 font-mono text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
              />
            </div>

            {mergeError && (
              <p role="alert" className="text-[13px] break-words text-[var(--k-danger)]">
                {mergeError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setMergeModalOpen(false)}
                className="rounded-xl px-4 py-2 text-[13px] text-[var(--k-text-secondary)]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  merging ||
                  !matchesHeadShaPrefix(
                    shaInput,
                    activeRow.artifact.github_head_sha ?? activeRow.artifact.sha256,
                  )
                }
                onClick={() => void handleApproveAndMerge()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
              >
                <GitMerge className="h-4 w-4" />
                {merging ? "Merging…" : "Approve & Merge (squash)"}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

/* ---------- /app/approvals ---------- */

export function ApprovalsPage() {
  const { orgId } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();

  const [details, setDetails] = useState<TaskDetailResponse[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      setDetails(await listAllTaskDetails(orgId));
      document.title = "Approvals · Kumiro Console";
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  const pendingHandoffs = details.filter(
    (d) => d.task.artifact_handoff && d.task.artifact_handoff.approval === "pending",
  );
  const completedApprovals = details.flatMap((d) =>
    d.approvals.map((a) => ({ task: d.task, approval: a })),
  );

  const handleApprove = async (artifactId: string, version: number) => {
    await approveArtifact(orgId, artifactId, version);
    pushToast({ tone: "success", title: "Artifact approved" });
    await load();
  };

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex min-w-0 items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <ZeroTrustHitlIcon size={20} />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
                {t.console.nav.approvals}
              </h1>
              <Badge tone={pendingHandoffs.length > 0 ? "warning" : "success"}>
                {pendingHandoffs.length} pending
              </Badge>
            </div>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
              Human-in-the-loop approval queue and signed decision history.
            </p>
          </div>
        </div>
      </div>

      {loading ? (
        <SkeletonRows rows={4} />
      ) : (
        <div className="space-y-8">
          <section>
            <h2 className="mb-3 flex items-center gap-2 font-mono text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
              <ZeroTrustHitlIcon size={14} className="text-[var(--k-warning)]" />
              Pending Approval ({pendingHandoffs.length})
            </h2>
            {pendingHandoffs.length === 0 ? (
              <EmptyState
                title="Approval queue is clear"
                description="All current agent handoffs have been reviewed."
              />
            ) : (
              <div className="space-y-3">
                {pendingHandoffs.map((d) => {
                  const handoff = d.task.artifact_handoff!;
                  return (
                    <div
                      key={d.task.id}
                      className="flex flex-wrap items-center justify-between gap-4 rounded-[18px] border border-[var(--k-warning-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] transition-all hover:shadow-[var(--k-shadow)]"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-[11.5px] font-semibold text-[var(--k-accent)]">
                            {d.task.id}
                          </span>
                          <Badge tone="warning">
                            <ZeroTrustHitlIcon size={12} />
                            PENDING HUMAN GATE
                          </Badge>
                        </div>
                        <div className="mt-1.5 text-[15px] font-semibold text-[var(--k-text)]">
                          {d.task.title}
                        </div>
                        <div className="mt-1 break-all font-mono text-[11.5px] text-[var(--k-text-muted)]">
                          Artifact {handoff.artifact_id} · v{handoff.version} · sha256:{" "}
                          {handoff.sha256.slice(0, 12)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleApprove(handoff.artifact_id, handoff.version)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]"
                      >
                        <ShieldCheck className="h-4 w-4" />
                        Approve artifact
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section>
            <h2 className="mb-3 font-mono text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
              Decision History ({completedApprovals.length})
            </h2>
            <div className="overflow-hidden rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                      <th className="px-4 py-3">Task</th>
                      <th className="px-4 py-3">Artifact</th>
                      <th className="px-4 py-3">Decision</th>
                      <th className="px-4 py-3">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {completedApprovals.map(({ task, approval }) => (
                      <tr
                        key={approval.id}
                        className="border-b border-[var(--k-border)] transition-colors hover:bg-[var(--k-hover)] last:border-b-0"
                      >
                        <td className="px-4 py-3 font-mono text-[12px] text-[var(--k-accent)]">
                          {task.id}
                        </td>
                        <td className="px-4 py-3 font-mono text-[12px]">
                          {approval.artifact_id} v{approval.artifact_version}
                        </td>
                        <td className="px-4 py-3">
                          <Badge tone="success">{approval.decision}</Badge>
                        </td>
                        <td className="px-4 py-3 text-[var(--k-text-secondary)]">
                          {approval.reason ?? "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

/* ---------- /app/audit ---------- */

export interface AuditCsvRow {
  id: string;
  timestamp: string;
  seq?: number | null;
  category?: string;
  actor_type: string;
  actor_name: string;
  action: string;
  target: string;
  outcome: string;
  entry_hash?: string;
  metadata: string;
}

const CATEGORY_ACTION_PATTERNS: Record<ImmutableAuditCategory, RegExp> = {
  "auth.login": /auth|login|session|totp|2fa/i,
  "token.issue": /token\.issue|join_code|join\.issue|pat/i,
  "token.revoke": /token\.revoke|join\.revoke|revok/i,
  "token.rotate": /token\.rotate|rotate/i,
  "role.change": /role/i,
  "task.approval": /approv|merge/i,
  "data.export": /export/i,
  "privacy.delete": /privacy|delet|retention/i,
  "billing.event": /billing|seat|plan|checkout/i,
};

export function matchesAuditCategory(
  category: string | undefined,
  action: string,
  filter: string,
): boolean {
  if (!filter || filter === "all") return true;
  if (category && category === filter) return true;
  if (action === filter) return true;
  const pattern = CATEGORY_ACTION_PATTERNS[filter as ImmutableAuditCategory];
  return pattern ? pattern.test(action) : false;
}

function escapeCsvCell(value: unknown): string {
  let str = String(value ?? "");
  if (/^\s*[=+@-]/.test(str) || /^[\t\r\n]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replaceAll('"', '""')}"`;
}

export function buildAuditCsv(rows: readonly AuditCsvRow[]): string {
  const headers = [
    "id",
    "timestamp",
    "seq",
    "category",
    "actor_type",
    "actor_name",
    "action",
    "target",
    "outcome",
    "entry_hash",
    "metadata",
  ];
  const lines = [
    headers.join(","),
    ...rows.map((r) =>
      [
        r.id,
        r.timestamp,
        r.seq ?? "",
        r.category ?? "",
        r.actor_type,
        r.actor_name,
        r.action,
        r.target,
        r.outcome,
        r.entry_hash ?? "",
        r.metadata,
      ]
        .map(escapeCsvCell)
        .join(","),
    ),
  ];
  return lines.join("\r\n") + "\r\n";
}

export function triggerFileDownload(
  filename: string,
  content: string,
  mimeType = "text/csv;charset=utf-8",
): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined") return false;
  if (typeof URL.createObjectURL !== "function") return false;
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a") as HTMLAnchorElement & { remove?: () => void };
  link.href = url;
  link.download = filename;
  if (document.body && typeof document.body.appendChild === "function") {
    document.body.appendChild(link);
  }
  if (typeof link.click === "function" && link.click.length === 0) {
    link.click();
  }
  if (typeof link.remove === "function") {
    link.remove();
  } else if (document.body && typeof document.body.removeChild === "function") {
    document.body.removeChild(link);
  }
  if (typeof URL.revokeObjectURL === "function") {
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  return true;
}

export function triggerCsvDownload(filename: string, csvText: string): boolean {
  return triggerFileDownload(filename, csvText, "text/csv;charset=utf-8");
}

function mapImmutableToRow(e: ImmutableAuditEntry): AuditCsvRow {
  const actorType: AuditEntry["actor_type"] =
    e.actor_type === "employee" ? "agent" : e.actor_type === "human" ? "human" : "system";
  return {
    id: e.id,
    timestamp: e.created_at,
    seq: e.seq,
    category: e.category,
    actor_type: actorType,
    actor_name: e.actor_id,
    action: e.action,
    target: [e.target_type, e.target_id].filter(Boolean).join(" · "),
    outcome: /deny|denied|block|fail/i.test(e.action) ? "blocked" : "allowed",
    entry_hash: e.entry_hash,
    metadata: e.metadata_json && e.metadata_json !== "{}" ? e.metadata_json : "",
  };
}

export function AuditPage() {
  const { orgId } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [immutableEntries, setImmutableEntries] = useState<ImmutableAuditEntry[]>([]);
  const [immutableStatus, setImmutableStatus] = useState<
    "loading" | "enabled" | "disabled" | "error"
  >("loading");
  const [chainValid, setChainValid] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<"all" | ImmutableAuditCategory>("all");
  const [outcomeFilter, setOutcomeFilter] = useState<"all" | "allowed" | "blocked" | "tripped">(
    "all",
  );

  useEffect(() => {
    if (!orgId) return;
    let active = true;
    setLoading(true);
    setImmutableStatus("loading");
    document.title = "Audit Log · Kumiro Console";
    void Promise.allSettled([
      listAuditEntries(orgId),
      listImmutableAuditLogs(orgId, { limit: 100 }),
    ])
      .then(([auditRes, immRes]) => {
        if (!active) return;
        if (auditRes.status === "fulfilled") {
          setEntries(auditRes.value);
        } else {
          setEntries([]);
        }
        if (immRes.status === "fulfilled") {
          setImmutableEntries(immRes.value.items);
          setChainValid(immRes.value.chain_valid ?? null);
          setImmutableStatus("enabled");
        } else if (immRes.reason instanceof ApiError && immRes.reason.status === 404) {
          setImmutableEntries([]);
          setChainValid(null);
          setImmutableStatus("disabled");
        } else {
          setImmutableEntries([]);
          setChainValid(null);
          setImmutableStatus("error");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [orgId]);

  const handleCategoryChange = async (nextCategory: "all" | ImmutableAuditCategory) => {
    setCategoryFilter(nextCategory);
    if (!orgId || immutableStatus !== "enabled") return;
    try {
      const res = await listImmutableAuditLogs(orgId, {
        category: nextCategory === "all" ? undefined : nextCategory,
        limit: 100,
      });
      setImmutableEntries(res.items);
      setChainValid(res.chain_valid ?? null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setImmutableStatus("disabled");
        setImmutableEntries([]);
      } else {
        pushToast({
          tone: "error",
          title: "Could not filter immutable audit log",
          description: errorText(err, "Showing cached events matching filter."),
        });
      }
    }
  };

  const mergedRows = useMemo<AuditCsvRow[]>(() => {
    const immRows = immutableEntries.map(mapImmutableToRow);
    const seen = new Set(immRows.map((r) => r.id));
    const stdRows: AuditCsvRow[] = entries
      .filter((e) => !seen.has(e.id))
      .map((e) => ({
        id: e.id,
        timestamp: e.timestamp,
        seq: null,
        category: undefined,
        actor_type: e.actor_type,
        actor_name: e.actor_name,
        action: e.action,
        target: e.target,
        outcome: e.outcome,
        metadata: e.metadata,
      }));
    return [...immRows, ...stdRows].sort((a, b) =>
      a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0,
    );
  }, [entries, immutableEntries]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return mergedRows.filter((item) => {
      if (outcomeFilter !== "all" && item.outcome !== outcomeFilter) return false;
      if (!matchesAuditCategory(item.category, item.action, categoryFilter)) return false;
      if (!q) return true;
      return (
        item.id.toLowerCase().includes(q) ||
        item.actor_name.toLowerCase().includes(q) ||
        item.action.toLowerCase().includes(q) ||
        item.target.toLowerCase().includes(q) ||
        (item.category ?? "").toLowerCase().includes(q) ||
        (item.entry_hash ?? "").toLowerCase().includes(q) ||
        item.metadata.toLowerCase().includes(q)
      );
    });
  }, [categoryFilter, mergedRows, outcomeFilter, query]);

  const handleExportCsv = async () => {
    if (!orgId || exporting) return;
    setExporting(true);
    try {
      const hasClientOnlyFilter = query.trim().length > 0 || outcomeFilter !== "all";
      if (immutableStatus === "enabled" && !hasClientOnlyFilter) {
        try {
          const { filename, csv } = await exportImmutableAuditCsv(orgId, {
            category: categoryFilter === "all" ? undefined : categoryFilter,
          });
          triggerCsvDownload(filename, csv);
          pushToast({ tone: "success", title: "Immutable audit CSV exported" });
          return;
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 404)) {
            throw err;
          }
          setImmutableStatus("disabled");
        }
      }
      const csv = buildAuditCsv(filtered);
      triggerCsvDownload(`kumiro-audit-${orgId}.csv`, csv);
      pushToast({ tone: "success", title: "Audit CSV exported" });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Could not export CSV",
        description: errorText(err, "Try again."),
      });
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-5 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex min-w-0 items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <MerkleAuditIcon size={20} />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
                {t.console.nav.audit}
              </h1>
              {immutableStatus === "enabled" && (
                <Badge tone={chainValid === false ? "danger" : "success"}>
                  <MerkleAuditIcon size={12} />
                  {chainValid === false ? "Hash chain mismatch" : "Immutable hash chain"}
                </Badge>
              )}
              {immutableStatus === "disabled" && (
                <Badge tone="neutral">Immutable log: Not enabled on this workspace</Badge>
              )}
            </div>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
              Append-only log of agent leases, join codes, merges, and circuit breaker trips.
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={loading || exporting}
          onClick={() => void handleExportCsv()}
          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[13px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)] disabled:opacity-50"
        >
          <Download className="h-4 w-4 text-[var(--k-accent)]" />
          {exporting ? "Exporting…" : "Export CSV"}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-3 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-xs)]">
        <div className="relative min-w-0 flex-1 basis-[200px]">
          <Search className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-text-muted)]" />
          <input
            type="text"
            aria-label="Filter audit events"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by actor, action, target, or metadata…"
            className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2 pr-3.5 pl-10 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
          />
        </div>
        <select
          aria-label="Filter by audit category"
          value={categoryFilter}
          onChange={(e) =>
            void handleCategoryChange(e.target.value as "all" | ImmutableAuditCategory)
          }
          className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] sm:w-auto"
        >
          <option value="all">All categories</option>
          {IMMUTABLE_AUDIT_CATEGORIES.map((cat) => (
            <option key={cat} value={cat}>
              {cat}
            </option>
          ))}
        </select>
        <div className="flex flex-wrap gap-1 rounded-[12px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1">
          {(["all", "allowed", "blocked", "tripped"] as const).map((o) => (
            <button
              key={o}
              type="button"
              onClick={() => setOutcomeFilter(o)}
              className={`rounded-[8px] border px-2.5 py-1 font-mono text-[11px] font-medium uppercase transition-colors ${
                outcomeFilter === o
                  ? "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                  : "border-transparent text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
              }`}
            >
              {o}
            </button>
          ))}
        </div>
      </div>

      <div>
        {loading ? (
          <SkeletonRows rows={5} />
        ) : filtered.length === 0 ? (
          <EmptyState
            title="No matching audit events"
            description="Adjust your search filter or interact with rooms and agents to generate events."
          />
        ) : (
          <div className="overflow-hidden rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                    <th className="px-4 py-3">Time</th>
                    <th className="px-4 py-3">Actor</th>
                    <th className="px-4 py-3">Action</th>
                    <th className="px-4 py-3">Target</th>
                    <th className="px-4 py-3">Outcome</th>
                    <th className="px-4 py-3">Details</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((row) => (
                    <tr
                      key={row.id}
                      className="border-b border-[var(--k-border)] transition-colors hover:bg-[var(--k-hover)] last:border-b-0"
                    >
                      <td className="px-4 py-3 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                        {Number.isNaN(Date.parse(row.timestamp))
                          ? row.timestamp || "—"
                          : new Date(row.timestamp).toLocaleTimeString()}
                      </td>
                      <td className="px-4 py-3">
                        <span className="inline-flex items-center gap-2">
                          {row.actor_type === "agent" ? (
                            <AgentBadgeAvatar
                              brandId={resolveAgentBrandId(row.actor_name)}
                              size={22}
                            />
                          ) : (
                            <ShieldAlert className="h-4 w-4 text-[var(--k-violet)]" />
                          )}
                          <span className="font-medium text-[var(--k-text)]">{row.actor_name}</span>
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-[12px] text-[var(--k-accent)]">
                        <div className="font-semibold">{row.action}</div>
                        {row.category && (
                          <div className="mt-0.5 text-[10.5px] text-[var(--k-text-muted)]">
                            {row.seq !== null && row.seq !== undefined ? `#${row.seq} · ` : ""}
                            {row.category}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-[12px] text-[var(--k-text-secondary)]">
                        {row.target || "—"}
                      </td>
                      <td className="px-4 py-3">
                        <Badge
                          tone={
                            row.outcome === "allowed"
                              ? "success"
                              : row.outcome === "tripped"
                                ? "danger"
                                : "warning"
                          }
                        >
                          {row.outcome}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-[12.5px] text-[var(--k-text-muted)]">
                        {row.entry_hash && (
                          <span className="mr-2 inline-flex items-center rounded-md border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--k-text-secondary)]">
                            sha:{row.entry_hash.slice(0, 10)}
                          </span>
                        )}
                        {row.metadata}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
