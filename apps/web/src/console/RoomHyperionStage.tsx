import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ExternalLink,
  FileCode2,
  Film,
  GitBranch,
  History,
  Layers,
  MapPin,
  Network,
  Play,
  Plus,
  RefreshCw,
  Share2,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { ApiError } from "../api/kumiro";
import {
  V10_PREVIEW_BRANCHES,
  V10_PREVIEW_BRANCH_DIFF,
  V10_PREVIEW_CHECKPOINTS,
  V10_PREVIEW_FOUNTAIN,
  V10_PREVIEW_KG,
  V10_PREVIEW_SWARMS,
  advanceSwarm,
  createCheckpoint,
  createKgNode,
  createPinTask,
  createRoomBranch,
  createSwarm,
  diffRoomBranch,
  exportFountain,
  importFountain,
  isV10FeatureDisabledError,
  listCheckpoints,
  listSwarms,
  mergeRoomBranch,
  queryKg,
  resolveKgConflict,
  submitSwarmBranch,
  validateLocalizationIcu,
  type V10BranchDiffResponse,
  type V10FountainImportResult,
  type V10IcuValidateResult,
  type V10KgConflict,
  type V10KgEdge,
  type V10KgNode,
  type V10KgNodeKind,
  type V10KgScopeLevel,
  type V10MergePlane,
  type V10RoomBranch,
  type V10RoomCheckpoint,
  type V10SwarmRun,
  type V10SwarmStage,
  type V10SwarmTopology,
} from "../api/v10";
import {
  V9_PREVIEW_FIGMA_PINS,
  formatMicrocentsUsd,
  isV9FeatureDisabledError,
  listRoomFigmaPins,
  publishPublicReplay,
  runRubricEval,
  type FigmaSpatialPinRecord,
  type PublishedPublicReplayResponse,
  type RubricEvalRecord,
} from "../api/v9";
import { CONSOLE_URL } from "../shared/constants";
import { Badge, useToast } from "../shared/ui";

export type HyperionStageMode = "swarm" | "timetravel" | "kg" | "live";

const SWARM_STAGES: readonly V10SwarmStage[] = [
  "fan_out",
  "parallel_execute",
  "critique_debate",
  "synthesize",
  "rubric_eval_gate",
];

const TERMINAL_SWARM_STAGES = new Set<string>(["completed", "failed", "cancelled"]);
const HIDDEN_SUBMIT_BRANCH_STATUSES = new Set<string>([
  "submitted",
  "critiqued",
  "budget_tripped",
  "failed",
]);

function formatMsTimestamp(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  const mins = Math.floor(safe / 60_000);
  const secs = Math.floor((safe % 60_000) / 1000);
  const rem = safe % 1000;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(rem).padStart(3, "0")}`;
}

interface LiveDiffHunk {
  id: string;
  file: string;
  header: string;
  lines: ReadonlyArray<{ kind: "ctx" | "del" | "add"; no: number; text: string }>;
}

const SAMPLE_LIVE_HUNKS: readonly LiveDiffHunk[] = [
  {
    id: "hunk-oauth-1",
    file: "apps/api/src/oauth-route.ts",
    header: "@@ -84,4 +84,6 @@ validateRedirect(uri)",
    lines: [
      { kind: "ctx", no: 84, text: "export function validateRedirect(uri: string) {" },
      { kind: "del", no: 85, text: "  return uri.startsWith('http://127.0.0.1');" },
      { kind: "add", no: 85, text: "  const parsed = new URL(uri);" },
      {
        kind: "add",
        no: 86,
        text: "  return parsed.hostname === '127.0.0.1' && parsed.protocol === 'http:';",
      },
      { kind: "ctx", no: 87, text: "}" },
    ],
  },
  {
    id: "hunk-lease-2",
    file: "apps/api/src/lease-guard.ts",
    header: "@@ -41,3 +41,5 @@ assertWriteLease(path)",
    lines: [
      { kind: "del", no: 41, text: "  if (!lease) return true;" },
      {
        kind: "add",
        no: 41,
        text: "  if (!lease || lease.expired) throw new LeaseFencedError(path);",
      },
      { kind: "add", no: 42, text: "  return verifyEpoch(lease.epoch);" },
    ],
  },
];

function PreviewPill({ flag }: { flag: string }) {
  return (
    <div
      role="status"
      data-testid="v10-stage-preview-banner"
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-2 text-[11.5px] text-[var(--k-text)]"
    >
      <span className="font-medium">V10 Architecture Preview</span>
      <code translate="no" className="notranslate font-mono text-[10.5px] text-[var(--k-accent)]">
        {flag}
      </code>
    </div>
  );
}

function DagSvgCanvas({
  nodes,
  edges,
}: {
  nodes: Array<{ id: string; label: string; sub: string; state: string }>;
  edges: Array<{ from: string; to: string }>;
}) {
  if (nodes.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)]/50 p-3 text-[12px] text-[var(--k-text-muted)]">
        No DAG nodes yet. Launch a Swarm run or add room tasks with dependencies.
      </div>
    );
  }

  const width = 460;
  const colWidth = width / Math.max(1, Math.min(3, nodes.length));
  const rowHeight = 68;
  const positioned = nodes.map((node, idx) => {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    const x = Math.round(col * colWidth + colWidth / 2);
    const y = 34 + row * rowHeight;
    return { ...node, x, y };
  });
  const byId = new Map(positioned.map((n) => [n.id, n]));
  const totalHeight = Math.max(84, (Math.floor((nodes.length - 1) / 3) + 1) * rowHeight + 24);

  const effectiveEdges =
    edges.length > 0
      ? edges.filter((e) => byId.has(e.from) && byId.has(e.to))
      : positioned.slice(1).map((n, i) => ({
          from: positioned[i]!.id,
          to: n.id,
        }));

  return (
    <div className="overflow-x-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-bg)] p-2">
      <svg
        viewBox={`0 0 ${width} ${totalHeight}`}
        role="img"
        aria-label="Swarm and task dependency DAG graph"
        data-testid="v10-dag-svg"
        className="h-auto w-full min-w-[300px]"
      >
        <defs>
          <marker
            id="v10-dag-arrow"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--k-accent)" />
          </marker>
        </defs>
        {effectiveEdges.map((edge, idx) => {
          const from = byId.get(edge.from);
          const to = byId.get(edge.to);
          if (!from || !to) return null;
          const midX = Math.round((from.x + to.x) / 2);
          const midY = Math.round((from.y + to.y) / 2) - 10;
          return (
            <path
              key={`${edge.from}-${edge.to}-${idx}`}
              d={`M ${from.x} ${from.y} Q ${midX} ${midY} ${to.x} ${to.y}`}
              fill="none"
              stroke="var(--k-accent)"
              strokeWidth="1.75"
              strokeOpacity="0.72"
              markerEnd="url(#v10-dag-arrow)"
            />
          );
        })}
        {positioned.map((node) => {
          const isDone =
            node.state === "COMPLETED" || node.state === "submitted" || node.state === "completed";
          const isBad = node.state === "FAILED" || node.state === "BLOCKED";
          const strokeColor = isDone
            ? "var(--k-success)"
            : isBad
              ? "var(--k-danger)"
              : "var(--k-accent)";
          return (
            <g key={node.id} transform={`translate(${node.x - 66}, ${node.y - 22})`}>
              <rect
                width="132"
                height="44"
                rx="10"
                fill="var(--k-surface)"
                stroke={strokeColor}
                strokeWidth="1.5"
              />
              <text
                x="10"
                y="18"
                fontSize="10.5"
                fontWeight="600"
                fill="var(--k-text)"
                fontFamily="var(--k-font-sans)"
              >
                {node.label.slice(0, 17)}
              </text>
              <text
                x="10"
                y="33"
                fontSize="9"
                fill="var(--k-text-muted)"
                fontFamily="var(--k-font-mono)"
              >
                {node.sub.slice(0, 19)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function RoomHyperionStage({
  mode,
  orgId,
  roomId,
  roomName,
  graph,
  onTasksChanged,
  onNavigateBranch,
}: {
  mode: HyperionStageMode;
  orgId: string;
  roomId: string;
  roomName: string;
  graph: {
    nodes: Array<{ id: string; key: string; title: string; state: string }>;
    edges: Array<{ from: string; to: string }>;
  };
  onTasksChanged?: () => void;
  onNavigateBranch?: (branchRoomId: string) => void;
}) {
  const { pushToast } = useToast();

  // --- Mode 1: Swarm & DAG ---
  const [swarms, setSwarms] = useState<V10SwarmRun[]>([]);
  const [swarmPreview, setSwarmPreview] = useState(false);
  const [swarmLoading, setSwarmLoading] = useState(false);
  const [swarmGoal, setSwarmGoal] = useState("");
  const [swarmTopology, setSwarmTopology] = useState<V10SwarmTopology>("fan_out_debate_synthesize");
  const [swarmBudgetUsd, setSwarmBudgetUsd] = useState("0.50");
  const [branchGlobsA, setBranchGlobsA] = useState("apps/web/src/console/**");
  const [branchGlobsB, setBranchGlobsB] = useState("apps/web/src/test/**");
  const [swarmBusy, setSwarmBusy] = useState(false);

  // --- Mode 2: Time-Travel ---
  const [checkpoints, setCheckpoints] = useState<V10RoomCheckpoint[]>([]);
  const [branches, setBranches] = useState<V10RoomBranch[]>([]);
  const [ttPreview, setTtPreview] = useState(false);
  const [cpLabel, setCpLabel] = useState("");
  const [cpDesc, setCpDesc] = useState("");
  const [branchName, setBranchName] = useState("");
  const [branchMode, setBranchMode] = useState<"speculative" | "parallel">("speculative");
  const [selectedCheckpointId, setSelectedCheckpointId] = useState("");
  const [selectedBranchRoomId, setSelectedBranchRoomId] = useState("");
  const [branchDiff, setBranchDiff] = useState<V10BranchDiffResponse | null>(null);
  const [mergePlanes, setMergePlanes] = useState<Record<V10MergePlane, boolean>>({
    crdt_docs: true,
    artifacts: true,
    tasks: true,
    memory_kg: true,
  });
  const [mergeReceipt, setMergeReceipt] = useState<string | null>(null);
  const [ttBusy, setTtBusy] = useState(false);

  // --- Mode 3: Knowledge Graph v2 ---
  const [kgNodes, setKgNodes] = useState<V10KgNode[]>([]);
  const [kgEdges, setKgEdges] = useState<V10KgEdge[]>([]);
  const [kgConflicts, setKgConflicts] = useState<V10KgConflict[]>([]);
  const [kgPreview, setKgPreview] = useState(false);
  const [kgSearch, setKgSearch] = useState("");
  const [kgKindFilter, setKgKindFilter] = useState<string>("all");
  const [kgInherited, setKgInherited] = useState(true);
  const [newKgKind, setNewKgKind] = useState<V10KgNodeKind>("decision");
  const [newKgScope, setNewKgScope] = useState<V10KgScopeLevel>("room");
  const [newKgSlug, setNewKgSlug] = useState("");
  const [newKgTitle, setNewKgTitle] = useState("");
  const [newKgContent, setNewKgContent] = useState("");
  const [conflictRationale, setConflictRationale] = useState(
    "Approved latest room architecture ADR.",
  );
  const [kgBusy, setKgBusy] = useState(false);

  // --- Mode 4: Live Stage ---
  const [hunkDecisions, setHunkDecisions] = useState<Record<string, "accepted" | "rejected">>({});
  const [fountain, setFountain] = useState<V10FountainImportResult>(V10_PREVIEW_FOUNTAIN);
  const [fountainDraft, setFountainDraft] = useState(V10_PREVIEW_FOUNTAIN.fountain_text);
  const [pins, setPins] = useState<FigmaSpatialPinRecord[]>([]);
  const [selectedPinId, setSelectedPinId] = useState("");
  const [createdPinTaskId, setCreatedPinTaskId] = useState<string | null>(null);
  const [lastEval, setLastEval] = useState<RubricEvalRecord | null>(null);
  const [publishedReplay, setPublishedReplay] = useState<PublishedPublicReplayResponse | null>(
    null,
  );
  const [icuResult, setIcuResult] = useState<V10IcuValidateResult | null>(null);
  const [livePreview, setLivePreview] = useState(false);
  const [liveBusy, setLiveBusy] = useState<string | null>(null);

  const loadSwarms = useCallback(async () => {
    if (!orgId || !roomId) return;
    setSwarmLoading(true);
    try {
      const res = await listSwarms(orgId, roomId);
      setSwarms(res.swarms);
      setSwarmPreview(false);
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        setSwarms([...V10_PREVIEW_SWARMS]);
        setSwarmPreview(true);
      }
    } finally {
      setSwarmLoading(false);
    }
  }, [orgId, roomId]);

  const loadTimeTravel = useCallback(async () => {
    if (!orgId || !roomId) return;
    try {
      const res = await listCheckpoints(orgId, roomId);
      setCheckpoints(res.checkpoints);
      setBranches(res.branches);
      setSelectedCheckpointId((prev) => prev || res.checkpoints[0]?.id || "");
      const firstBranch = res.branches[0]?.branch_room_id || "";
      setSelectedBranchRoomId((prev) => prev || firstBranch);
      setTtPreview(false);
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        setCheckpoints([...V10_PREVIEW_CHECKPOINTS]);
        setBranches([...V10_PREVIEW_BRANCHES]);
        setSelectedCheckpointId(V10_PREVIEW_CHECKPOINTS[0]?.id ?? "");
        setSelectedBranchRoomId(V10_PREVIEW_BRANCHES[0]?.branch_room_id ?? "");
        setBranchDiff(V10_PREVIEW_BRANCH_DIFF);
        setTtPreview(true);
      }
    }
  }, [orgId, roomId]);

  const loadKg = useCallback(async () => {
    if (!orgId || !roomId) return;
    try {
      const res = await queryKg(orgId, roomId, {
        q: kgSearch.trim() || undefined,
        kind: kgKindFilter === "all" ? undefined : kgKindFilter,
        include_inherited: kgInherited,
      });
      setKgNodes(res.nodes);
      setKgEdges(res.edges);
      setKgConflicts(res.conflicts);
      setKgPreview(false);
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const q = kgSearch.trim().toLowerCase();
        const filtered = V10_PREVIEW_KG.nodes.filter((n) => {
          if (kgKindFilter !== "all" && n.kind !== kgKindFilter) return false;
          if (!kgInherited && n.scope_level !== "room") return false;
          if (q) {
            return (
              n.title.toLowerCase().includes(q) ||
              n.content.toLowerCase().includes(q) ||
              n.key_slug.toLowerCase().includes(q)
            );
          }
          return true;
        });
        setKgNodes(filtered);
        setKgEdges([...V10_PREVIEW_KG.edges]);
        setKgConflicts([...V10_PREVIEW_KG.conflicts]);
        setKgPreview(true);
      }
    }
  }, [kgInherited, kgKindFilter, kgSearch, orgId, roomId]);

  const loadLiveStage = useCallback(async () => {
    if (!orgId || !roomId) return;
    try {
      const loadedPins = await listRoomFigmaPins(orgId, roomId);
      setPins(loadedPins);
      setSelectedPinId((prev) =>
        loadedPins.some((p) => p.id === prev) ? prev : (loadedPins[0]?.id ?? ""),
      );
      setLivePreview(false);
    } catch (err) {
      if (isV9FeatureDisabledError(err) || isV10FeatureDisabledError(err)) {
        setPins([...V9_PREVIEW_FIGMA_PINS]);
        setSelectedPinId((prev) => prev || V9_PREVIEW_FIGMA_PINS[0]?.id || "");
        setLivePreview(true);
      }
    }
  }, [orgId, roomId]);

  useEffect(() => {
    if (mode === "swarm") void loadSwarms();
    else if (mode === "timetravel") void loadTimeTravel();
    else if (mode === "kg") void loadKg();
    else if (mode === "live") void loadLiveStage();
  }, [loadKg, loadLiveStage, loadSwarms, loadTimeTravel, mode]);

  useEffect(() => {
    if (mode !== "timetravel" || !selectedBranchRoomId || !orgId || !roomId || ttPreview) return;
    void diffRoomBranch(orgId, roomId, selectedBranchRoomId)
      .then((res) => setBranchDiff(res))
      .catch((err) => {
        if (isV10FeatureDisabledError(err)) setBranchDiff(V10_PREVIEW_BRANCH_DIFF);
      });
  }, [mode, orgId, roomId, selectedBranchRoomId, ttPreview]);

  // --- Swarm handlers ---
  const handleCreateSwarm = async (e: FormEvent) => {
    e.preventDefault();
    if (!swarmGoal.trim() || swarmBusy) return;
    setSwarmBusy(true);
    const budgetMicrocents = Math.max(
      1_000_000,
      Math.round((Number.parseFloat(swarmBudgetUsd) || 0.5) * 100_000_000),
    );
    const half = Math.floor(budgetMicrocents / 2);
    try {
      const { swarm } = await createSwarm(orgId, roomId, {
        goal: swarmGoal.trim(),
        topology: swarmTopology,
        total_budget_microcents: budgetMicrocents,
        max_rounds: 3,
        branches: [
          {
            branch_key: "exec-a",
            title: "Primary implementation",
            lease_globs: branchGlobsA
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
            allocated_microcents: half,
            role: "executor",
          },
          {
            branch_key: "critic-b",
            title: "Adversarial review & tests",
            lease_globs: branchGlobsB
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
            allocated_microcents: budgetMicrocents - half,
            role: "critic",
          },
        ],
      });
      setSwarms((prev) => [swarm, ...prev]);
      setSwarmGoal("");
      setSwarmPreview(false);
      pushToast({ tone: "success", title: `Launched Swarm (${swarm.branches.length} branches)` });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const previewRun: V10SwarmRun = {
          ...V10_PREVIEW_SWARMS[0]!,
          id: `swm_local_${Date.now()}`,
          goal: swarmGoal.trim(),
          topology: swarmTopology,
          stage: "fan_out",
          total_budget_microcents: budgetMicrocents,
          spent_microcents: 0,
        };
        setSwarms((prev) => [previewRun, ...prev]);
        setSwarmGoal("");
        setSwarmPreview(true);
        pushToast({ tone: "info", title: "Preview Swarm launched (V10 flag off)" });
      } else {
        pushToast({
          tone: "error",
          title: err instanceof Error ? err.message : "Could not launch Swarm",
        });
      }
    } finally {
      setSwarmBusy(false);
    }
  };

  const handleAdvanceSwarm = async (swarm: V10SwarmRun) => {
    if (swarmBusy) return;
    setSwarmBusy(true);
    try {
      const res = await advanceSwarm(orgId, roomId, swarm.id, {
        synthesis_summary: `Synthesized round ${swarm.round} for ${swarm.goal}`,
      });
      setSwarms((prev) => prev.map((s) => (s.id === swarm.id ? res.swarm : s)));
      pushToast({ tone: "success", title: `Swarm advanced to ${res.swarm.stage}` });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const idx = SWARM_STAGES.indexOf(swarm.stage);
        const nextStage: V10SwarmStage =
          idx >= 0 && idx < SWARM_STAGES.length - 1 ? SWARM_STAGES[idx + 1]! : "completed";
        setSwarms((prev) => prev.map((s) => (s.id === swarm.id ? { ...s, stage: nextStage } : s)));
        pushToast({ tone: "info", title: `Preview Swarm advanced -> ${nextStage}` });
      } else {
        pushToast({
          tone: "error",
          title: err instanceof Error ? err.message : "Advance blocked",
        });
      }
    } finally {
      setSwarmBusy(false);
    }
  };

  const handleSubmitBranch = async (swarmId: string, branchId: string) => {
    if (swarmBusy) return;
    setSwarmBusy(true);
    try {
      const res = await submitSwarmBranch(orgId, roomId, swarmId, branchId, {
        summary: "Branch verified inside isolated worktree.",
        spent_microcents: 0,
      });
      setSwarms((prev) => prev.map((s) => (s.id === swarmId ? res.swarm : s)));
      pushToast({ tone: "success", title: `Submitted branch ${res.branch.branch_key}` });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        setSwarms((prev) =>
          prev.map((s) =>
            s.id === swarmId
              ? {
                  ...s,
                  branches: s.branches.map((b) =>
                    b.id === branchId
                      ? { ...b, status: "submitted", spent_microcents: b.allocated_microcents }
                      : b,
                  ),
                }
              : s,
          ),
        );
        pushToast({ tone: "info", title: "Branch marked submitted (preview)" });
      } else {
        pushToast({
          tone: "error",
          title: err instanceof Error ? err.message : "Submit branch failed",
        });
      }
    } finally {
      setSwarmBusy(false);
    }
  };

  // --- Time-Travel handlers ---
  const handleCreateCheckpoint = async (e: FormEvent) => {
    e.preventDefault();
    if (!cpLabel.trim() || ttBusy) return;
    setTtBusy(true);
    try {
      const { checkpoint } = await createCheckpoint(orgId, roomId, {
        label: cpLabel.trim(),
        ...(cpDesc.trim() ? { description: cpDesc.trim() } : {}),
      });
      setCheckpoints((prev) => [checkpoint, ...prev]);
      setSelectedCheckpointId(checkpoint.id);
      setCpLabel("");
      setCpDesc("");
      pushToast({
        tone: "success",
        title: `Checkpoint "${checkpoint.label}" @ seq ${checkpoint.at_seq}`,
      });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const localCp: V10RoomCheckpoint = {
          id: `chk_local_${Date.now()}`,
          room_id: roomId,
          label: cpLabel.trim(),
          description: cpDesc.trim() || null,
          at_seq: (checkpoints[0]?.at_seq ?? 100) + 1,
          events_merkle_root: "sha256:7f19c8e2a04b",
          tasks_count: 6,
          memory_count: 14,
          artifacts_count: 4,
          created_at: new Date().toISOString(),
        };
        setCheckpoints((prev) => [localCp, ...prev]);
        setSelectedCheckpointId(localCp.id);
        setCpLabel("");
        setCpDesc("");
        setTtPreview(true);
        pushToast({ tone: "info", title: `Preview checkpoint "${localCp.label}" created` });
      } else {
        pushToast({
          tone: "error",
          title: err instanceof Error ? err.message : "Failed to create checkpoint",
        });
      }
    } finally {
      setTtBusy(false);
    }
  };

  const handleCreateBranch = async (e: FormEvent) => {
    e.preventDefault();
    const targetCpId = selectedCheckpointId || checkpoints[0]?.id;
    if (!targetCpId || !branchName.trim() || ttBusy) return;
    setTtBusy(true);
    try {
      const res = await createRoomBranch(orgId, roomId, targetCpId, {
        name: branchName.trim(),
        branch_mode: branchMode,
      });
      setBranches((prev) => [res.branch, ...prev]);
      setSelectedBranchRoomId(res.branch_room_id);
      setBranchName("");
      pushToast({ tone: "success", title: `Opened ${branchMode} branch "${res.branch.name}"` });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const localBranch: V10RoomBranch = {
          id: `rbr_local_${Date.now()}`,
          parent_room_id: roomId,
          branch_room_id: `room_spec_${Date.now()}`,
          checkpoint_id: targetCpId,
          name: branchName.trim(),
          branch_mode: branchMode,
          status: "active",
          created_at: new Date().toISOString(),
        };
        setBranches((prev) => [localBranch, ...prev]);
        setSelectedBranchRoomId(localBranch.branch_room_id);
        setBranchDiff({ ...V10_PREVIEW_BRANCH_DIFF, branch: localBranch });
        setBranchName("");
        setTtPreview(true);
        pushToast({ tone: "info", title: `Preview branch "${localBranch.name}" created` });
      } else {
        pushToast({
          tone: "error",
          title: err instanceof Error ? err.message : "Failed to branch room",
        });
      }
    } finally {
      setTtBusy(false);
    }
  };

  const handleMergePlanes = async () => {
    const targetBranchId = selectedBranchRoomId || branches[0]?.branch_room_id;
    const chosenPlanes = (Object.keys(mergePlanes) as V10MergePlane[]).filter(
      (p) => mergePlanes[p],
    );
    if (!targetBranchId || chosenPlanes.length === 0 || ttBusy) return;
    setTtBusy(true);
    try {
      const res = await mergeRoomBranch(orgId, roomId, targetBranchId, {
        planes: chosenPlanes,
        resolution_strategy: "prefer_branch",
      });
      setMergeReceipt(res.merge_receipt_sha256);
      setBranches((prev) =>
        prev.map((b) => (b.branch_room_id === targetBranchId ? { ...b, status: "merged" } : b)),
      );
      pushToast({
        tone: "success",
        title: `Merged ${chosenPlanes.length} plane(s) · ${res.merge_receipt_sha256.slice(0, 16)}`,
      });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        setMergeReceipt("sha256:9f41c8a0e712preview");
        setBranches((prev) =>
          prev.map((b) => (b.branch_room_id === targetBranchId ? { ...b, status: "merged" } : b)),
        );
        pushToast({ tone: "info", title: `Preview merge applied (${chosenPlanes.join(", ")})` });
      } else {
        pushToast({
          tone: "error",
          title: err instanceof Error ? err.message : "Merge failed",
        });
      }
    } finally {
      setTtBusy(false);
    }
  };

  // --- Knowledge Graph handlers ---
  const handleCreateKgNode = async (e: FormEvent) => {
    e.preventDefault();
    if (!newKgTitle.trim() || !newKgContent.trim() || kgBusy) return;
    setKgBusy(true);
    const normalizedTitleSlug = newKgTitle
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/g, "");
    const slug =
      (newKgSlug.trim() || normalizedTitleSlug).replace(/^-+|-+$/g, "") || `node-${Date.now()}`;
    try {
      const res = await createKgNode(orgId, roomId, {
        kind: newKgKind,
        scope_level: newKgScope,
        key_slug: slug,
        title: newKgTitle.trim(),
        content: newKgContent.trim(),
      });
      setKgNodes((prev) => [res.node, ...prev]);
      if (res.detected_conflicts.length > 0) {
        setKgConflicts((prev) => [...res.detected_conflicts, ...prev]);
      }
      setNewKgSlug("");
      setNewKgTitle("");
      setNewKgContent("");
      pushToast({ tone: "success", title: `Added KG ${res.node.kind}: ${res.node.title}` });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const localNode: V10KgNode = {
          id: `kgn_local_${Date.now()}`,
          kind: newKgKind,
          scope_level: newKgScope,
          key_slug: slug,
          title: newKgTitle.trim(),
          content: newKgContent.trim(),
        };
        setKgNodes((prev) => [localNode, ...prev]);
        setNewKgSlug("");
        setNewKgTitle("");
        setNewKgContent("");
        setKgPreview(true);
        pushToast({ tone: "info", title: `Preview KG node "${localNode.title}" recorded` });
      } else {
        pushToast({
          tone: "error",
          title: err instanceof Error ? err.message : "Failed to create KG node",
        });
      }
    } finally {
      setKgBusy(false);
    }
  };

  const handleResolveConflict = async (conflict: V10KgConflict, winningNodeId: string) => {
    if (kgBusy || !winningNodeId.trim()) return;
    setKgBusy(true);
    try {
      const res = await resolveKgConflict(orgId, roomId, conflict.id, {
        winning_node_id: winningNodeId,
        rationale: conflictRationale.trim() || "Operator conflict resolution",
      });
      setKgConflicts((prev) => prev.map((c) => (c.id === conflict.id ? res.conflict : c)));
      pushToast({ tone: "success", title: `Resolved KG conflict on ${conflict.key_slug}` });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        setKgConflicts((prev) =>
          prev.map((c) =>
            c.id === conflict.id
              ? {
                  ...c,
                  status: "resolved",
                  winning_node_id: winningNodeId,
                  rationale: conflictRationale,
                }
              : c,
          ),
        );
        pushToast({ tone: "info", title: `Preview conflict "${conflict.key_slug}" resolved` });
      } else {
        pushToast({
          tone: "error",
          title: err instanceof Error ? err.message : "Could not resolve conflict",
        });
      }
    } finally {
      setKgBusy(false);
    }
  };

  // --- Live Stage handlers ---
  const handleImportFountain = async () => {
    if (!fountainDraft.trim() || liveBusy) return;
    setLiveBusy("fountain");
    try {
      const res = await importFountain(orgId, roomId, {
        fountain_text: fountainDraft,
        title: `${roomName} Screenplay`,
      });
      setFountain(res);
      pushToast({ tone: "success", title: `Imported ${res.cues.length} screenplay cues` });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const lines = fountainDraft.split("\n").filter((l) => l.trim().length > 0);
        setFountain({
          title: `${roomName} Screenplay`,
          fountain_text: fountainDraft,
          cues: [
            {
              id: "cue_preview_imported",
              scene_heading: lines[0] ?? "INT. ROOM - DAY",
              speaker: lines[1] ?? "OPERATOR",
              dialogue: lines.slice(2).join(" ") || "Imported Fountain beat preview.",
              start_ms: 0,
              end_ms: 4200,
            },
          ],
        });
        setLivePreview(true);
        pushToast({ tone: "info", title: "Parsed Fountain script locally (V10 flag off)" });
      } else {
        pushToast({ tone: "error", title: "Failed to import Fountain script" });
      }
    } finally {
      setLiveBusy(null);
    }
  };

  const handleExportFountain = async () => {
    if (liveBusy) return;
    setLiveBusy("export");
    try {
      const exported = await exportFountain(orgId, roomId);
      setFountainDraft(exported);
      pushToast({ tone: "success", title: "Exported canonical .fountain screenplay" });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        setFountainDraft(fountain.fountain_text);
        pushToast({ tone: "info", title: "Loaded preview .fountain export" });
      } else {
        pushToast({ tone: "error", title: "Could not export .fountain" });
      }
    } finally {
      setLiveBusy(null);
    }
  };

  const selectedPin = useMemo(
    () => pins.find((p) => p.id === selectedPinId) ?? pins[0] ?? null,
    [pins, selectedPinId],
  );

  const handleCreatePinTask = async () => {
    if (!selectedPin || liveBusy) return;
    setLiveBusy("pin");
    try {
      const res = await createPinTask(orgId, roomId, selectedPin.id, {
        title: `[Pin ${selectedPin.x_pct}%,${selectedPin.y_pct}%] ${selectedPin.comment}`.slice(
          0,
          120,
        ),
      });
      setCreatedPinTaskId(res.task_id);
      onTasksChanged?.();
      pushToast({ tone: "success", title: `Created task ${res.task_id} from spatial pin` });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const localId = `tsk_pin_${selectedPin.id}`;
        setCreatedPinTaskId(localId);
        setLivePreview(true);
        pushToast({ tone: "info", title: `Preview spatial pin task ${localId} queued` });
      } else {
        pushToast({ tone: "error", title: "Failed to create task from spatial pin" });
      }
    } finally {
      setLiveBusy(null);
    }
  };

  const handleRunRubricEval = async () => {
    if (liveBusy) return;
    setLiveBusy("eval");
    try {
      const acceptedHunks = SAMPLE_LIVE_HUNKS.filter((h) => hunkDecisions[h.id] === "accepted");
      const candidateHunks = acceptedHunks.length > 0 ? acceptedHunks : SAMPLE_LIVE_HUNKS;
      const modifiedPaths = Array.from(new Set(candidateHunks.map((h) => h.file)));
      const content = candidateHunks
        .map(
          (h) =>
            `--- ${h.file}\n${h.header}\n${h.lines
              .map((l) => `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.text}`)
              .join("\n")}`,
        )
        .join("\n\n");
      const artifactSummary =
        acceptedHunks.length > 0
          ? `Verified ${acceptedHunks.length} accepted diff hunk(s) for #${roomName}`
          : `Verified live stage for #${roomName}`;
      const res = await runRubricEval(orgId, roomId, {
        target_ref: `room:${roomName}`,
        candidate: {
          artifact_summary: artifactSummary,
          content,
          modified_paths: modifiedPaths,
        },
      });
      setLastEval(res);
      pushToast({
        tone: res.passed ? "success" : "warning",
        title: `Rubric Eval: ${res.score}/${res.threshold} (${res.passed ? "PASSED" : "BLOCKED"})`,
      });
    } catch (err) {
      if (isV9FeatureDisabledError(err) || isV10FeatureDisabledError(err)) {
        setLastEval({
          id: "eval_preview_live",
          rubric_name: "Hyperion Release & Lease Safety",
          score: 96,
          threshold: 85,
          passed: true,
          judge_model: "rubric-judge-v2",
          target_ref: `room:${roomName}`,
          evaluated_at: new Date().toISOString(),
          rationale: "All modified files covered by active leases; zero unpinned MCP calls.",
        });
        setLivePreview(true);
        pushToast({ tone: "info", title: "Preview Rubric Eval passed (96/85)" });
      } else if (err instanceof ApiError && err.status === 409 && err.code === "EVAL_GATE_FAILED") {
        const errDetails = (err as ApiError & { details?: unknown }).details;
        const rawEval =
          errDetails &&
          typeof errDetails === "object" &&
          !Array.isArray(errDetails) &&
          "eval" in errDetails
            ? (errDetails as { eval?: unknown }).eval
            : undefined;
        if (rawEval && typeof rawEval === "object" && !Array.isArray(rawEval)) {
          const ev = rawEval as Record<string, unknown>;
          setLastEval({
            id: typeof ev.id === "string" ? ev.id : `eval_blocked_${Date.now()}`,
            rubric_name:
              typeof ev.rubric_name === "string" ? ev.rubric_name : "Security & Correctness Gate",
            score: typeof ev.score === "number" && Number.isFinite(ev.score) ? ev.score : 0,
            threshold:
              typeof ev.threshold === "number" && Number.isFinite(ev.threshold) ? ev.threshold : 85,
            passed: false,
            judge_model: typeof ev.judge_model === "string" ? ev.judge_model : "rubric-judge-v2",
            target_ref: typeof ev.target_ref === "string" ? ev.target_ref : `room:${roomName}`,
            evaluated_at:
              typeof ev.evaluated_at === "string" ? ev.evaluated_at : new Date().toISOString(),
            rationale:
              typeof ev.rationale === "string" && ev.rationale.trim() ? ev.rationale : err.message,
          });
        }
        pushToast({ tone: "error", title: err.message });
      } else {
        pushToast({ tone: "error", title: "Rubric Eval failed" });
      }
    } finally {
      setLiveBusy(null);
    }
  };

  const handlePublishReplay = async () => {
    if (liveBusy) return;
    setLiveBusy("replay");
    try {
      const res = await publishPublicReplay(orgId, roomId, {
        title: `#${roomName} Verified Replay`,
      });
      setPublishedReplay(res);
      pushToast({ tone: "success", title: `Published DLP-scrubbed replay /replay/${res.slug}` });
    } catch (err) {
      if (isV9FeatureDisabledError(err) || isV10FeatureDisabledError(err)) {
        setPublishedReplay({
          id: "rep_preview_pub",
          slug: "architecture-preview",
          title: `#${roomName} Architecture Preview Replay`,
          subtitle: "DLP-scrubbed verifiable room replay",
          dlp_scrubbed: true,
          merkle_root_sha256: "sha256:9f84c2e17b04a703",
          share_path: "/replay/architecture-preview",
          status: "published",
        });
        setLivePreview(true);
        pushToast({ tone: "info", title: "Linked Architecture Preview replay (V9 flag off)" });
      } else {
        pushToast({ tone: "error", title: "Could not publish public replay" });
      }
    } finally {
      setLiveBusy(null);
    }
  };

  const handleValidateIcu = async () => {
    if (liveBusy) return;
    setLiveBusy("icu");
    try {
      const res = await validateLocalizationIcu(orgId, roomId, {
        source_locale: "en",
        target_locale: "vi",
        entries: [
          {
            key: "room.tasks.count",
            source: "{count, plural, one {# task} other {# tasks}}",
            translation: "{count, plural, other {# tác vụ}}",
            max_chars: 64,
          },
        ],
      });
      setIcuResult(res);
      pushToast({
        tone: res.valid ? "success" : "warning",
        title: res.valid ? "ICU valid" : "ICU issues found",
      });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        setIcuResult({ valid: true, issues: [], glossary_hits: 3 });
        pushToast({ tone: "info", title: "Preview ICU validation passed (3 glossary hits)" });
      } else {
        pushToast({ tone: "error", title: "ICU validation failed" });
      }
    } finally {
      setLiveBusy(null);
    }
  };

  // Compute DAG visualization nodes/edges combining room task graph & active swarm branches
  const dagVisual = useMemo(() => {
    if (graph.nodes.length > 0) {
      return {
        nodes: graph.nodes.map((n) => ({ id: n.id, label: n.title, sub: n.key, state: n.state })),
        edges: graph.edges,
      };
    }
    const leadSwarm = swarms[0];
    if (!leadSwarm) return { nodes: [], edges: [] };
    const nodes = [
      { id: "root", label: "Fan-Out Goal", sub: leadSwarm.stage, state: "COMPLETED" },
      ...leadSwarm.branches.map((b) => ({
        id: b.id,
        label: b.title,
        sub: `${b.role} · ${b.branch_key}`,
        state: b.status,
      })),
      {
        id: "gate",
        label: "Rubric Gate",
        sub: `round ${leadSwarm.round}/${leadSwarm.max_rounds}`,
        state: leadSwarm.stage,
      },
    ];
    const edges = [
      ...leadSwarm.branches.map((b) => ({ from: "root", to: b.id })),
      ...leadSwarm.branches.map((b) => ({ from: b.id, to: "gate" })),
    ];
    return { nodes, edges };
  }, [graph.edges, graph.nodes, swarms]);

  if (mode === "swarm") {
    return (
      <div className="space-y-3" data-testid="v10-stage-swarm">
        {swarmPreview && <PreviewPill flag="V10_SWARM_ORCHESTRATOR_ENABLED" />}

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
              Live DAG Topology ({dagVisual.nodes.length} nodes)
            </span>
            <button
              type="button"
              onClick={() => void loadSwarms()}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1 font-mono text-[10px] text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)]"
            >
              <RefreshCw className="h-3 w-3" />
              Sync
            </button>
          </div>
          <DagSvgCanvas nodes={dagVisual.nodes} edges={dagVisual.edges} />
        </div>

        {/* Launch 5-stage Swarm Run */}
        <form
          onSubmit={(e) => void handleCreateSwarm(e)}
          className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
        >
          <div className="flex items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-accent)] uppercase">
            <GitBranch className="h-3.5 w-3.5" />
            <span>Launch 5-Stage Swarm Run</span>
          </div>
          <input
            type="text"
            aria-label="Swarm goal"
            value={swarmGoal}
            onChange={(e) => setSwarmGoal(e.target.value)}
            placeholder="Goal (e.g. Harden OAuth PKCE & pass rubric gate)"
            className="w-full rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[12px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
          />
          <div className="grid grid-cols-2 gap-2">
            <select
              aria-label="Swarm topology"
              value={swarmTopology}
              onChange={(e) => setSwarmTopology(e.target.value as V10SwarmTopology)}
              className="rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2 py-1.5 font-mono text-[11px] text-[var(--k-text)]"
            >
              <option value="fan_out_debate_synthesize">Fan-Out Debate</option>
              <option value="tournament">Tournament</option>
            </select>
            <input
              type="text"
              aria-label="Swarm budget USD"
              value={swarmBudgetUsd}
              onChange={(e) => setSwarmBudgetUsd(e.target.value)}
              placeholder="Budget USD (0.50)"
              className="rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--k-text)]"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              aria-label="Executor lease globs"
              value={branchGlobsA}
              onChange={(e) => setBranchGlobsA(e.target.value)}
              placeholder="Executor lease glob"
              className="rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2 py-1 font-mono text-[10.5px] text-[var(--k-text)]"
            />
            <input
              type="text"
              aria-label="Critic lease globs"
              value={branchGlobsB}
              onChange={(e) => setBranchGlobsB(e.target.value)}
              placeholder="Critic lease glob"
              className="rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2 py-1 font-mono text-[10.5px] text-[var(--k-text)]"
            />
          </div>
          <button
            type="submit"
            disabled={swarmBusy || !swarmGoal.trim()}
            data-testid="launch-swarm-btn"
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--k-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            {swarmBusy ? "Launching…" : "Launch Swarm Run"}
          </button>
        </form>

        {/* Active Swarms & 5-Stage Pipeline + Microcent Budgets */}
        {swarmLoading && swarms.length === 0 ? (
          <div className="p-3 font-mono text-[11.5px] text-[var(--k-text-muted)]">
            Loading swarms…
          </div>
        ) : (
          swarms.map((swarm) => {
            const stageIdx = SWARM_STAGES.indexOf(swarm.stage);
            return (
              <div
                key={swarm.id}
                className="space-y-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-xs)]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-semibold text-[var(--k-text)]">
                      {swarm.goal}
                    </div>
                    <div className="mt-0.5 font-mono text-[10.5px] text-[var(--k-text-muted)]">
                      {swarm.topology} · round {swarm.round}/{swarm.max_rounds} ·{" "}
                      {formatMicrocentsUsd(swarm.spent_microcents)} /{" "}
                      {formatMicrocentsUsd(swarm.total_budget_microcents)}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={swarmBusy || TERMINAL_SWARM_STAGES.has(swarm.stage)}
                    data-testid={`advance-swarm-${swarm.id}`}
                    onClick={() => void handleAdvanceSwarm(swarm)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--k-accent)] px-2.5 py-1 text-[11px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-45"
                  >
                    <Play className="h-3 w-3" />
                    Advance
                  </button>
                </div>

                {/* 5-Stage Pipeline Strip */}
                <div className="grid grid-cols-5 gap-1">
                  {SWARM_STAGES.map((st, idx) => {
                    const done = swarm.stage === "completed" || (stageIdx >= 0 && idx < stageIdx);
                    const active = swarm.stage === st;
                    return (
                      <div
                        key={st}
                        className={`rounded-md border px-0.5 py-1 text-center font-mono text-[8.5px] leading-tight break-words sm:px-1 sm:text-[9.5px] ${
                          active
                            ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)] font-semibold text-[var(--k-accent)]"
                            : done
                              ? "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]"
                              : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)]"
                        }`}
                      >
                        {st.replaceAll("_", " ")}
                      </div>
                    );
                  })}
                </div>

                {/* Branch Microcent Budgets */}
                <div className="space-y-1.5">
                  {swarm.branches.map((br) => {
                    const pct =
                      br.allocated_microcents > 0
                        ? Math.min(
                            100,
                            Math.round((br.spent_microcents / br.allocated_microcents) * 100),
                          )
                        : 0;
                    return (
                      <div
                        key={br.id}
                        className="rounded-lg border border-[var(--k-border-subtle)] bg-[var(--k-bg)] p-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-[11.5px] font-medium text-[var(--k-text)]">
                            {br.title}{" "}
                            <span className="font-mono text-[10px] text-[var(--k-text-muted)]">
                              ({br.role})
                            </span>
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Badge tone={br.status === "submitted" ? "success" : "accent"}>
                              {br.status}
                            </Badge>
                            {!HIDDEN_SUBMIT_BRANCH_STATUSES.has(br.status) && (
                              <button
                                type="button"
                                disabled={swarmBusy}
                                onClick={() => void handleSubmitBranch(swarm.id, br.id)}
                                className="rounded border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--k-text)] hover:border-[var(--k-accent)]"
                              >
                                Submit
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-[var(--k-text-muted)]">
                          <span className="truncate">
                            {br.lease_globs.join(", ") || "no lease"}
                          </span>
                          <span>
                            {br.spent_microcents.toLocaleString("en-US")} /{" "}
                            {br.allocated_microcents.toLocaleString("en-US")} μ¢ ({pct}%)
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-[var(--k-bg-elevated)]">
                          <div
                            className="h-full rounded-full bg-[var(--k-accent)] transition-[width]"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>
    );
  }

  if (mode === "timetravel") {
    const selectedBranch =
      branches.find((b) => b.branch_room_id === selectedBranchRoomId) ?? branches[0] ?? null;
    const selectedPlaneCount = (Object.values(mergePlanes) as boolean[]).filter(Boolean).length;
    return (
      <div className="space-y-3" data-testid="v10-stage-timetravel">
        {ttPreview && <PreviewPill flag="V10_TIME_TRAVEL_BRANCHING_ENABLED" />}

        {/* Create Atomic Checkpoint */}
        <form
          onSubmit={(e) => void handleCreateCheckpoint(e)}
          className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
        >
          <div className="flex items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-accent)] uppercase">
            <History className="h-3.5 w-3.5" />
            <span>Atomic CoW Checkpoint</span>
          </div>
          <div className="flex gap-2">
            <input
              type="text"
              aria-label="Checkpoint label"
              value={cpLabel}
              onChange={(e) => setCpLabel(e.target.value)}
              placeholder="Label (e.g. pre-dpop-migration)"
              className="min-w-0 flex-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[12px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
            />
            <button
              type="submit"
              disabled={ttBusy || !cpLabel.trim()}
              data-testid="create-checkpoint-btn"
              className="shrink-0 rounded-lg bg-[var(--k-accent)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              Snapshot
            </button>
          </div>
          <input
            type="text"
            aria-label="Checkpoint description"
            value={cpDesc}
            onChange={(e) => setCpDesc(e.target.value)}
            placeholder="Optional description"
            className="w-full rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-1 text-[11.5px] text-[var(--k-text)]"
          />
        </form>

        {/* Checkpoints & Speculative Branch Creator */}
        <div className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3">
          <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
            Checkpoints ({checkpoints.length})
          </div>
          {checkpoints.map((cp) => (
            <button
              key={cp.id}
              type="button"
              onClick={() => setSelectedCheckpointId(cp.id)}
              className={`w-full rounded-lg border p-2 text-left transition-colors ${
                selectedCheckpointId === cp.id
                  ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)]"
                  : "border-[var(--k-border)] bg-[var(--k-bg)] hover:border-[var(--k-border-strong)]"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[12px] font-semibold text-[var(--k-text)]">
                  {cp.label}
                </span>
                <Badge tone="cyan">seq {cp.at_seq}</Badge>
              </div>
              <div className="mt-1 font-mono text-[10px] text-[var(--k-text-muted)]">
                {cp.events_merkle_root.slice(0, 22)} · {cp.tasks_count} tasks · {cp.memory_count}{" "}
                mem · {cp.artifacts_count} art
              </div>
            </button>
          ))}

          <form
            onSubmit={(e) => void handleCreateBranch(e)}
            className="mt-2 flex flex-wrap gap-1.5"
          >
            <input
              type="text"
              aria-label="Branch room name"
              value={branchName}
              onChange={(e) => setBranchName(e.target.value)}
              placeholder="Speculative branch name"
              className="min-w-0 flex-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-1.5 text-[11.5px] text-[var(--k-text)]"
            />
            <select
              aria-label="Branch mode"
              value={branchMode}
              onChange={(e) => setBranchMode(e.target.value as "speculative" | "parallel")}
              className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1.5 font-mono text-[11px] text-[var(--k-text)]"
            >
              <option value="speculative">speculative</option>
              <option value="parallel">parallel</option>
            </select>
            <button
              type="submit"
              disabled={ttBusy || !branchName.trim() || checkpoints.length === 0}
              data-testid="open-branch-btn"
              className="rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--k-accent)] hover:bg-[var(--k-accent)] hover:text-[var(--k-accent-fg)] disabled:opacity-50"
            >
              Open Branch Room
            </button>
          </form>
        </div>

        {/* 4-Plane Diff & Selective Merge */}
        {branches.length > 0 && (
          <div className="space-y-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                4-Plane Branch Diff
              </span>
              <div className="flex items-center gap-1.5">
                <select
                  aria-label="Select branch room for diff"
                  value={selectedBranchRoomId}
                  onChange={(e) => setSelectedBranchRoomId(e.target.value)}
                  className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1 font-mono text-[10.5px] text-[var(--k-text)]"
                >
                  {branches.map((b) => (
                    <option key={b.id} value={b.branch_room_id}>
                      {b.name} ({b.status})
                    </option>
                  ))}
                </select>
                {selectedBranchRoomId && onNavigateBranch && (
                  <button
                    type="button"
                    disabled={ttPreview}
                    data-testid="open-selected-branch-btn"
                    onClick={() => {
                      if (!ttPreview) onNavigateBranch(selectedBranchRoomId);
                    }}
                    className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1 font-mono text-[10px] text-[var(--k-accent)] hover:border-[var(--k-accent)] disabled:opacity-45"
                  >
                    Open
                  </button>
                )}
              </div>
            </div>

            {branchDiff && (
              <div className="overflow-x-auto rounded-lg border border-[var(--k-border)] bg-[var(--k-bg)]">
                <table className="w-full text-left text-[11.5px]">
                  <thead>
                    <tr className="border-b border-[var(--k-border)] font-mono text-[10px] text-[var(--k-text-muted)] uppercase">
                      <th className="px-2.5 py-1.5">Merge</th>
                      <th className="px-2.5 py-1.5">Plane</th>
                      <th className="px-2.5 py-1.5">Delta</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--k-border-subtle)]">
                    <tr>
                      <td className="px-2.5 py-1.5">
                        <input
                          type="checkbox"
                          aria-label="Merge crdt_docs plane"
                          checked={mergePlanes.crdt_docs}
                          onChange={(e) =>
                            setMergePlanes((p) => ({ ...p, crdt_docs: e.target.checked }))
                          }
                        />
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-[11px] font-medium text-[var(--k-text)]">
                        CRDT Docs
                      </td>
                      <td className="px-2.5 py-1.5 text-[var(--k-text-secondary)]">
                        {branchDiff.planes.crdt_docs.length} doc(s),{" "}
                        {branchDiff.planes.crdt_docs.reduce((sum, d) => sum + d.delta_chars, 0)} Δ
                        chars
                      </td>
                    </tr>
                    <tr>
                      <td className="px-2.5 py-1.5">
                        <input
                          type="checkbox"
                          aria-label="Merge artifacts plane"
                          checked={mergePlanes.artifacts}
                          onChange={(e) =>
                            setMergePlanes((p) => ({ ...p, artifacts: e.target.checked }))
                          }
                        />
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-[11px] font-medium text-[var(--k-text)]">
                        Artifacts
                      </td>
                      <td className="px-2.5 py-1.5 text-[var(--k-text-secondary)]">
                        {branchDiff.planes.artifacts.length} file(s),{" "}
                        {branchDiff.planes.artifacts.filter((a) => a.conflict).length} conflicts
                      </td>
                    </tr>
                    <tr>
                      <td className="px-2.5 py-1.5">
                        <input
                          type="checkbox"
                          aria-label="Merge tasks plane"
                          checked={mergePlanes.tasks}
                          onChange={(e) =>
                            setMergePlanes((p) => ({ ...p, tasks: e.target.checked }))
                          }
                        />
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-[11px] font-medium text-[var(--k-text)]">
                        Tasks &amp; Evals
                      </td>
                      <td className="px-2.5 py-1.5 text-[var(--k-text-secondary)]">
                        +{branchDiff.planes.tasks_and_evals.added_tasks} tasks · Eval{" "}
                        {branchDiff.planes.tasks_and_evals.parent_best_eval_score ?? "—"} →{" "}
                        {branchDiff.planes.tasks_and_evals.branch_best_eval_score ?? "—"}
                      </td>
                    </tr>
                    <tr>
                      <td className="px-2.5 py-1.5">
                        <input
                          type="checkbox"
                          aria-label="Merge memory_kg plane"
                          checked={mergePlanes.memory_kg}
                          onChange={(e) =>
                            setMergePlanes((p) => ({ ...p, memory_kg: e.target.checked }))
                          }
                        />
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-[11px] font-medium text-[var(--k-text)]">
                        Memory &amp; KG
                      </td>
                      <td className="px-2.5 py-1.5 text-[var(--k-text-secondary)]">
                        +{branchDiff.planes.memory_and_kg.added_nodes} nodes ·{" "}
                        {branchDiff.planes.memory_and_kg.conflicts} conflicts
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}

            <button
              type="button"
              disabled={ttBusy || selectedBranch?.status !== "active" || selectedPlaneCount === 0}
              data-testid="merge-selected-planes-btn"
              onClick={() => void handleMergePlanes()}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--k-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              <Layers className="h-3.5 w-3.5" />
              Merge Selected Planes
            </button>

            {mergeReceipt && (
              <div
                role="status"
                className="flex items-center gap-1.5 rounded-lg border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-2.5 py-1.5 font-mono text-[10.5px] text-[var(--k-success)]"
              >
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">Receipt: {mergeReceipt}</span>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  if (mode === "kg") {
    const openConflicts = kgConflicts.filter((c) => c.status === "open");
    const kgNodeById = new Map(kgNodes.map((n) => [n.id, n]));
    return (
      <div className="space-y-3" data-testid="v10-stage-kg">
        {kgPreview && <PreviewPill flag="V10_KNOWLEDGE_GRAPH_V2_ENABLED" />}

        {/* Filter & Inheritance Controls */}
        <div className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-2.5">
          <div className="flex gap-1.5">
            <input
              type="text"
              aria-label="Search knowledge graph"
              value={kgSearch}
              onChange={(e) => setKgSearch(e.target.value)}
              placeholder="Query KG nodes, ADRs, constraints…"
              className="min-w-0 flex-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[12px] text-[var(--k-text)]"
            />
            <select
              aria-label="Filter KG kind"
              value={kgKindFilter}
              onChange={(e) => setKgKindFilter(e.target.value)}
              className="rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2 py-1.5 font-mono text-[11px] text-[var(--k-text)]"
            >
              <option value="all">All kinds</option>
              <option value="decision">decision</option>
              <option value="constraint">constraint</option>
              <option value="architecture_adr">ADR</option>
              <option value="incident">incident</option>
              <option value="glossary">glossary</option>
              <option value="fact">fact</option>
              <option value="summary">summary</option>
            </select>
          </div>
          <label className="flex items-center gap-2 font-mono text-[11px] text-[var(--k-text-secondary)]">
            <input
              type="checkbox"
              checked={kgInherited}
              onChange={(e) => setKgInherited(e.target.checked)}
            />
            Include inherited Department &amp; Org memory
          </label>
        </div>

        {/* Detected Conflicts + Resolve Conflict */}
        {openConflicts.length > 0 && (
          <div className="space-y-2 rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] p-3">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--k-warning)]">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>Contradictions Detected ({openConflicts.length})</span>
            </div>
            <input
              type="text"
              aria-label="Conflict resolution rationale"
              value={conflictRationale}
              onChange={(e) => setConflictRationale(e.target.value)}
              placeholder="Resolution rationale"
              className="w-full rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 text-[11.5px] text-[var(--k-text)]"
            />
            {openConflicts.map((c) => {
              const existingId = (c.existing_node_id ?? c.node_a_id ?? "").trim();
              const challengerId = (c.challenger_node_id ?? c.node_b_id ?? "").trim();
              const existingNode = existingId ? kgNodeById.get(existingId) : undefined;
              const challengerNode = challengerId ? kgNodeById.get(challengerId) : undefined;
              const existingTitle = existingNode?.title || c.node_a_title || "";
              const challengerTitle = challengerNode?.title || c.node_b_title || "";
              return (
                <div
                  key={c.id}
                  className="space-y-1.5 rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] p-2.5"
                >
                  <div className="font-mono text-[11px] font-semibold text-[var(--k-text)]">
                    {c.key_slug || existingNode?.key_slug || c.id}
                  </div>
                  <p className="m-0 text-[11.5px] text-[var(--k-text-secondary)]">{c.reason}</p>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      disabled={kgBusy || !existingId}
                      data-testid={`resolve-conflict-${c.id}`}
                      onClick={() => void handleResolveConflict(c, existingId)}
                      className="rounded-lg bg-[var(--k-accent)] px-2.5 py-1 text-[11px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                    >
                      Keep Existing{existingTitle ? `: ${existingTitle.slice(0, 24)}` : ""}
                    </button>
                    <button
                      type="button"
                      disabled={kgBusy || !challengerId}
                      data-testid={`resolve-conflict-challenger-${c.id}`}
                      onClick={() => void handleResolveConflict(c, challengerId)}
                      className="rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-1 text-[11px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)] disabled:opacity-50"
                    >
                      Keep Challenger{challengerTitle ? `: ${challengerTitle.slice(0, 24)}` : ""}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Add KG Node */}
        <form
          onSubmit={(e) => void handleCreateKgNode(e)}
          className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3"
        >
          <div className="flex items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
            <Network className="h-3.5 w-3.5 text-[var(--k-accent)]" />
            <span>Record Bi-Temporal Node</span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <select
              aria-label="New KG node kind"
              value={newKgKind}
              onChange={(e) => setNewKgKind(e.target.value as V10KgNodeKind)}
              className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1 font-mono text-[11px] text-[var(--k-text)]"
            >
              <option value="decision">decision</option>
              <option value="constraint">constraint</option>
              <option value="architecture_adr">architecture_adr</option>
              <option value="incident">incident</option>
              <option value="glossary">glossary</option>
              <option value="fact">fact</option>
              <option value="summary">summary</option>
            </select>
            <select
              aria-label="New KG scope level"
              value={newKgScope}
              onChange={(e) => setNewKgScope(e.target.value as V10KgScopeLevel)}
              className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1 font-mono text-[11px] text-[var(--k-text)]"
            >
              <option value="room">room</option>
              <option value="department">department</option>
              <option value="org">org</option>
            </select>
          </div>
          <input
            type="text"
            aria-label="KG node title"
            value={newKgTitle}
            onChange={(e) => setNewKgTitle(e.target.value)}
            placeholder="Title (e.g. Enforce DPoP on all MCP tools)"
            className="w-full rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-1.5 text-[12px] text-[var(--k-text)]"
          />
          <textarea
            rows={2}
            aria-label="KG node content"
            value={newKgContent}
            onChange={(e) => setNewKgContent(e.target.value)}
            placeholder="Rationale, constraint rule, or provenance detail"
            className="w-full rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-1.5 text-[11.5px] text-[var(--k-text)]"
          />
          <button
            type="submit"
            disabled={kgBusy || !newKgTitle.trim() || !newKgContent.trim()}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--k-accent)] hover:bg-[var(--k-accent)] hover:text-[var(--k-accent-fg)] disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Knowledge Node
          </button>
        </form>

        {/* KG Nodes List */}
        <div className="space-y-2">
          <div className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
            {kgNodes.length} nodes · {kgEdges.length} edges
          </div>
          {kgNodes.map((node) => (
            <div
              key={node.id}
              className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-2.5 shadow-[var(--k-shadow-xs)]"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-[12.5px] font-semibold text-[var(--k-text)]">
                  {node.title}
                </span>
                <div className="flex items-center gap-1">
                  <Badge tone="accent">{node.kind}</Badge>
                  <Badge tone={node.scope_level === "org" ? "violet" : "neutral"}>
                    {node.scope_level}
                  </Badge>
                </div>
              </div>
              <p className="mt-1 mb-0 text-[12px] leading-relaxed text-[var(--k-text-secondary)]">
                {node.content}
              </p>
              <div className="mt-1 font-mono text-[10px] text-[var(--k-text-muted)]">
                slug: {node.key_slug}
                {node.provenance?.worktree_receipt_sha256
                  ? ` · ${node.provenance.worktree_receipt_sha256.slice(0, 18)}`
                  : ""}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // --- Mode 4: Live Stage (Hunk Diff Accept/Reject, 2-Col Fountain + ms Timeline, Spatial Pin -> Task, Rubric Eval, Public Replay) ---
  return (
    <div className="space-y-3" data-testid="v10-stage-live">
      {livePreview && <PreviewPill flag="V10_LIVE_DOMAIN_WORKFLOWS_ENABLED" />}

      {/* Rubric Eval Gate & Public Replay Toolbar */}
      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 space-y-2">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={liveBusy !== null}
            data-testid="run-rubric-eval-btn"
            onClick={() => void handleRunRubricEval()}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--k-accent)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            {liveBusy === "eval" ? "Evaluating…" : "Run Rubric Eval"}
          </button>
          <button
            type="button"
            disabled={liveBusy !== null}
            data-testid="publish-public-replay-btn"
            onClick={() => void handlePublishReplay()}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)] disabled:opacity-50"
          >
            <Share2 className="h-3.5 w-3.5" />
            {liveBusy === "replay" ? "Publishing…" : "Publish Public Replay"}
          </button>
        </div>

        {lastEval && (
          <div
            role="status"
            data-testid="rubric-eval-result"
            className="space-y-1 rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[11.5px]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[var(--k-text)]">{lastEval.rubric_name}</span>
              <Badge tone={lastEval.passed ? "success" : "danger"}>
                {lastEval.score}/{lastEval.threshold} · {lastEval.passed ? "PASS" : "BLOCKED"}
              </Badge>
            </div>
            {lastEval.rationale && (
              <p className="m-0 text-[11px] leading-snug text-[var(--k-text-secondary)]">
                {lastEval.rationale}
              </p>
            )}
          </div>
        )}

        {publishedReplay && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--k-success)]"
          >
            <span className="truncate font-mono">
              DLP-scrubbed · {publishedReplay.merkle_root_sha256.slice(0, 18)}
            </span>
            <Link
              to={`${CONSOLE_URL}/replays/${publishedReplay.slug}`}
              className="inline-flex items-center gap-1 font-semibold underline"
            >
              Open Replay
              <ExternalLink className="h-3 w-3" />
            </Link>
          </div>
        )}
      </div>

      {/* Hunk Diff Reviewer (Accept / Reject) */}
      <div className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3">
        <div className="flex items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
          <FileCode2 className="h-3.5 w-3.5 text-[var(--k-accent)]" />
          <span>Hunk Diff Review</span>
        </div>
        {SAMPLE_LIVE_HUNKS.map((hunk) => {
          const decision = hunkDecisions[hunk.id];
          return (
            <div
              key={hunk.id}
              className="overflow-hidden rounded-lg border border-[var(--k-border)] bg-[var(--k-bg)]"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-1.5">
                <code
                  translate="no"
                  className="notranslate truncate font-mono text-[10.5px] text-[var(--k-text)]"
                >
                  {hunk.file}
                </code>
                <div className="flex items-center gap-1">
                  {decision && (
                    <Badge tone={decision === "accepted" ? "success" : "danger"}>{decision}</Badge>
                  )}
                  <button
                    type="button"
                    data-testid={`hunk-accept-${hunk.id}`}
                    onClick={() => setHunkDecisions((prev) => ({ ...prev, [hunk.id]: "accepted" }))}
                    className="inline-flex items-center gap-0.5 rounded border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--k-success)]"
                  >
                    <Check className="h-3 w-3" />
                    Accept
                  </button>
                  <button
                    type="button"
                    data-testid={`hunk-reject-${hunk.id}`}
                    onClick={() => setHunkDecisions((prev) => ({ ...prev, [hunk.id]: "rejected" }))}
                    className="inline-flex items-center gap-0.5 rounded border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--k-danger)]"
                  >
                    <X className="h-3 w-3" />
                    Reject
                  </button>
                </div>
              </div>
              <div
                translate="no"
                tabIndex={0}
                role="region"
                aria-label={`Diff hunk for ${hunk.file}`}
                className="notranslate overflow-x-auto p-1.5 font-mono text-[10.5px] leading-relaxed"
              >
                {hunk.lines.map((line, i) => (
                  <div
                    key={`${hunk.id}-${i}`}
                    className={`flex gap-2 rounded px-1.5 ${
                      line.kind === "add"
                        ? "bg-[var(--k-success-soft)] text-[var(--k-success)]"
                        : line.kind === "del"
                          ? "bg-[var(--k-danger-soft)] text-[var(--k-danger)]"
                          : "text-[var(--k-text-secondary)]"
                    }`}
                  >
                    <span className="w-5 shrink-0 text-right">{line.no}</span>
                    <span className="w-2.5 shrink-0 font-bold">
                      {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                    </span>
                    <span className="whitespace-pre">{line.text}</span>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      {/* 2-Column .fountain Screenplay Preview + ms Timeline */}
      <div className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
            <Film className="h-3.5 w-3.5 text-[var(--k-violet)]" />
            <span>.fountain Screenplay &amp; ms Timeline</span>
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={liveBusy !== null}
              onClick={() => void handleImportFountain()}
              className="rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2 py-1 font-mono text-[10px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
            >
              Import .fountain
            </button>
            <button
              type="button"
              disabled={liveBusy !== null}
              onClick={() => void handleExportFountain()}
              className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1 font-mono text-[10px] text-[var(--k-text-secondary)] hover:border-[var(--k-accent)]"
            >
              Export
            </button>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <textarea
            rows={5}
            aria-label="Fountain screenplay source"
            value={fountainDraft}
            onChange={(e) => setFountainDraft(e.target.value)}
            className="w-full rounded-lg border border-[var(--k-border)] bg-[var(--k-bg)] p-2 font-mono text-[10.5px] leading-relaxed text-[var(--k-text)]"
          />
          <div className="space-y-1.5 rounded-lg border border-[var(--k-border)] bg-[var(--k-bg)] p-2">
            {fountain.cues.map((cue) => (
              <div
                key={cue.id}
                className="rounded-md border border-[var(--k-border-subtle)] bg-[var(--k-surface)] p-1.5"
              >
                <div className="flex items-center justify-between gap-1 font-mono text-[9.5px] text-[var(--k-accent)]">
                  <span className="font-semibold">{cue.speaker}</span>
                  <span>
                    {formatMsTimestamp(cue.start_ms)} → {formatMsTimestamp(cue.end_ms)}
                  </span>
                </div>
                <p className="mt-0.5 mb-0 text-[11px] leading-snug text-[var(--k-text-secondary)]">
                  {cue.dialogue}
                </p>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Spatial Pin [x%, y%] -> Create Task + ICU Validator */}
      <div className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
            <MapPin className="h-3.5 w-3.5 text-[var(--k-cyan-text)]" />
            <span>Spatial Pin [x%, y%] → Create Task</span>
          </span>
          <button
            type="button"
            disabled={liveBusy !== null}
            onClick={() => void handleValidateIcu()}
            className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-0.5 font-mono text-[10px] text-[var(--k-text-secondary)] hover:border-[var(--k-accent)]"
          >
            Validate ICU
          </button>
        </div>

        <div className="relative h-32 w-full overflow-hidden rounded-lg border border-[var(--k-border)] bg-[var(--k-bg)]">
          <div
            className="k-grid-bg pointer-events-none absolute inset-0 opacity-60"
            aria-hidden="true"
          />
          {pins.map((pin, idx) => {
            const active = selectedPin?.id === pin.id;
            return (
              <button
                key={pin.id}
                type="button"
                aria-label={`Select spatial pin ${idx + 1} at ${pin.x_pct}%, ${pin.y_pct}%`}
                onClick={() => setSelectedPinId(pin.id)}
                style={{ left: `${pin.x_pct}%`, top: `${pin.y_pct}%` }}
                className={`absolute -translate-x-1/2 -translate-y-1/2 inline-flex h-6 w-6 items-center justify-center rounded-full border font-mono text-[10px] font-bold shadow-[var(--k-shadow-xs)] transition-transform ${
                  active
                    ? "scale-110 border-[var(--k-accent)] bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                    : "border-[var(--k-accent-border)] bg-[var(--k-surface)] text-[var(--k-accent)]"
                }`}
              >
                {idx + 1}
              </button>
            );
          })}
        </div>

        {pins.length === 0 ? (
          <p
            data-testid="spatial-pins-empty"
            className="m-0 rounded-lg border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)]/50 px-2.5 py-2 text-center text-[11px] text-[var(--k-text-muted)]"
          >
            No spatial pins synced for this room yet.
          </p>
        ) : (
          selectedPin && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-2">
              <div className="min-w-0 flex-1">
                <div className="font-mono text-[10.5px] font-semibold text-[var(--k-accent)]">
                  [{selectedPin.x_pct}%, {selectedPin.y_pct}%] · {selectedPin.frame_name}
                </div>
                <div className="truncate text-[11.5px] text-[var(--k-text-secondary)]">
                  {selectedPin.comment}
                </div>
              </div>
              <button
                type="button"
                disabled={liveBusy !== null}
                data-testid="pin-create-task-btn"
                onClick={() => void handleCreatePinTask()}
                className="shrink-0 rounded-lg bg-[var(--k-accent)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
              >
                Create Task
              </button>
            </div>
          )
        )}

        {createdPinTaskId && (
          <div role="status" className="font-mono text-[10.5px] text-[var(--k-success)]">
            Linked pin task: {createdPinTaskId}
          </div>
        )}

        {icuResult && (
          <div role="status" className="font-mono text-[10.5px] text-[var(--k-text-secondary)]">
            ICU: {icuResult.valid ? "VALID" : `${icuResult.issues.length} issues`} ·{" "}
            {icuResult.glossary_hits} glossary hits
          </div>
        )}
      </div>
    </div>
  );
}
