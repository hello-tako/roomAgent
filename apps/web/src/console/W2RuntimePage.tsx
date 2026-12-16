import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  GitFork,
  Info,
  Plus,
  Search,
  Trash2,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { errorText } from "../api/kumiro";
import {
  approveAndMaterializeDagPlan,
  createRoomSchedule,
  decideRiskyApproval,
  generateDagPlan,
  getCostGuardSummary,
  installAgentFromDirectory,
  isFeatureDisabledError,
  listAgentDirectory,
  listDagPlans,
  listRiskyApprovals,
  listRoomSchedules,
  toggleRoomSchedule,
  upsertCostBudget,
  type AgentDirectoryProfile,
  type CostGuardSummary,
  type DagPlanNode,
  type DagPlanRecord,
  type RiskyActionKind,
  type RiskyApprovalRecord,
  type RoomCostBudget,
  type RoomScheduleRecord,
  type RoomScheduleRun,
  type ScheduleActionKind,
} from "../api/w2";
import { AgentBadgeAvatar, resolveAgentBrandId } from "../shared/agent-logos";
import {
  FinOpsBreakerIcon,
  OrchestratorNodeIcon,
  ProtocolA2aIcon,
  ProtocolCloudRunnerIcon,
  ProtocolLocalBridgeIcon,
  ProtocolMcpIcon,
  ProtocolWebhookIcon,
  SequenceStreamIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { Badge, EmptyState, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

function TransportProtocolIcon({ mode }: { mode: string }) {
  if (mode === "a2a") return <ProtocolA2aIcon size={13} className="text-[var(--k-violet)]" />;
  if (mode === "webhook") return <ProtocolWebhookIcon size={13} className="text-[var(--k-cyan)]" />;
  if (mode === "hosted_runner")
    return <ProtocolCloudRunnerIcon size={13} className="text-[var(--k-accent)]" />;
  if (mode === "cli_bridge")
    return <ProtocolLocalBridgeIcon size={13} className="text-[var(--k-success)]" />;
  return <ProtocolMcpIcon size={13} className="text-[var(--k-accent)]" />;
}

export type W2TabId = "directory" | "dag" | "cost" | "schedules";

const TAB_OPTIONS: ReadonlyArray<{ id: W2TabId; label: string }> = [
  { id: "directory", label: "Agent Directory" },
  { id: "dag", label: "DAG Planner" },
  { id: "cost", label: "Cost Guard & Approvals" },
  { id: "schedules", label: "Schedules" },
];

const INTEGER_CENTS_RE = /^\d+$/;

function parseNonNegativeIntCents(raw: string): number | null {
  const trimmed = raw.trim();
  if (!INTEGER_CENTS_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function FeatureDisabledBanner({ moduleLabel }: { moduleLabel: string }) {
  return (
    <div
      role="status"
      className="flex items-start gap-3 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-3.5 text-[13.5px] text-[var(--k-text-secondary)]"
    >
      <Info className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-text-muted)]" aria-hidden="true" />
      <div className="min-w-0">
        <div className="font-medium text-[var(--k-text)]">{moduleLabel}</div>
        <p className="mt-0.5 mb-0 text-[13px] text-[var(--k-text-muted)]">
          This W2 runtime module is disabled by workspace feature flags.
        </p>
      </div>
    </div>
  );
}

function BudgetMeter({
  label,
  spentCents,
  limitCents,
}: {
  label: string;
  spentCents: number;
  limitCents: number;
}) {
  const pct =
    limitCents <= 0 ? 100 : Math.min(100, Math.max(0, Math.round((spentCents / limitCents) * 100)));
  const toneClass =
    pct >= 90
      ? "bg-[var(--k-danger)]"
      : pct >= 70
        ? "bg-[var(--k-warning)]"
        : "bg-[var(--k-accent)]";

  return (
    <div className="space-y-1.5 rounded-[12px] border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
        <span className="font-semibold text-[var(--k-text-secondary)]">{label}</span>
        <span className="font-mono text-[12px] font-semibold text-[var(--k-text)]">
          {formatCents(spentCents)} / {formatCents(limitCents)} ({pct}%)
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={limitCents}
        aria-valuenow={spentCents}
        className="h-2.5 w-full overflow-hidden rounded-full border border-[var(--k-border)] bg-[var(--k-bg-tonal)]"
      >
        <div
          className={`h-full rounded-full transition-all duration-[var(--k-motion)] ${toneClass}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

function riskyKindTone(kind: RiskyActionKind): "danger" | "warning" | "violet" {
  if (kind === "delete") return "danger";
  if (kind === "external_send") return "violet";
  return "warning";
}

export function W2RuntimePage({ initialTab = "directory" }: { initialTab?: W2TabId }) {
  const { orgId, rooms } = useConsole();
  const { pushToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const tabFromParam = searchParams.get("tab");
  const resolvedInitialTab: W2TabId =
    tabFromParam === "directory" ||
    tabFromParam === "dag" ||
    tabFromParam === "cost" ||
    tabFromParam === "schedules"
      ? tabFromParam
      : initialTab;

  const [activeTab, setActiveTab] = useState<W2TabId>(resolvedInitialTab);
  const [selectedRoomId, setSelectedRoomId] = useState<string>(rooms[0]?.id ?? "");

  // Module 1: Agent Directory
  const [dirLoading, setDirLoading] = useState(true);
  const [dirDisabled, setDirDisabled] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<AgentDirectoryProfile[]>([]);
  const [dirQuery, setDirQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState("all");
  const [transportFilter, setTransportFilter] = useState("all");
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [installedProfileIds, setInstalledProfileIds] = useState<string[]>([]);

  // Module 2: DAG Planner
  const [dagLoading, setDagLoading] = useState(false);
  const [dagDisabled, setDagDisabled] = useState(false);
  const [dagError, setDagError] = useState<string | null>(null);
  const [dagPlans, setDagPlans] = useState<DagPlanRecord[]>([]);
  const [activePlan, setActivePlan] = useState<DagPlanRecord | null>(null);
  const [draftNodes, setDraftNodes] = useState<DagPlanNode[]>([]);
  const [dagGoal, setDagGoal] = useState("");
  const [generatingDag, setGeneratingDag] = useState(false);
  const [materializingDag, setMaterializingDag] = useState(false);

  // Module 3: Cost Guard & Risky Approvals
  const [costLoading, setCostLoading] = useState(false);
  const [costDisabled, setCostDisabled] = useState(false);
  const [costError, setCostError] = useState<string | null>(null);
  const [costSummary, setCostSummary] = useState<CostGuardSummary>({ budgets: [], ledger: [] });
  const [capDaily, setCapDaily] = useState("500");
  const [capMonthly, setCapMonthly] = useState("5000");
  const [capPerTask, setCapPerTask] = useState("150");
  const [savingCap, setSavingCap] = useState(false);

  const [approvalsDisabled, setApprovalsDisabled] = useState(false);
  const [approvalsError, setApprovalsError] = useState<string | null>(null);
  const [riskyApprovals, setRiskyApprovals] = useState<RiskyApprovalRecord[]>([]);
  const [decidingId, setDecidingId] = useState<string | null>(null);

  // Module 4: Schedules
  const [schedLoading, setSchedLoading] = useState(false);
  const [schedDisabled, setSchedDisabled] = useState(false);
  const [schedError, setSchedError] = useState<string | null>(null);
  const [schedules, setSchedules] = useState<RoomScheduleRecord[]>([]);
  const [scheduleRuns, setScheduleRuns] = useState<RoomScheduleRun[]>([]);
  const [schedName, setSchedName] = useState("");
  const [schedCron, setSchedCron] = useState("0 9 * * 1-5");
  const [schedKind, setSchedKind] = useState<ScheduleActionKind>("daily_summary");
  const [schedMaxCost, setSchedMaxCost] = useState("50");
  const [schedPrompt, setSchedPrompt] = useState("");
  const [creatingSched, setCreatingSched] = useState(false);

  useEffect(() => {
    const firstRoom = rooms[0];
    if (!firstRoom) {
      if (selectedRoomId) setSelectedRoomId("");
      return;
    }
    if (!selectedRoomId || !rooms.some((room) => room.id === selectedRoomId)) {
      setSelectedRoomId(firstRoom.id);
    }
  }, [rooms, selectedRoomId]);

  useEffect(() => {
    document.title = "Agent Runtime · Kumiro Console";
  }, []);

  const selectTab = (next: W2TabId) => {
    setActiveTab(next);
    setSearchParams((prev) => {
      const updated = new URLSearchParams(prev);
      updated.set("tab", next);
      return updated;
    });
  };

  // Load Agent Directory (org-wide)
  const loadDirectory = useCallback(async () => {
    if (!orgId) return;
    setDirLoading(true);
    setDirError(null);
    try {
      const res = await listAgentDirectory(orgId);
      setProfiles(res.items);
      setDirDisabled(false);
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setDirDisabled(true);
        setProfiles([]);
      } else {
        setDirError(errorText(err, "Unable to load Agent Directory."));
      }
    } finally {
      setDirLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    void loadDirectory();
  }, [loadDirectory]);

  // Reset room-scoped transient state and reload room modules whenever selectedRoomId changes
  useEffect(() => {
    setInstalledProfileIds([]);
    setInstallingId(null);
    setDagPlans([]);
    setActivePlan(null);
    setDraftNodes([]);
    setDagDisabled(false);
    setDagError(null);
    setCostSummary({ budgets: [], ledger: [] });
    setCapDaily("500");
    setCapMonthly("5000");
    setCapPerTask("150");
    setCostDisabled(false);
    setCostError(null);
    setRiskyApprovals([]);
    setApprovalsDisabled(false);
    setApprovalsError(null);
    setDecidingId(null);
    setSchedules([]);
    setScheduleRuns([]);
    setSchedDisabled(false);
    setSchedError(null);

    if (!orgId || !selectedRoomId) {
      setDagLoading(false);
      setCostLoading(false);
      setSchedLoading(false);
      return;
    }

    let cancelled = false;

    const run = async () => {
      setDagLoading(true);
      setCostLoading(true);
      setSchedLoading(true);

      const [dagRes, costRes, riskRes, schedRes] = await Promise.allSettled([
        listDagPlans(orgId, selectedRoomId),
        getCostGuardSummary(orgId, selectedRoomId),
        listRiskyApprovals(orgId, selectedRoomId),
        listRoomSchedules(orgId, selectedRoomId),
      ]);

      if (cancelled) return;

      if (dagRes.status === "fulfilled") {
        setDagDisabled(false);
        setDagPlans(dagRes.value.items);
        const firstDraft =
          dagRes.value.items.find((p) => p.status === "draft") ?? dagRes.value.items[0] ?? null;
        setActivePlan(firstDraft);
        setDraftNodes(firstDraft?.nodes ?? []);
      } else if (isFeatureDisabledError(dagRes.reason)) {
        setDagDisabled(true);
        setDagPlans([]);
        setActivePlan(null);
        setDraftNodes([]);
      } else {
        setDagError(errorText(dagRes.reason, "Unable to load DAG plans."));
      }
      setDagLoading(false);

      if (costRes.status === "fulfilled") {
        setCostDisabled(false);
        setCostSummary(costRes.value);
        const primary =
          costRes.value.budgets.find((b) => b.employee_id === "*") ?? costRes.value.budgets[0];
        if (primary) {
          setCapDaily(String(primary.daily_limit_cents));
          setCapMonthly(String(primary.monthly_limit_cents));
          setCapPerTask(String(primary.per_task_limit_cents));
        }
      } else if (isFeatureDisabledError(costRes.reason)) {
        setCostDisabled(true);
        setCostSummary({ budgets: [], ledger: [] });
      } else {
        setCostError(errorText(costRes.reason, "Unable to load cost guard data."));
      }

      if (riskRes.status === "fulfilled") {
        setApprovalsDisabled(false);
        setRiskyApprovals(riskRes.value.items);
      } else if (isFeatureDisabledError(riskRes.reason)) {
        setApprovalsDisabled(true);
        setRiskyApprovals([]);
      } else {
        setApprovalsError(errorText(riskRes.reason, "Unable to load risky approvals."));
      }
      setCostLoading(false);

      if (schedRes.status === "fulfilled") {
        setSchedDisabled(false);
        setSchedules(schedRes.value.items);
        setScheduleRuns(schedRes.value.runs);
      } else if (isFeatureDisabledError(schedRes.reason)) {
        setSchedDisabled(true);
        setSchedules([]);
        setScheduleRuns([]);
      } else {
        setSchedError(errorText(schedRes.reason, "Unable to load schedules."));
      }
      setSchedLoading(false);
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [orgId, selectedRoomId]);

  const providers = useMemo(() => {
    const set = new Set<string>();
    for (const p of profiles) set.add(p.provider);
    return Array.from(set).sort();
  }, [profiles]);

  const filteredProfiles = useMemo(() => {
    const q = dirQuery.trim().toLowerCase();
    return profiles.filter((p) => {
      if (providerFilter !== "all" && p.provider !== providerFilter) return false;
      if (transportFilter !== "all" && p.transport_mode !== transportFilter) return false;
      if (!q) return true;
      return (
        p.display_name.toLowerCase().includes(q) ||
        p.provider.toLowerCase().includes(q) ||
        p.skills.some((s) => s.toLowerCase().includes(q)) ||
        p.tools.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [dirQuery, profiles, providerFilter, transportFilter]);

  const handleInstallAgent = async (profile: AgentDirectoryProfile) => {
    if (!orgId || !selectedRoomId || installingId) return;
    setInstallingId(profile.id);
    try {
      await installAgentFromDirectory(orgId, selectedRoomId, { slug: profile.slug });
      setInstalledProfileIds((prev) => (prev.includes(profile.id) ? prev : [...prev, profile.id]));
      pushToast({
        tone: "success",
        title: `Added ${profile.display_name} to room`,
      });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setDirDisabled(true);
      } else {
        pushToast({
          tone: "error",
          title: "Could not add agent",
          description: errorText(err, "Try again."),
        });
      }
    } finally {
      setInstallingId(null);
    }
  };

  const handleGenerateDag = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !dagGoal.trim() || generatingDag) return;
    setGeneratingDag(true);
    setDagError(null);
    try {
      const plan = await generateDagPlan(orgId, selectedRoomId, { goal: dagGoal.trim() });
      setActivePlan(plan);
      setDraftNodes(plan.nodes);
      setDagPlans((prev) => [plan, ...prev.filter((p) => p.id !== plan.id)]);
      pushToast({ tone: "success", title: "DAG plan generated" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setDagDisabled(true);
      } else {
        setDagError(errorText(err, "Failed to generate DAG plan."));
      }
    } finally {
      setGeneratingDag(false);
    }
  };

  const updateDraftNode = (index: number, patch: Partial<DagPlanNode>) => {
    setDraftNodes((prev) => prev.map((node, i) => (i === index ? { ...node, ...patch } : node)));
  };

  const addDraftNode = () => {
    setDraftNodes((prev) => {
      const existingKeys = new Set(prev.map((n) => n.key));
      let nextIdx =
        Math.max(
          0,
          ...prev.map((n) => {
            const m = /^step_(\d+)$/.exec(n.key);
            return m ? Number(m[1]) : 0;
          }),
        ) + 1;
      let candidateKey = `step_${nextIdx}`;
      while (existingKeys.has(candidateKey)) {
        nextIdx += 1;
        candidateKey = `step_${nextIdx}`;
      }
      const prevLast = prev.at(-1);
      return [
        ...prev,
        {
          key: candidateKey,
          title: `Step ${nextIdx}`,
          objective: "",
          depends_on: prevLast ? [prevLast.key] : [],
          assignee_id: null,
          deadline_iso: null,
        },
      ];
    });
  };

  const removeDraftNode = (index: number) => {
    setDraftNodes((prev) => {
      const removedKey = prev[index]?.key;
      return prev
        .filter((_, i) => i !== index)
        .map((node) =>
          removedKey && node.depends_on.includes(removedKey)
            ? { ...node, depends_on: node.depends_on.filter((dep) => dep !== removedKey) }
            : node,
        );
    });
  };

  const handleMaterializeDag = async () => {
    if (!orgId || !selectedRoomId || !activePlan || materializingDag) return;
    setMaterializingDag(true);
    setDagError(null);
    try {
      const normalizedNodes = draftNodes.map((n) => ({
        ...n,
        title: n.title?.trim() || n.objective.trim().slice(0, 120) || n.key,
      }));
      const res = await approveAndMaterializeDagPlan(
        orgId,
        selectedRoomId,
        activePlan.id,
        activePlan.status === "draft" ? normalizedNodes : undefined,
      );
      setActivePlan(res.plan);
      setDraftNodes(res.plan.nodes);
      setDagPlans((prev) => prev.map((p) => (p.id === res.plan.id ? res.plan : p)));
      pushToast({
        tone: "success",
        title: `Materialized ${res.tasks.length} DAG tasks`,
      });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setDagDisabled(true);
      } else {
        setDagError(errorText(err, "Failed to materialize DAG."));
      }
    } finally {
      setMaterializingDag(false);
    }
  };

  const handleSaveBudget = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || savingCap) return;
    const daily = parseNonNegativeIntCents(capDaily);
    const monthly = parseNonNegativeIntCents(capMonthly);
    const perTask = parseNonNegativeIntCents(capPerTask);
    if (daily === null || monthly === null || perTask === null) {
      setCostError("Budget limits must be non-negative integer cents.");
      return;
    }
    setSavingCap(true);
    setCostError(null);
    try {
      const saved: RoomCostBudget = await upsertCostBudget(orgId, selectedRoomId, {
        employee_id: "*",
        daily_limit_cents: daily,
        monthly_limit_cents: monthly,
        per_task_limit_cents: perTask,
      });
      setCostSummary((prev) => ({
        ...prev,
        budgets: [
          saved,
          ...prev.budgets.filter((b) => b.id !== saved.id && b.employee_id !== saved.employee_id),
        ],
      }));
      pushToast({ tone: "success", title: "Cost guard limits saved" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setCostDisabled(true);
      } else {
        setCostError(errorText(err, "Could not update budget limits."));
      }
    } finally {
      setSavingCap(false);
    }
  };

  const handleRiskyDecision = async (
    approval: RiskyApprovalRecord,
    decision: "approved" | "rejected",
  ) => {
    if (!orgId || !selectedRoomId || decidingId) return;
    setDecidingId(approval.id);
    setApprovalsError(null);
    try {
      const updated = await decideRiskyApproval(orgId, selectedRoomId, approval.id, decision);
      setRiskyApprovals((prev) => prev.map((item) => (item.id === approval.id ? updated : item)));
      pushToast({
        tone: decision === "approved" ? "success" : "info",
        title: `Action ${decision}`,
      });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setApprovalsDisabled(true);
      } else {
        setApprovalsError(errorText(err, "Unable to record decision."));
      }
    } finally {
      setDecidingId(null);
    }
  };

  const handleCreateSchedule = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !schedName.trim() || !schedCron.trim() || creatingSched)
      return;
    const maxCost = parseNonNegativeIntCents(schedMaxCost);
    if (maxCost === null) {
      setSchedError("Max cost cents must be a non-negative integer.");
      return;
    }
    setCreatingSched(true);
    setSchedError(null);
    try {
      const created = await createRoomSchedule(orgId, selectedRoomId, {
        name: schedName.trim(),
        cron_expr: schedCron.trim(),
        action_kind: schedKind,
        prompt: schedPrompt.trim(),
        max_cost_cents: maxCost,
      });
      setSchedules((prev) => [created, ...prev]);
      setSchedName("");
      setSchedPrompt("");
      pushToast({ tone: "success", title: "Recurring schedule created" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setSchedDisabled(true);
      } else {
        setSchedError(errorText(err, "Failed to create schedule."));
      }
    } finally {
      setCreatingSched(false);
    }
  };

  const handleToggleSchedule = async (schedule: RoomScheduleRecord) => {
    if (!orgId || !selectedRoomId) return;
    setSchedError(null);
    try {
      const updated = await toggleRoomSchedule(
        orgId,
        selectedRoomId,
        schedule.id,
        !schedule.enabled,
      );
      setSchedules((prev) => prev.map((s) => (s.id === schedule.id ? updated : s)));
      pushToast({
        tone: "info",
        title: updated.enabled ? "Schedule resumed" : "Schedule paused",
      });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setSchedDisabled(true);
      } else {
        setSchedError(errorText(err, "Could not update schedule."));
      }
    }
  };

  const primaryBudget =
    costSummary.budgets.find((b) => b.employee_id === "*") ?? costSummary.budgets[0] ?? null;

  return (
    <div translate="no" className="notranslate min-w-0 max-w-full space-y-5 p-4 sm:p-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex min-w-0 items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <OrchestratorNodeIcon size={20} />
          </div>
          <div className="min-w-0">
            <h1 className="text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
              Agent Runtime & Interoperability
            </h1>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
              Browse multi-provider agent profiles, orchestrate DAG plans, enforce cost caps,
              approve risky actions, and manage room schedules.
            </p>
          </div>
        </div>

        <div className="w-full sm:w-auto sm:min-w-[220px]">
          <label
            htmlFor="w2-room-select"
            className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
          >
            Target Room
          </label>
          <select
            id="w2-room-select"
            value={selectedRoomId}
            onChange={(e) => setSelectedRoomId(e.target.value)}
            disabled={rooms.length === 0}
            className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] font-medium text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
          >
            {rooms.length === 0 ? (
              <option value="">No active rooms</option>
            ) : (
              rooms.map((room) => (
                <option key={room.id} value={room.id}>
                  #{room.name}
                </option>
              ))
            )}
          </select>
        </div>
      </div>

      {/* Tab Navigation */}
      <div
        role="tablist"
        aria-label="W2 runtime modules"
        className="flex flex-wrap gap-1.5 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1.5"
      >
        {TAB_OPTIONS.map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              id={`w2-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`w2-panel-${tab.id}`}
              onClick={() => selectTab(tab.id)}
              className={`inline-flex items-center gap-2 rounded-[10px] border px-3.5 py-2 text-[13px] font-semibold transition-all duration-[var(--k-motion-fast)] ${
                selected
                  ? "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                  : "border-transparent bg-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              }`}
            >
              {tab.id === "directory" && <OrchestratorNodeIcon size={16} />}
              {tab.id === "dag" && <SequenceStreamIcon size={16} />}
              {tab.id === "cost" && <FinOpsBreakerIcon size={16} />}
              {tab.id === "schedules" && <CalendarClock className="h-4 w-4" aria-hidden="true" />}
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Panel 1: Agent Directory */}
      {activeTab === "directory" && (
        <section
          id="w2-panel-directory"
          role="tabpanel"
          aria-labelledby="w2-tab-directory"
          className="space-y-4"
        >
          {dirDisabled ? (
            <FeatureDisabledBanner moduleLabel="Agent Directory" />
          ) : (
            <>
              <div className="flex flex-wrap items-end gap-3 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-surface)] p-3.5 shadow-[var(--k-shadow-xs)]">
                <div className="min-w-0 flex-1 basis-[200px]">
                  <label
                    htmlFor="w2-dir-search"
                    className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                  >
                    Search Directory
                  </label>
                  <div className="relative">
                    <Search
                      className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-text-muted)]"
                      aria-hidden="true"
                    />
                    <input
                      id="w2-dir-search"
                      type="search"
                      value={dirQuery}
                      onChange={(e) => setDirQuery(e.target.value)}
                      placeholder="Filter by name, skill, or tool…"
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2 pr-3.5 pl-10 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    />
                  </div>
                </div>

                <div className="w-full sm:w-auto">
                  <label
                    htmlFor="w2-dir-provider"
                    className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                  >
                    Provider
                  </label>
                  <select
                    id="w2-dir-provider"
                    value={providerFilter}
                    onChange={(e) => setProviderFilter(e.target.value)}
                    className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] sm:w-44"
                  >
                    <option value="all">All providers</option>
                    {providers.map((prov) => (
                      <option key={prov} value={prov}>
                        {prov}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="w-full sm:w-auto">
                  <label
                    htmlFor="w2-dir-transport"
                    className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                  >
                    Transport
                  </label>
                  <select
                    id="w2-dir-transport"
                    value={transportFilter}
                    onChange={(e) => setTransportFilter(e.target.value)}
                    className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] sm:w-44"
                  >
                    <option value="all">All transports</option>
                    <option value="mcp_oauth">mcp_oauth</option>
                    <option value="a2a">a2a</option>
                    <option value="webhook">webhook</option>
                    <option value="cli_bridge">cli_bridge</option>
                    <option value="hosted_runner">hosted_runner</option>
                  </select>
                </div>
              </div>

              {dirError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{dirError}</span>
                </div>
              )}

              {dirLoading ? (
                <SkeletonRows rows={4} />
              ) : filteredProfiles.length === 0 ? (
                <EmptyState
                  title="No matching agent profiles"
                  description="Adjust your provider, transport, or skill search filters."
                />
              ) : (
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {filteredProfiles.map((profile) => {
                    const installed = installedProfileIds.includes(profile.id);
                    const brandId = resolveAgentBrandId(
                      profile.logo_slug || profile.provider || profile.slug,
                    );
                    return (
                      <article
                        key={profile.id}
                        className="flex min-w-0 flex-col justify-between rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] transition-all duration-[var(--k-motion)] hover:border-[var(--k-accent-border)] hover:shadow-[var(--k-shadow)]"
                      >
                        <div className="space-y-3">
                          <div className="flex items-start justify-between gap-3">
                            <div className="flex min-w-0 items-center gap-3">
                              <AgentBadgeAvatar
                                brandId={brandId}
                                size={42}
                                status={profile.status === "active" ? "online" : "idle"}
                              />
                              <div className="min-w-0">
                                <h2 className="truncate text-[15px] font-bold tracking-[-0.015em] text-[var(--k-text)]">
                                  {profile.display_name}
                                </h2>
                                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-[var(--k-text-muted)]">
                                  <span>{profile.provider}</span>
                                  <span>·</span>
                                  <span className="inline-flex items-center gap-1 text-[var(--k-text-secondary)]">
                                    <TransportProtocolIcon mode={profile.transport_mode} />
                                    {profile.transport_mode}
                                  </span>
                                </div>
                              </div>
                            </div>
                            <Badge tone="accent">
                              {formatCents(profile.est_cost_per_1k_cents)}/1k
                            </Badge>
                          </div>

                          {profile.skills.length > 0 && (
                            <div>
                              <div className="mb-1.5 font-mono text-[10.5px] font-semibold text-[var(--k-text-muted)] uppercase">
                                Skills
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {profile.skills.map((skill) => (
                                  <Badge key={skill} tone="neutral">
                                    {skill}
                                  </Badge>
                                ))}
                              </div>
                            </div>
                          )}

                          {profile.tools.length > 0 && (
                            <div>
                              <div className="mb-1.5 font-mono text-[10.5px] font-semibold text-[var(--k-text-muted)] uppercase">
                                Tools
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                {profile.tools.map((tool) => (
                                  <Badge key={tool} tone="violet">
                                    {tool}
                                  </Badge>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>

                        <div className="mt-4 flex items-center justify-between gap-2 border-t border-[var(--k-border-subtle)] pt-3.5">
                          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[var(--k-text-muted)]">
                            <span className="h-1.5 w-1.5 rounded-full bg-[var(--k-success)]" />
                            {profile.status}
                          </span>
                          <button
                            type="button"
                            disabled={!selectedRoomId || installingId === profile.id}
                            onClick={() => void handleInstallAgent(profile)}
                            className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-[12.5px] font-semibold transition-all disabled:opacity-50 ${
                              installed
                                ? "border border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]"
                                : "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)]"
                            }`}
                          >
                            {installed ? (
                              <>
                                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                Added to room
                              </>
                            ) : installingId === profile.id ? (
                              "Adding…"
                            ) : (
                              <>
                                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                                Add to room
                              </>
                            )}
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Panel 2: DAG Planner */}
      {activeTab === "dag" && (
        <section
          id="w2-panel-dag"
          role="tabpanel"
          aria-labelledby="w2-tab-dag"
          className="space-y-5"
        >
          {dagDisabled ? (
            <FeatureDisabledBanner moduleLabel="DAG Planner" />
          ) : (
            <>
              <form
                onSubmit={(e) => void handleGenerateDag(e)}
                className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5"
              >
                <div className="flex items-center gap-2">
                  <SequenceStreamIcon size={18} className="text-[var(--k-accent)]" />
                  <label
                    htmlFor="w2-dag-goal"
                    className="block text-[14.5px] font-bold tracking-[-0.015em] text-[var(--k-text)]"
                  >
                    Goal for Agent Lead DAG Plan
                  </label>
                </div>
                <p className="mt-1 text-[12.5px] text-[var(--k-text-muted)]">
                  Enter a high-level objective to generate an editable multi-agent dependency graph.
                </p>
                <textarea
                  id="w2-dag-goal"
                  rows={3}
                  value={dagGoal}
                  onChange={(e) => setDagGoal(e.target.value)}
                  placeholder="Ship billing reconciliation audit with schema tests and PR summary…"
                  className="mt-3 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                />
                <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="submit"
                    disabled={!selectedRoomId || !dagGoal.trim() || generatingDag}
                    className="inline-flex items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                  >
                    <GitFork className="h-4 w-4" aria-hidden="true" />
                    {generatingDag ? "Generating…" : "Generate Plan"}
                  </button>
                </div>
              </form>

              {dagError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{dagError}</span>
                </div>
              )}

              {dagLoading ? (
                <SkeletonRows rows={3} />
              ) : activePlan ? (
                <div className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--k-border)] pb-3.5">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-[16px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                          Plan Nodes ({draftNodes.length})
                        </h2>
                        <Badge tone={activePlan.status === "materialized" ? "success" : "accent"}>
                          {activePlan.status}
                        </Badge>
                      </div>
                      <p className="mt-1 mb-0 break-words text-[13px] text-[var(--k-text-secondary)]">
                        {activePlan.goal}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {activePlan.status !== "draft" && (
                        <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                          Plan is {activePlan.status} and read-only.
                        </span>
                      )}
                      <button
                        type="button"
                        disabled={activePlan.status !== "draft"}
                        onClick={addDraftNode}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] disabled:opacity-50"
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        Add Node
                      </button>
                      <button
                        type="button"
                        disabled={
                          materializingDag ||
                          draftNodes.length === 0 ||
                          activePlan.status !== "draft"
                        }
                        onClick={() => void handleMaterializeDag()}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                        {materializingDag
                          ? "Materializing…"
                          : activePlan.status === "materialized"
                            ? "Materialized"
                            : "Approve & Materialize DAG"}
                      </button>
                    </div>
                  </div>

                  <div className="mt-4 space-y-3">
                    {draftNodes.map((node, index) => (
                      <div
                        key={`${node.key}-${index}`}
                        className="rounded-[14px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 transition-colors hover:border-[var(--k-accent-border)]"
                      >
                        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] font-mono text-[11px] font-bold text-[var(--k-accent)]">
                              {index + 1}
                            </span>
                            <span className="font-mono text-[12.5px] font-semibold text-[var(--k-accent)]">
                              {node.key}
                            </span>
                            {node.depends_on.length > 0 && (
                              <Badge tone="violet">after: {node.depends_on.join(", ")}</Badge>
                            )}
                          </div>
                          {draftNodes.length > 1 && activePlan.status === "draft" && (
                            <button
                              type="button"
                              aria-label={`Remove node ${node.key}`}
                              onClick={() => removeDraftNode(index)}
                              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-danger)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                              Remove
                            </button>
                          )}
                        </div>

                        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                          <div className="md:col-span-2">
                            <label
                              htmlFor={`w2-node-obj-${index}`}
                              className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                            >
                              Objective
                            </label>
                            <input
                              id={`w2-node-obj-${index}`}
                              type="text"
                              disabled={activePlan.status !== "draft"}
                              value={node.objective}
                              onChange={(e) =>
                                updateDraftNode(index, {
                                  objective: e.target.value,
                                  title: e.target.value.slice(0, 120) || node.title,
                                })
                              }
                              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] disabled:opacity-60"
                            />
                          </div>

                          <div>
                            <label
                              htmlFor={`w2-node-deps-${index}`}
                              className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                            >
                              Dependencies (comma-separated)
                            </label>
                            <input
                              id={`w2-node-deps-${index}`}
                              type="text"
                              disabled={activePlan.status !== "draft"}
                              value={node.depends_on.join(", ")}
                              onChange={(e) =>
                                updateDraftNode(index, {
                                  depends_on: e.target.value
                                    .split(",")
                                    .map((s) => s.trim())
                                    .filter(Boolean),
                                })
                              }
                              placeholder="step_1, step_2"
                              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] disabled:opacity-60"
                            />
                          </div>

                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <div>
                              <label
                                htmlFor={`w2-node-agent-${index}`}
                                className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                              >
                                Assigned Agent
                              </label>
                              <input
                                id={`w2-node-agent-${index}`}
                                type="text"
                                disabled={activePlan.status !== "draft"}
                                value={node.assignee_id ?? ""}
                                onChange={(e) =>
                                  updateDraftNode(index, {
                                    assignee_id: e.target.value || null,
                                  })
                                }
                                placeholder="emp_placeholder_01"
                                className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] disabled:opacity-60"
                              />
                            </div>
                            <div>
                              <label
                                htmlFor={`w2-node-deadline-${index}`}
                                className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                              >
                                Deadline
                              </label>
                              <input
                                id={`w2-node-deadline-${index}`}
                                type="text"
                                disabled={activePlan.status !== "draft"}
                                value={node.deadline_iso ?? ""}
                                onChange={(e) =>
                                  updateDraftNode(index, {
                                    deadline_iso: e.target.value || null,
                                  })
                                }
                                placeholder="2026-12-20T18:00:00Z"
                                className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] disabled:opacity-60"
                              />
                            </div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <EmptyState
                  title="No DAG plans in this room"
                  description="Describe an objective above and click Generate Plan to create an editable execution graph."
                />
              )}

              {dagPlans.length > 0 && (
                <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4">
                  <h2 className="mb-2.5 font-mono text-[11.5px] tracking-wider text-[var(--k-text-muted)] uppercase">
                    Recent Plans ({dagPlans.length})
                  </h2>
                  <div className="space-y-2">
                    {dagPlans.map((plan) => (
                      <button
                        key={plan.id}
                        type="button"
                        onClick={() => {
                          setActivePlan(plan);
                          setDraftNodes(plan.nodes);
                        }}
                        className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                          activePlan?.id === plan.id
                            ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)]"
                            : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] hover:border-[var(--k-border-strong)]"
                        }`}
                      >
                        <span className="min-w-0 truncate text-[13px] font-medium text-[var(--k-text)]">
                          {plan.goal}
                        </span>
                        <div className="flex shrink-0 items-center gap-2">
                          <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                            {plan.nodes.length} nodes
                          </span>
                          <Badge tone={plan.status === "materialized" ? "success" : "neutral"}>
                            {plan.status}
                          </Badge>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Panel 3: Cost Guard & Risky Approvals */}
      {activeTab === "cost" && (
        <section
          id="w2-panel-cost"
          role="tabpanel"
          aria-labelledby="w2-tab-cost"
          className="space-y-6"
        >
          {costDisabled ? (
            <FeatureDisabledBanner moduleLabel="Cost Guard" />
          ) : (
            <div className="space-y-5">
              {costError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{costError}</span>
                </div>
              )}

              {costLoading ? (
                <SkeletonRows rows={3} />
              ) : (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  {/* Budget Usage Bars */}
                  <div className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
                    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <FinOpsBreakerIcon size={18} className="text-[var(--k-accent)]" />
                        <h2 className="text-[16px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                          Room & Agent Budget Guard
                        </h2>
                      </div>
                      {primaryBudget && (
                        <Badge tone="accent">
                          Per-task cap: {formatCents(primaryBudget.per_task_limit_cents)}
                        </Badge>
                      )}
                    </div>

                    {primaryBudget ? (
                      <div className="space-y-3">
                        <BudgetMeter
                          label="Daily Spend"
                          spentCents={primaryBudget.spent_day_cents}
                          limitCents={primaryBudget.daily_limit_cents}
                        />
                        <BudgetMeter
                          label="Monthly Spend"
                          spentCents={primaryBudget.spent_month_cents}
                          limitCents={primaryBudget.monthly_limit_cents}
                        />
                      </div>
                    ) : (
                      <p className="text-[13px] text-[var(--k-text-muted)]">
                        No cost budget configured for this room yet. Set daily and monthly limits to
                        enforce hard caps.
                      </p>
                    )}
                  </div>

                  {/* Budget Limit Form */}
                  <form
                    noValidate
                    onSubmit={(e) => void handleSaveBudget(e)}
                    className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]"
                  >
                    <h2 className="text-[16px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                      Configure Hard Limits (cents)
                    </h2>
                    <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div>
                        <label
                          htmlFor="w2-cap-daily"
                          className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                        >
                          Daily Limit
                        </label>
                        <input
                          id="w2-cap-daily"
                          type="number"
                          min={0}
                          value={capDaily}
                          onChange={(e) => setCapDaily(e.target.value)}
                          className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="w2-cap-monthly"
                          className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                        >
                          Monthly Limit
                        </label>
                        <input
                          id="w2-cap-monthly"
                          type="number"
                          min={0}
                          value={capMonthly}
                          onChange={(e) => setCapMonthly(e.target.value)}
                          className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="w2-cap-task"
                          className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                        >
                          Per-Task Cap
                        </label>
                        <input
                          id="w2-cap-task"
                          type="number"
                          min={0}
                          value={capPerTask}
                          onChange={(e) => setCapPerTask(e.target.value)}
                          className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                        />
                      </div>
                    </div>
                    <div className="mt-4 flex justify-end">
                      <button
                        type="submit"
                        disabled={!selectedRoomId || savingCap}
                        className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                      >
                        {savingCap ? "Saving…" : "Save Limits"}
                      </button>
                    </div>
                  </form>
                </div>
              )}

              {/* Per-task Cost Breakdown Table */}
              <div className="overflow-hidden rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]">
                <div className="border-b border-[var(--k-border)] px-5 py-3.5">
                  <h2 className="text-[15px] font-bold tracking-[-0.015em] text-[var(--k-text)]">
                    Per-Task Cost Breakdown
                  </h2>
                </div>
                {costSummary.ledger.length === 0 ? (
                  <div className="px-4 py-6 text-center text-[13px] text-[var(--k-text-muted)]">
                    No task cost entries recorded yet.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[560px] border-collapse text-left text-[13px]">
                      <thead>
                        <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                          <th className="px-4 py-3">Task</th>
                          <th className="px-4 py-3">Agent</th>
                          <th className="px-4 py-3">Provider / Model</th>
                          <th className="px-4 py-3">Tokens (in / out)</th>
                          <th className="px-4 py-3">Estimated</th>
                          <th className="px-4 py-3">Actual</th>
                        </tr>
                      </thead>
                      <tbody>
                        {costSummary.ledger.map((row) => (
                          <tr
                            key={row.id}
                            className="border-b border-[var(--k-border)] transition-colors hover:bg-[var(--k-hover)] last:border-b-0"
                          >
                            <td className="px-4 py-3 font-mono text-[12px] text-[var(--k-accent)]">
                              {row.task_id ?? "—"}
                            </td>
                            <td className="px-4 py-3 font-mono text-[12px] text-[var(--k-text)]">
                              {row.employee_id}
                            </td>
                            <td className="px-4 py-3 text-[var(--k-text-secondary)]">
                              {row.provider} · {row.model}
                            </td>
                            <td className="px-4 py-3 font-mono text-[12px] text-[var(--k-text-muted)]">
                              {row.input_tokens.toLocaleString()} /{" "}
                              {row.output_tokens.toLocaleString()}
                            </td>
                            <td className="px-4 py-3 font-mono text-[12px]">
                              {formatCents(row.estimated_cents)}
                            </td>
                            <td className="px-4 py-3 font-mono text-[12px] font-semibold text-[var(--k-text)]">
                              {formatCents(row.actual_cents)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Risky Approvals Queue */}
          {approvalsDisabled ? (
            <FeatureDisabledBanner moduleLabel="Risky Approvals" />
          ) : (
            <div className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
              <div className="mb-4 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ZeroTrustHitlIcon size={18} className="text-[var(--k-warning)]" />
                  <h2 className="text-[16px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                    Risky Approvals Queue ({riskyApprovals.length})
                  </h2>
                </div>
              </div>

              {approvalsError && (
                <div
                  role="alert"
                  className="mb-3 flex items-center gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{approvalsError}</span>
                </div>
              )}

              {riskyApprovals.length === 0 ? (
                <EmptyState
                  title="No risky actions queued"
                  description="High-impact merge, external_send, delete, or spend actions will appear here for confirmation."
                />
              ) : (
                <div className="space-y-3">
                  {riskyApprovals.map((item) => (
                    <div
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone={riskyKindTone(item.action_kind)}>{item.action_kind}</Badge>
                          <Badge
                            tone={
                              item.status === "approved"
                                ? "success"
                                : item.status === "rejected"
                                  ? "danger"
                                  : "neutral"
                            }
                          >
                            {item.status}
                          </Badge>
                          <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                            via {item.channel} · est. {formatCents(item.estimated_cost_cents)}
                          </span>
                        </div>
                        <div className="break-words text-[13.5px] font-medium text-[var(--k-text)]">
                          {item.target}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                          Requested by {item.requested_by_type}:{item.requested_by_id}
                        </div>
                      </div>

                      {item.status === "pending" && (
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={decidingId === item.id}
                            onClick={() => void handleRiskyDecision(item, "approved")}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] hover:opacity-90 disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={decidingId === item.id}
                            onClick={() => void handleRiskyDecision(item, "rejected")}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-danger)] hover:opacity-90 disabled:opacity-50"
                          >
                            <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                            Reject
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Panel 4: Schedules — 2-Column Data-First Grid (Active Schedules FIRST in xl:col-span-7, Create Rail in xl:col-span-5) */}
      {activeTab === "schedules" && (
        <section
          id="w2-panel-schedules"
          role="tabpanel"
          aria-labelledby="w2-tab-schedules"
          className="space-y-4"
        >
          {schedDisabled ? (
            <FeatureDisabledBanner moduleLabel="Room Schedules" />
          ) : (
            <>
              {schedError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{schedError}</span>
                </div>
              )}

              <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-12">
                {/* Primary Data Canvas: Active Schedules + Runs FIRST */}
                <div className="min-w-0 space-y-4 xl:col-span-7">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <CalendarClock
                        className="h-4 w-4 text-[var(--k-accent)]"
                        aria-hidden="true"
                      />
                      <h2 className="text-[16px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                        Active Schedules ({schedules.length})
                      </h2>
                    </div>
                  </div>

                  {schedLoading ? (
                    <SkeletonRows rows={3} />
                  ) : schedules.length === 0 ? (
                    <EmptyState
                      title="No active schedules"
                      description="Create a recurring cron job in the side panel to automate room summaries or reports."
                    />
                  ) : (
                    <div className="space-y-3">
                      {schedules.map((sched) => (
                        <div
                          key={sched.id}
                          className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] transition-all hover:border-[var(--k-accent-border)]"
                        >
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[14.5px] font-semibold text-[var(--k-text)]">
                                {sched.name}
                              </span>
                              <Badge tone={sched.enabled ? "success" : "neutral"}>
                                {sched.enabled ? "active" : "paused"}
                              </Badge>
                              <Badge tone="violet">{sched.action_kind}</Badge>
                            </div>
                            <div className="flex flex-wrap items-center gap-3 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                              <span>cron: {sched.cron_expr}</span>
                              <span>max: {formatCents(sched.max_cost_cents)}</span>
                              {sched.next_run_at && <span>next: {sched.next_run_at}</span>}
                            </div>
                            {sched.prompt && (
                              <p className="mb-0 break-words text-[12.5px] text-[var(--k-text-secondary)]">
                                {sched.prompt}
                              </p>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() => void handleToggleSchedule(sched)}
                            className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
                          >
                            {sched.enabled ? "Pause" : "Resume"}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {scheduleRuns.length > 0 && (
                    <div className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)]">
                      <h2 className="mb-2.5 font-mono text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                        Recent Schedule Runs ({scheduleRuns.length})
                      </h2>
                      <div className="space-y-2">
                        {scheduleRuns.map((run) => (
                          <div
                            key={run.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px]"
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <Badge tone={run.status === "completed" ? "success" : "warning"}>
                                {run.status}
                              </Badge>
                              <span className="truncate text-[var(--k-text-secondary)]">
                                {run.summary || run.schedule_id}
                              </span>
                            </div>
                            <span className="font-mono text-[11.5px] text-[var(--k-text-muted)]">
                              {formatCents(run.cost_cents)} · {run.ran_at}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Right Sticky Create Rail */}
                <form
                  noValidate
                  onSubmit={(e) => void handleCreateSchedule(e)}
                  className="min-w-0 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5 xl:sticky xl:top-4 xl:col-span-5"
                >
                  <div className="flex items-center gap-2">
                    <Plus className="h-4 w-4 text-[var(--k-accent)]" aria-hidden="true" />
                    <h2 className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                      Create Recurring Schedule
                    </h2>
                  </div>
                  <div className="mt-3.5 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="sm:col-span-2">
                      <label
                        htmlFor="w2-sched-name"
                        className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                      >
                        Schedule Name
                      </label>
                      <input
                        id="w2-sched-name"
                        type="text"
                        value={schedName}
                        onChange={(e) => setSchedName(e.target.value)}
                        placeholder="Weekday morning standup digest"
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="w2-sched-kind"
                        className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                      >
                        Action Kind
                      </label>
                      <select
                        id="w2-sched-kind"
                        value={schedKind}
                        onChange={(e) => setSchedKind(e.target.value as ScheduleActionKind)}
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      >
                        <option value="daily_summary">daily_summary</option>
                        <option value="weekly_report">weekly_report</option>
                        <option value="custom_prompt">custom_prompt</option>
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="w2-sched-cost"
                        className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                      >
                        Max Cost (cents)
                      </label>
                      <input
                        id="w2-sched-cost"
                        type="number"
                        min={0}
                        value={schedMaxCost}
                        onChange={(e) => setSchedMaxCost(e.target.value)}
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <label
                        htmlFor="w2-sched-cron"
                        className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                      >
                        Cron Expression (5-field)
                      </label>
                      <input
                        id="w2-sched-cron"
                        type="text"
                        value={schedCron}
                        onChange={(e) => setSchedCron(e.target.value)}
                        placeholder="0 9 * * 1-5"
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <label
                        htmlFor="w2-sched-prompt"
                        className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                      >
                        Custom Prompt
                      </label>
                      <textarea
                        id="w2-sched-prompt"
                        rows={2}
                        value={schedPrompt}
                        onChange={(e) => setSchedPrompt(e.target.value)}
                        placeholder="Summarize active blockers, merged PRs, and pending approvals."
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                      />
                    </div>
                  </div>

                  <div className="mt-4 flex justify-end">
                    <button
                      type="submit"
                      disabled={
                        !selectedRoomId || !schedName.trim() || !schedCron.trim() || creatingSched
                      }
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2.5 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50 sm:w-auto"
                    >
                      <CalendarClock className="h-4 w-4" aria-hidden="true" />
                      {creatingSched ? "Creating…" : "Create Schedule"}
                    </button>
                  </div>
                </form>
              </div>
            </>
          )}
        </section>
      )}
    </div>
  );
}

export default W2RuntimePage;
