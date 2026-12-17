import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  ExternalLink,
  FileCheck2,
  Fingerprint,
  Flame,
  KeyRound,
  Layers,
  Lock,
  MapPin,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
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
  type KeyboardEvent,
} from "react";
import { Link, useSearchParams } from "react-router-dom";
import { requestJson } from "../api/kumiro";
import {
  V9_PREVIEW_ABAC,
  V9_PREVIEW_EVALS,
  V9_PREVIEW_FIGMA_PINS,
  V9_PREVIEW_FINOPS,
  V9_PREVIEW_FLAMEGRAPH,
  V9_PREVIEW_MCP_ROUTERS,
  V9_PREVIEW_WEBAUTHN_CREDENTIALS,
  V9_PREVIEW_WEBAUTHN_POLICY,
  createAbacPolicy,
  deleteAbacPolicy,
  deleteWebAuthnCredential,
  formatMicrocentsUsd,
  getFinOpsSummary,
  getRoomTraceFlamegraph,
  getWebAuthnPolicy,
  isV9FeatureDisabledError,
  listAbacPolicies,
  listRemoteMcpRouters,
  listRoomEvals,
  listRoomFigmaPins,
  listWebAuthnCredentials,
  registerBrowserPasskey,
  resetCircuitBreakerTrip,
  rotateOrgKmsKey,
  simulateAbacPolicies,
  updateAbacSandbox,
  updateWebAuthnPolicy,
  type AbacEffect,
  type AbacEnforcementMode,
  type AbacPolicyRule,
  type AbacSimulationResult,
  type AgentCapabilitySandbox,
  type DataClassification,
  type FigmaSpatialPinRecord,
  type FinOpsSummarySnapshot,
  type OTelTraceFlamegraph,
  type RemoteMcpRouterRecord,
  type RubricEvalRecord,
  type WebAuthnCredentialRecord,
  type WebAuthnStepUpPolicy,
} from "../api/v9";
import { AgentBadgeAvatar, resolveAgentBrandId } from "../shared/agent-logos";
import { CONSOLE_URL } from "../shared/constants";
import {
  FinOpsBreakerIcon,
  MerkleAuditIcon,
  ProtocolMcpIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { Badge, EmptyState, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

export type V9ControlTab = "webauthn" | "abac" | "finops" | "otel" | "compliance";
type AbacTierOption = "org" | "department" | "room" | "agent";

const TAB_ORDER: readonly V9ControlTab[] = ["webauthn", "abac", "finops", "otel", "compliance"];

const V10ComplianceWatchdogTab = lazy(() =>
  import("./V10ComplianceWatchdogTab").then((m) => ({ default: m.V10ComplianceWatchdogTab })),
);

function parseControlTabParam(raw: string | null): V9ControlTab | null {
  if (!raw) return null;
  return (TAB_ORDER as readonly string[]).includes(raw) ? (raw as V9ControlTab) : null;
}

function parseCsvList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function fmtInt(n: number): string {
  return n.toLocaleString("en-US");
}

function PreviewBanner({ flagName, detail }: { flagName: string; detail: string }) {
  return (
    <div
      role="status"
      data-testid="v9-preview-banner"
      className="flex flex-col gap-2 rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-4 py-3 text-[12.5px] text-[var(--k-text)] shadow-[var(--k-shadow-xs)] sm:flex-row sm:items-start sm:justify-between"
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="accent">Feature Flag Preview</Badge>
          <code
            translate="no"
            className="notranslate font-mono text-[11px] font-semibold text-[var(--k-accent)]"
          >
            {flagName}
          </code>
        </div>
        <p className="mt-1 mb-0 leading-relaxed text-[var(--k-text-secondary)]">{detail}</p>
      </div>
      <div className="shrink-0">
        <Badge tone="neutral">Preview (not enabled for this workspace)</Badge>
      </div>
    </div>
  );
}

function ErrorRetryCard({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-col items-start justify-between gap-3 rounded-2xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-4 text-[13px] text-[var(--k-text)] sm:flex-row sm:items-center"
    >
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-danger)]" />
        <span>{message}</span>
      </div>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)]"
      >
        <RefreshCw className="h-3.5 w-3.5" />
        Retry
      </button>
    </div>
  );
}

export function V9ControlCenterPage({ initialTab = "webauthn" }: { initialTab?: V9ControlTab }) {
  const { orgId, activeWorkspace, rooms } = useConsole();
  const { pushToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const [activeTab, setActiveTabState] = useState<V9ControlTab>(
    () => parseControlTabParam(searchParams.get("tab")) ?? initialTab,
  );

  useEffect(() => {
    const fromUrl = parseControlTabParam(searchParams.get("tab"));
    if (fromUrl && fromUrl !== activeTab) {
      setActiveTabState(fromUrl);
    }
  }, [activeTab, searchParams]);

  const setActiveTab = useCallback(
    (nextTab: V9ControlTab) => {
      setActiveTabState(nextTab);
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          updated.set("tab", nextTab);
          return updated;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  // Request sequence guards to drop stale out-of-order responses
  const webauthnSeqRef = useRef(0);
  const abacSeqRef = useRef(0);
  const finopsSeqRef = useRef(0);
  const otelSeqRef = useRef(0);
  const loadedTabsRef = useRef<{ orgId: string; tabs: Set<V9ControlTab>; otelKey: string }>({
    orgId: "",
    tabs: new Set(),
    otelKey: "",
  });
  const [complianceRefreshKey, setComplianceRefreshKey] = useState(0);

  // Tab 1: WebAuthn Passkeys & Step-Up Policy
  const [webauthnLoading, setWebauthnLoading] = useState(true);
  const [webauthnPreview, setWebauthnPreview] = useState(false);
  const [webauthnError, setWebauthnError] = useState<string | null>(null);
  const [credentials, setCredentials] = useState<WebAuthnCredentialRecord[]>([]);
  const [stepUpPolicy, setStepUpPolicy] = useState<WebAuthnStepUpPolicy | null>(null);
  const [passkeyLabel, setPasskeyLabel] = useState("");
  const [webauthnBusy, setWebauthnBusy] = useState(false);

  // Tab 2: 4-Tier ABAC Policy & Simulator
  const [abacLoading, setAbacLoading] = useState(true);
  const [abacPreview, setAbacPreview] = useState(false);
  const [abacError, setAbacError] = useState<string | null>(null);
  const [policies, setPolicies] = useState<AbacPolicyRule[]>([]);
  const [sandbox, setSandbox] = useState<AgentCapabilitySandbox | null>(null);
  const [mcpToolsDraft, setMcpToolsDraft] = useState("");
  const [repoGlobsDraft, setRepoGlobsDraft] = useState("");
  const [egressDomainsDraft, setEgressDomainsDraft] = useState("");
  const [ruleName, setRuleName] = useState("");
  const [ruleTier, setRuleTier] = useState<AbacTierOption>("org");
  const [ruleDepartmentId, setRuleDepartmentId] = useState("");
  const [ruleRoomId, setRuleRoomId] = useState("");
  const [ruleEmployeeId, setRuleEmployeeId] = useState("");
  const [ruleEffect, setRuleEffect] = useState<AbacEffect>("ESCALATE_HITL");
  const [ruleMode, setRuleMode] = useState<AbacEnforcementMode>("SHADOW_ENFORCE");
  const [ruleAction, setRuleAction] = useState("mcp.tools.call");
  const [ruleResource, setRuleResource] = useState("repo/release/*");
  const [ruleCondition, setRuleCondition] = useState("risk.level >= 'high'");
  const [abacBusy, setAbacBusy] = useState(false);
  const [simulation, setSimulation] = useState<AbacSimulationResult | null>(null);
  const [simulating, setSimulating] = useState(false);

  // Tab 3: FinOps Microcents, Circuit-Breaker & KMS v2
  const [finopsLoading, setFinopsLoading] = useState(true);
  const [finopsPreview, setFinopsPreview] = useState(false);
  const [finopsError, setFinopsError] = useState<string | null>(null);
  const [finops, setFinops] = useState<FinOpsSummarySnapshot | null>(null);
  const [finopsBusyId, setFinopsBusyId] = useState<string | null>(null);

  // Tab 4: OTel Flamegraph, Rubric Eval Gate & 2-Way Ecosystem
  const [otelLoading, setOtelLoading] = useState(true);
  const [otelPreview, setOtelPreview] = useState(false);
  const [otelError, setOtelError] = useState<string | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string>(() => rooms[0]?.id ?? "");
  const [traceIdInput, setTraceIdInput] = useState("");
  const [activeTraceId, setActiveTraceId] = useState("");
  const [flamegraph, setFlamegraph] = useState<OTelTraceFlamegraph | null>(null);
  const [selectedSpanId, setSelectedSpanId] = useState<string>("");
  const [evals, setEvals] = useState<RubricEvalRecord[]>([]);
  const [mcpRouters, setMcpRouters] = useState<RemoteMcpRouterRecord[]>([]);
  const [figmaPins, setFigmaPins] = useState<FigmaSpatialPinRecord[]>([]);
  const [selectedPinId, setSelectedPinId] = useState<string>("");

  const syncSandboxDrafts = useCallback((sb: AgentCapabilitySandbox) => {
    setSandbox(sb);
    setMcpToolsDraft(sb.allowed_mcp_tools.join(", "));
    setRepoGlobsDraft(sb.allowed_repo_path_globs.join(", "));
    setEgressDomainsDraft(sb.egress_domain_allowlist.join(", "));
  }, []);

  const buildCurrentSandbox = useCallback((): AgentCapabilitySandbox => {
    const base = sandbox ?? V9_PREVIEW_ABAC.sandbox;
    return {
      ...base,
      allowed_mcp_tools: parseCsvList(mcpToolsDraft),
      allowed_repo_path_globs: parseCsvList(repoGlobsDraft),
      egress_domain_allowlist: parseCsvList(egressDomainsDraft),
    };
  }, [egressDomainsDraft, mcpToolsDraft, repoGlobsDraft, sandbox]);

  useEffect(() => {
    document.title = "Zero-Trust, FinOps & Traces · Kumiro Console";
  }, []);

  useEffect(() => {
    if (rooms.length > 0 && (!selectedRoomId || !rooms.some((r) => r.id === selectedRoomId))) {
      setSelectedRoomId(rooms[0]!.id);
    }
  }, [rooms, selectedRoomId]);

  const loadWebAuthn = useCallback(async () => {
    if (!orgId) return;
    const seq = ++webauthnSeqRef.current;
    setWebauthnLoading(true);
    setWebauthnError(null);
    const [credsRes, polRes] = await Promise.allSettled([
      listWebAuthnCredentials(orgId),
      getWebAuthnPolicy(orgId),
    ]);
    if (seq !== webauthnSeqRef.current) return;

    let anyDisabled = false;
    let firstError: string | null = null;
    const recordError = (err: unknown) => {
      if (!firstError) {
        firstError = err instanceof Error ? err.message : "Could not load Passkey security state.";
      }
    };

    if (credsRes.status === "fulfilled") {
      setCredentials(credsRes.value);
    } else if (isV9FeatureDisabledError(credsRes.reason)) {
      anyDisabled = true;
      setCredentials([...V9_PREVIEW_WEBAUTHN_CREDENTIALS]);
    } else {
      setCredentials([]);
      recordError(credsRes.reason);
    }

    if (polRes.status === "fulfilled") {
      setStepUpPolicy(polRes.value);
    } else if (isV9FeatureDisabledError(polRes.reason)) {
      anyDisabled = true;
      setStepUpPolicy(V9_PREVIEW_WEBAUTHN_POLICY);
    } else {
      setStepUpPolicy(null);
      recordError(polRes.reason);
    }

    if (firstError) {
      setWebauthnError(firstError);
      setStepUpPolicy(null);
      setCredentials([]);
      setWebauthnPreview(false);
    } else {
      setWebauthnPreview(anyDisabled);
    }
    setWebauthnLoading(false);
  }, [orgId]);

  const loadAbac = useCallback(async () => {
    if (!orgId) return;
    const seq = ++abacSeqRef.current;
    setAbacLoading(true);
    setAbacError(null);
    try {
      const snap = await listAbacPolicies(orgId);
      if (seq !== abacSeqRef.current) return;
      setPolicies(snap.policies);
      syncSandboxDrafts(snap.sandbox);
      setAbacPreview(false);
    } catch (err) {
      if (seq !== abacSeqRef.current) return;
      if (isV9FeatureDisabledError(err)) {
        setPolicies([...V9_PREVIEW_ABAC.policies]);
        syncSandboxDrafts(V9_PREVIEW_ABAC.sandbox);
        setAbacPreview(true);
      } else {
        const msg = err instanceof Error ? err.message : "Could not load ABAC policies.";
        setAbacError(msg);
        setPolicies([]);
        setSandbox(null);
        setAbacPreview(false);
      }
    } finally {
      if (seq === abacSeqRef.current) setAbacLoading(false);
    }
  }, [orgId, syncSandboxDrafts]);

  const loadFinOps = useCallback(async () => {
    if (!orgId) return;
    const seq = ++finopsSeqRef.current;
    setFinopsLoading(true);
    setFinopsError(null);
    try {
      const snap = await getFinOpsSummary(orgId);
      if (seq !== finopsSeqRef.current) return;
      setFinops(snap);
      setFinopsPreview(false);
    } catch (err) {
      if (seq !== finopsSeqRef.current) return;
      if (isV9FeatureDisabledError(err)) {
        setFinops(V9_PREVIEW_FINOPS);
        setFinopsPreview(true);
      } else {
        const msg = err instanceof Error ? err.message : "Could not load FinOps telemetry.";
        setFinopsError(msg);
        setFinops(null);
        setFinopsPreview(false);
      }
    } finally {
      if (seq === finopsSeqRef.current) setFinopsLoading(false);
    }
  }, [orgId]);

  const loadOtelEcosystem = useCallback(
    async (roomIdToLoad: string, traceIdToLoad: string) => {
      if (!orgId || !roomIdToLoad) return;
      const seq = ++otelSeqRef.current;
      setOtelLoading(true);
      setOtelError(null);

      const fetchTrace = async (): Promise<OTelTraceFlamegraph | null> => {
        let targetTraceId = traceIdToLoad.trim();
        if (!targetTraceId) {
          const listRaw = await requestJson<{
            traces?: Array<{ trace_id?: unknown }>;
            items?: Array<{ trace_id?: unknown }>;
          }>(
            `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomIdToLoad)}/traces?limit=10`,
          );
          const list = Array.isArray(listRaw.traces)
            ? listRaw.traces
            : Array.isArray(listRaw.items)
              ? listRaw.items
              : [];
          const latest = list.find(
            (item) => typeof item?.trace_id === "string" && item.trace_id.trim().length > 0,
          );
          if (!latest || typeof latest.trace_id !== "string") {
            return null;
          }
          targetTraceId = latest.trace_id.trim();
          if (seq === otelSeqRef.current) {
            setTraceIdInput(targetTraceId);
          }
        }
        return getRoomTraceFlamegraph(orgId, roomIdToLoad, targetTraceId);
      };

      const [fgRes, evsRes, routersRes, pinsRes] = await Promise.allSettled([
        fetchTrace(),
        listRoomEvals(orgId, roomIdToLoad),
        listRemoteMcpRouters(orgId),
        listRoomFigmaPins(orgId, roomIdToLoad),
      ]);
      if (seq !== otelSeqRef.current) return;

      let anyDisabled = false;
      let firstError: string | null = null;
      const recordError = (err: unknown) => {
        if (!firstError) {
          firstError =
            err instanceof Error ? err.message : "Could not load OTel trace & ecosystem data.";
        }
      };

      if (fgRes.status === "fulfilled") {
        setFlamegraph(fgRes.value);
        setSelectedSpanId(fgRes.value?.spans[0]?.span_id ?? "");
      } else if (isV9FeatureDisabledError(fgRes.reason)) {
        anyDisabled = true;
        setFlamegraph({
          ...V9_PREVIEW_FLAMEGRAPH,
          room_id: roomIdToLoad,
          trace_id: traceIdToLoad.trim() || V9_PREVIEW_FLAMEGRAPH.trace_id,
        });
        setSelectedSpanId(V9_PREVIEW_FLAMEGRAPH.spans[0]?.span_id ?? "");
      } else {
        setFlamegraph(null);
        setSelectedSpanId("");
        recordError(fgRes.reason);
      }

      if (evsRes.status === "fulfilled") {
        setEvals(evsRes.value);
      } else if (isV9FeatureDisabledError(evsRes.reason)) {
        anyDisabled = true;
        setEvals([...V9_PREVIEW_EVALS]);
      } else {
        setEvals([]);
        recordError(evsRes.reason);
      }

      if (routersRes.status === "fulfilled") {
        setMcpRouters(routersRes.value);
      } else if (isV9FeatureDisabledError(routersRes.reason)) {
        setMcpRouters(anyDisabled ? [...V9_PREVIEW_MCP_ROUTERS] : []);
      } else {
        setMcpRouters([]);
        recordError(routersRes.reason);
      }

      if (pinsRes.status === "fulfilled") {
        setFigmaPins(pinsRes.value);
        setSelectedPinId(pinsRes.value[0]?.id ?? "");
      } else if (isV9FeatureDisabledError(pinsRes.reason)) {
        anyDisabled = true;
        setFigmaPins([...V9_PREVIEW_FIGMA_PINS]);
        setSelectedPinId(V9_PREVIEW_FIGMA_PINS[0]?.id ?? "");
      } else {
        setFigmaPins([]);
        setSelectedPinId("");
        recordError(pinsRes.reason);
      }

      if (
        anyDisabled &&
        routersRes.status === "rejected" &&
        isV9FeatureDisabledError(routersRes.reason)
      ) {
        setMcpRouters([...V9_PREVIEW_MCP_ROUTERS]);
      }

      setOtelError(firstError);
      setOtelPreview(anyDisabled);
      setOtelLoading(false);
    },
    [orgId],
  );

  const effectiveRoomId =
    selectedRoomId && rooms.some((r) => r.id === selectedRoomId)
      ? selectedRoomId
      : (rooms[0]?.id ?? "");

  useEffect(() => {
    if (!orgId) return;
    if (loadedTabsRef.current.orgId !== orgId) {
      loadedTabsRef.current = { orgId, tabs: new Set(), otelKey: "" };
    }
    if (activeTab === "webauthn" && !loadedTabsRef.current.tabs.has("webauthn")) {
      loadedTabsRef.current.tabs.add("webauthn");
      void loadWebAuthn();
    } else if (activeTab === "abac" && !loadedTabsRef.current.tabs.has("abac")) {
      loadedTabsRef.current.tabs.add("abac");
      void loadAbac();
    } else if (activeTab === "finops" && !loadedTabsRef.current.tabs.has("finops")) {
      loadedTabsRef.current.tabs.add("finops");
      void loadFinOps();
    } else if (activeTab === "otel") {
      if (!effectiveRoomId) {
        setOtelLoading(false);
        setOtelError(null);
        setFlamegraph(null);
        setEvals([]);
        setFigmaPins([]);
        setOtelPreview(false);
        return;
      }
      const nextKey = `${orgId}:${effectiveRoomId}:${activeTraceId}`;
      if (loadedTabsRef.current.otelKey !== nextKey) {
        loadedTabsRef.current.otelKey = nextKey;
        void loadOtelEcosystem(effectiveRoomId, activeTraceId);
      }
    }
  }, [
    activeTab,
    activeTraceId,
    effectiveRoomId,
    loadAbac,
    loadFinOps,
    loadOtelEcosystem,
    loadWebAuthn,
    orgId,
  ]);

  // Tablist keyboard navigation (WAI-ARIA ArrowLeft/ArrowRight/Home/End)
  const handleTabListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const idx = TAB_ORDER.indexOf(activeTab);
    if (idx === -1) return;
    let nextIdx: number;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % TAB_ORDER.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = TAB_ORDER.length - 1;
    else return;
    e.preventDefault();
    const nextTab = TAB_ORDER[nextIdx]!;
    setActiveTab(nextTab);
    const btn = document.getElementById?.(`v9-tab-${nextTab}`);
    btn?.focus?.();
  };

  // Handlers: Tab 1 WebAuthn
  const handleRegisterPasskey = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || webauthnBusy) return;
    const label = passkeyLabel.trim() || "Workstation Passkey";
    setWebauthnBusy(true);
    try {
      const created = await registerBrowserPasskey(orgId, label);
      setCredentials((prev) => [created, ...prev.filter((c) => c.id !== created.id)]);
      setPasskeyLabel("");
      setWebauthnPreview(false);
      pushToast({ tone: "success", title: `Passkey "${created.label}" enrolled` });
    } catch (err) {
      if (isV9FeatureDisabledError(err)) {
        setWebauthnPreview(true);
        pushToast({
          tone: "info",
          title: "WebAuthn backend flag is currently off",
          description: "Enable V9_WEBAUTHN_STEPUP_ENABLED on the API Worker to enroll live keys.",
        });
      } else {
        pushToast({
          tone: "error",
          title: "Passkey registration failed",
          description:
            err instanceof Error ? err.message : "Authenticator cancelled or unavailable.",
        });
      }
    } finally {
      setWebauthnBusy(false);
    }
  };

  const handleRevokeCredential = async (cred: WebAuthnCredentialRecord) => {
    if (!orgId || webauthnBusy || cred.status === "revoked") return;
    setWebauthnBusy(true);
    try {
      await deleteWebAuthnCredential(orgId, cred.id);
      setCredentials((prev) => prev.filter((c) => c.id !== cred.id));
      pushToast({ tone: "warning", title: `Revoked passkey "${cred.label}"` });
    } catch (err) {
      if (isV9FeatureDisabledError(err)) {
        pushToast({ tone: "info", title: "Preview mode: backend flag disabled" });
      } else {
        pushToast({
          tone: "error",
          title: "Could not revoke passkey",
          description: err instanceof Error ? err.message : "Try again.",
        });
      }
    } finally {
      setWebauthnBusy(false);
    }
  };

  const handleSaveStepUpPolicy = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !stepUpPolicy || webauthnBusy) return;
    setWebauthnBusy(true);
    try {
      const saved = await updateWebAuthnPolicy(orgId, stepUpPolicy);
      setStepUpPolicy(saved);
      setWebauthnPreview(false);
      pushToast({ tone: "success", title: "FIDO2 Step-Up policy updated" });
    } catch (err) {
      if (isV9FeatureDisabledError(err)) {
        pushToast({ tone: "info", title: "Preview mode: policy changes require backend flag" });
      } else {
        pushToast({
          tone: "error",
          title: "Could not save Step-Up policy",
          description: err instanceof Error ? err.message : "Try again.",
        });
      }
    } finally {
      setWebauthnBusy(false);
    }
  };

  // Handlers: Tab 2 ABAC
  const missingAbacScopeTarget =
    (ruleTier === "department" && !ruleDepartmentId.trim()) ||
    (ruleTier === "room" && !ruleRoomId.trim()) ||
    (ruleTier === "agent" && !ruleEmployeeId.trim());

  const handleCreateRule = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || abacBusy || !ruleName.trim() || missingAbacScopeTarget) return;
    const nextSandbox = buildCurrentSandbox();
    syncSandboxDrafts(nextSandbox);
    setAbacBusy(true);
    const payload: Record<string, unknown> = {
      name: ruleName.trim(),
      tier: ruleTier,
      effect: ruleEffect,
      enforcement_mode: ruleMode,
      action_pattern: ruleAction.trim() || "*",
      resource_pattern: ruleResource.trim() || "org/*",
      condition_summary: ruleCondition.trim() || "actor.type == 'agent'",
      sandbox: nextSandbox,
      ...(ruleTier === "department" ? { department_id: ruleDepartmentId.trim() } : {}),
      ...(ruleTier === "room" ? { room_id: ruleRoomId.trim() } : {}),
      ...(ruleTier === "agent" ? { employee_id: ruleEmployeeId.trim() } : {}),
    };
    try {
      const created = await createAbacPolicy(
        orgId,
        payload as Parameters<typeof createAbacPolicy>[1],
      );
      setPolicies((prev) => [created, ...prev]);
      setRuleName("");
      setAbacPreview(false);
      pushToast({ tone: "success", title: `ABAC rule "${created.name}" created` });
    } catch (err) {
      if (isV9FeatureDisabledError(err)) {
        setAbacPreview(true);
        pushToast({ tone: "info", title: "Preview mode: enable V9_ABAC_SIMULATOR_ENABLED on API" });
      } else {
        pushToast({
          tone: "error",
          title: "Could not create ABAC rule",
          description: err instanceof Error ? err.message : "Try again.",
        });
      }
    } finally {
      setAbacBusy(false);
    }
  };

  const handleSaveSandbox = async () => {
    if (!orgId || abacBusy) return;
    const nextSandbox = buildCurrentSandbox();
    syncSandboxDrafts(nextSandbox);
    setAbacBusy(true);
    try {
      const saved = await updateAbacSandbox(orgId, nextSandbox);
      syncSandboxDrafts(saved);
      setAbacPreview(false);
      pushToast({ tone: "success", title: "Agent Capability Sandbox updated" });
    } catch (err) {
      if (isV9FeatureDisabledError(err)) {
        setAbacPreview(true);
        pushToast({
          tone: "info",
          title: "Sandbox updated locally (enable V9_ABAC_SIMULATOR_ENABLED to persist)",
        });
      } else {
        pushToast({
          tone: "error",
          title: "Could not save Agent Capability Sandbox",
          description: err instanceof Error ? err.message : "Try again.",
        });
      }
    } finally {
      setAbacBusy(false);
    }
  };

  const handleDeleteRule = async (rule: AbacPolicyRule) => {
    if (!orgId || abacBusy) return;
    setAbacBusy(true);
    try {
      await deleteAbacPolicy(orgId, rule.id);
      setPolicies((prev) => prev.filter((p) => p.id !== rule.id));
      pushToast({ tone: "warning", title: `Removed rule "${rule.name}"` });
    } catch (err) {
      if (isV9FeatureDisabledError(err)) {
        pushToast({ tone: "info", title: "Preview mode: backend flag disabled" });
      } else {
        pushToast({ tone: "error", title: "Could not delete rule" });
      }
    } finally {
      setAbacBusy(false);
    }
  };

  const handleRunSimulation = async () => {
    if (!orgId || simulating) return;
    const nextSandbox = buildCurrentSandbox();
    syncSandboxDrafts(nextSandbox);
    setSimulating(true);
    try {
      const result = await simulateAbacPolicies(orgId, {
        sample_size: 10_000,
        draft_rule: {
          name: ruleName.trim() || "Draft Policy Evaluation",
          tier: ruleTier,
          effect: ruleEffect,
          enforcement_mode: ruleMode,
          action_pattern: ruleAction.trim() || "*",
          resource_pattern: ruleResource.trim() || "org/*",
          condition_summary: ruleCondition.trim() || "risk.level >= 'high'",
          ...(ruleTier === "department" && ruleDepartmentId.trim()
            ? { department_id: ruleDepartmentId.trim() }
            : {}),
          ...(ruleTier === "room" && ruleRoomId.trim() ? { room_id: ruleRoomId.trim() } : {}),
          ...(ruleTier === "agent" && ruleEmployeeId.trim()
            ? { employee_id: ruleEmployeeId.trim() }
            : {}),
        } as Parameters<typeof simulateAbacPolicies>[1]["draft_rule"],
        sandbox: nextSandbox,
      });
      setSimulation(result);
      setAbacPreview(false);
      pushToast({
        tone: "success",
        title: `10,000-event dry-run complete (${result.duration_ms}ms)`,
      });
    } catch (err) {
      if (isV9FeatureDisabledError(err)) {
        setAbacPreview(true);
        setSimulation({
          sample_size: 10_000,
          evaluated_events: 10_000,
          allow_to_deny: 184,
          deny_to_allow: 12,
          escalate_hitl_count: 642,
          unchanged_count: 9_162,
          duration_ms: 78,
          top_affected_actions: [
            { action: "mcp.tools.call", delta: "allow_to_deny", count: 142 },
            { action: "github.pr.merge", delta: "escalate_hitl", count: 488 },
            { action: "worktree.exec", delta: "deny_to_allow", count: 12 },
          ],
        });
        pushToast({
          tone: "info",
          title: "Loaded preview blast-radius simulation (API flag off)",
        });
      } else {
        pushToast({
          tone: "error",
          title: "Dry-run simulation failed",
          description: err instanceof Error ? err.message : "Try again.",
        });
      }
    } finally {
      setSimulating(false);
    }
  };

  // Handlers: Tab 3 FinOps & KMS
  const handleResetBreaker = async (tripId: string) => {
    if (!orgId || finopsBusyId) return;
    setFinopsBusyId(tripId);
    try {
      await resetCircuitBreakerTrip(orgId, tripId);
      setFinops((prev) =>
        prev
          ? {
              ...prev,
              circuit_breakers: prev.circuit_breakers.map((cb) =>
                cb.trip_id === tripId ? { ...cb, status: "reset" } : cb,
              ),
            }
          : prev,
      );
      pushToast({ tone: "success", title: `Circuit-breaker ${tripId} reset` });
    } catch (err) {
      if (isV9FeatureDisabledError(err)) {
        pushToast({
          tone: "info",
          title: "Preview mode: enable FinOps API flag to reset live trips",
        });
      } else {
        pushToast({ tone: "error", title: "Could not reset circuit-breaker" });
      }
    } finally {
      setFinopsBusyId(null);
    }
  };

  const handleRotateKms = async () => {
    if (!orgId || finopsBusyId) return;
    setFinopsBusyId("kms_rotate");
    try {
      const rotated = await rotateOrgKmsKey(orgId);
      setFinops((prev) => (prev ? { ...prev, kms: rotated } : prev));
      pushToast({
        tone: "success",
        title: `Per-Org KMS DEK rotated to v${rotated.key_version} (${rotated.envelope_prefix})`,
      });
    } catch (err) {
      if (isV9FeatureDisabledError(err)) {
        pushToast({ tone: "info", title: "Preview mode: KMS rotation requires API flag" });
      } else {
        pushToast({ tone: "error", title: "Could not rotate KMS DEK" });
      }
    } finally {
      setFinopsBusyId(null);
    }
  };

  const selectedSpan = useMemo(
    () =>
      flamegraph?.spans.find((s) => s.span_id === selectedSpanId) ?? flamegraph?.spans[0] ?? null,
    [flamegraph?.spans, selectedSpanId],
  );

  const selectedPin = useMemo(
    () => figmaPins.find((p) => p.id === selectedPinId) ?? figmaPins[0] ?? null,
    [figmaPins, selectedPinId],
  );

  const tabs: ReadonlyArray<{
    id: V9ControlTab;
    label: string;
    shortLabel: string;
    icon: typeof Fingerprint;
  }> = [
    { id: "webauthn", label: "Passkeys & Step-Up", shortLabel: "Passkeys", icon: Fingerprint },
    { id: "abac", label: "4-Tier ABAC & Simulator", shortLabel: "ABAC Policy", icon: ShieldCheck },
    { id: "finops", label: "FinOps, Breaker & KMS v2", shortLabel: "FinOps & KMS", icon: Cpu },
    { id: "otel", label: "OTel Traces, Evals & Figma", shortLabel: "OTel & Pins", icon: Flame },
    {
      id: "compliance",
      label: "Compliance, SIEM & Watchdog",
      shortLabel: "Compliance",
      icon: FileCheck2,
    },
  ];

  const totalUtilizationPct =
    finops && finops.total_budget_microcents > 0
      ? Math.min(
          100,
          Math.round((finops.total_spent_microcents / finops.total_budget_microcents) * 1000) / 10,
        )
      : 0;

  return (
    <div className="mx-auto max-w-6xl space-y-5 p-4 sm:p-6">
      {/* Studio Header */}
      <div className="flex flex-col gap-4 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] md:flex-row md:items-start md:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
              <ZeroTrustHitlIcon size={18} />
            </span>
            <span className="font-mono text-[11px] font-semibold tracking-wider text-[var(--k-accent)] uppercase">
              Kumiro V9 · Commercial Control Plane
            </span>
            <Badge tone="cyan">{activeWorkspace.name}</Badge>
          </div>
          <h1 className="mt-2 text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)] sm:text-[26px]">
            Zero-Trust Security, FinOps &amp; OTel Trace Studio
          </h1>
          <p className="mt-1 max-w-3xl text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
            Manage FIDO2 Passkey transaction step-up, simulate 4-tier ABAC blast radius over 10,000
            events, enforce microcent model routing &amp; KMS envelope rotation, and inspect OTel
            GenAI flamegraphs alongside 2-way Figma spatial pins.
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Link
            to={`${CONSOLE_URL}/replays/architecture-preview`}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
          >
            <Play className="h-3.5 w-3.5 text-[var(--k-accent)]" />
            Replay Studio
          </Link>
          <button
            type="button"
            onClick={() => {
              if (activeTab === "webauthn") {
                void loadWebAuthn();
              } else if (activeTab === "abac") {
                void loadAbac();
              } else if (activeTab === "finops") {
                void loadFinOps();
              } else if (activeTab === "otel") {
                if (effectiveRoomId) {
                  void loadOtelEcosystem(effectiveRoomId, activeTraceId);
                }
              } else if (activeTab === "compliance") {
                setComplianceRefreshKey((k) => k + 1);
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 text-[12.5px] font-medium text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {/* 5-Tab Bar with URL ?tab= sync and Arrow/Home/End keyboard navigation */}
      <div
        role="tablist"
        aria-label="V9 and V10 Control Center sections"
        onKeyDown={handleTabListKeyDown}
        className="grid grid-cols-2 gap-2 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1.5 sm:grid-cols-3 lg:grid-cols-5"
      >
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`v9-tab-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              aria-selected={selected}
              aria-controls={`v9-panel-${tab.id}`}
              data-testid={`v9-tab-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-[12.5px] font-semibold transition-colors ${
                selected
                  ? "border-[var(--k-accent-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                  : "border-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className="truncate 2xl:hidden">{tab.shortLabel}</span>
              <span className="hidden truncate 2xl:inline">{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* TAB 1: Passkeys & FIDO2 Transaction Step-Up */}
      {activeTab === "webauthn" && (
        <section
          role="tabpanel"
          id="v9-panel-webauthn"
          aria-labelledby="v9-tab-webauthn"
          className="space-y-4"
        >
          {webauthnPreview && (
            <PreviewBanner
              flagName="V9_WEBAUTHN_STEPUP_ENABLED"
              detail="Preview (not enabled for this workspace). Displaying the interactive Passkey enrollment and RFC 9470 step-up policy preview."
            />
          )}

          {webauthnLoading ? (
            <SkeletonRows rows={4} />
          ) : webauthnError || !stepUpPolicy ? (
            <ErrorRetryCard
              message={webauthnError ?? "Could not load Passkey security state."}
              onRetry={() => void loadWebAuthn()}
            />
          ) : (
            <div className="grid gap-4 lg:grid-cols-5">
              {/* Left: Credentials & Enrollment */}
              <div className="space-y-4 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] lg:col-span-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                      FIDO2 / WebAuthn Hardware Keys
                    </div>
                    <h2 className="mt-0.5 text-[17px] font-bold text-[var(--k-text)]">
                      Registered Passkeys ({credentials.length})
                    </h2>
                  </div>
                  <Badge tone="success">
                    <span translate="no" className="notranslate">
                      ES256 &amp; Ed25519
                    </span>
                  </Badge>
                </div>

                <form
                  onSubmit={(e) => void handleRegisterPasskey(e)}
                  className="flex flex-col gap-2.5 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5 sm:flex-row sm:items-end"
                >
                  <label className="flex-1 text-[12px] font-medium text-[var(--k-text-secondary)]">
                    Passkey device label
                    <input
                      type="text"
                      value={passkeyLabel}
                      onChange={(e) => setPasskeyLabel(e.target.value)}
                      placeholder="e.g. MacBook Touch ID or YubiKey 5C"
                      maxLength={80}
                      className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={webauthnBusy}
                    data-testid="register-passkey-btn"
                    className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                  >
                    <Fingerprint className="h-4 w-4" />
                    {webauthnBusy ? "Enrolling…" : "Register Passkey"}
                  </button>
                </form>

                <div className="space-y-2.5">
                  {credentials.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 p-5 text-center text-[13px] text-[var(--k-text-muted)]">
                      No passkeys enrolled yet. Register a platform authenticator or hardware key to
                      authorize high-risk agent actions.
                    </div>
                  ) : (
                    credentials.map((cred) => (
                      <div
                        key={cred.id}
                        className="flex flex-col gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 p-3.5 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-3">
                          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                            <KeyRound className="h-4 w-4" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[13.5px] font-semibold text-[var(--k-text)]">
                                {cred.label}
                              </span>
                              <Badge tone={cred.status === "active" ? "success" : "danger"}>
                                {cred.status}
                              </Badge>
                              <Badge tone="neutral">
                                <span translate="no" className="notranslate">
                                  {cred.algorithm}
                                </span>
                              </Badge>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-[var(--k-text-muted)]">
                              <code translate="no" className="notranslate break-all">
                                {cred.credential_id_b64url || cred.id}
                              </code>
                              <span translate="no" className="notranslate">
                                · signCount: {cred.sign_count}
                              </span>
                              {cred.transports.length > 0 && (
                                <span translate="no" className="notranslate">
                                  · {cred.transports.join(", ")}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <button
                          type="button"
                          disabled={webauthnBusy || cred.status === "revoked"}
                          aria-label={`Revoke passkey ${cred.label}`}
                          onClick={() => void handleRevokeCredential(cred)}
                          className="inline-flex shrink-0 items-center justify-center gap-1.5 self-start rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-danger)] transition-colors hover:border-[var(--k-danger)] disabled:opacity-45 sm:self-center"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          {cred.status === "revoked" ? "Revoked" : "Revoke"}
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Right: RFC 9470 Step-Up Policy */}
              <form
                onSubmit={(e) => void handleSaveStepUpPolicy(e)}
                className="space-y-4 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] lg:col-span-2"
              >
                <div>
                  <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                    RFC 9470 Transaction Binding
                  </div>
                  <h2 className="mt-0.5 text-[17px] font-bold text-[var(--k-text)]">
                    Step-Up Enforcement Policy
                  </h2>
                </div>

                <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3">
                  <input
                    type="checkbox"
                    checked={stepUpPolicy.require_for_merge}
                    onChange={(e) =>
                      setStepUpPolicy((prev) =>
                        prev ? { ...prev, require_for_merge: e.target.checked } : prev,
                      )
                    }
                    className="mt-1 h-4 w-4 accent-[var(--k-accent)]"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-semibold text-[var(--k-text)]">
                      Require for Pull Request Merges
                    </span>
                    <span className="block text-[11.5px] text-[var(--k-text-muted)]">
                      Cryptographically binds SHA-256 merge payload digest to a fresh hardware key
                      signature.
                    </span>
                  </span>
                </label>

                <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3">
                  <input
                    type="checkbox"
                    checked={stepUpPolicy.require_for_risky_approval}
                    onChange={(e) =>
                      setStepUpPolicy((prev) =>
                        prev ? { ...prev, require_for_risky_approval: e.target.checked } : prev,
                      )
                    }
                    className="mt-1 h-4 w-4 accent-[var(--k-accent)]"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-semibold text-[var(--k-text)]">
                      Require for Risky Agent Approvals
                    </span>
                    <span className="block text-[11.5px] text-[var(--k-text-muted)]">
                      Enforces hardware step-up for external sends, tainted contexts, and HITL
                      gates.
                    </span>
                  </span>
                </label>

                <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                  Critical Spend Threshold (cents USD)
                  <input
                    type="number"
                    min={0}
                    step={100}
                    aria-label="Critical spend threshold cents"
                    value={stepUpPolicy.require_for_critical_spend_cents}
                    onChange={(e) =>
                      setStepUpPolicy((prev) =>
                        prev
                          ? {
                              ...prev,
                              require_for_critical_spend_cents: Math.max(
                                0,
                                Number(e.target.value) || 0,
                              ),
                            }
                          : prev,
                      )
                    }
                    className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                  />
                  <span className="mt-1 block font-mono text-[11px] text-[var(--k-text-muted)]">
                    Triggers step-up at $
                    {(stepUpPolicy.require_for_critical_spend_cents / 100).toFixed(2)} USD
                  </span>
                </label>

                <button
                  type="submit"
                  disabled={webauthnBusy}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2.5 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                >
                  <ShieldCheck className="h-4 w-4" />
                  Save Step-Up Policy
                </button>
              </form>
            </div>
          )}
        </section>
      )}

      {/* TAB 2: 4-Tier ABAC Policy & Blast-Radius Simulator */}
      {activeTab === "abac" && (
        <section
          role="tabpanel"
          id="v9-panel-abac"
          aria-labelledby="v9-tab-abac"
          className="space-y-4"
        >
          {abacPreview && (
            <PreviewBanner
              flagName="V9_ABAC_SIMULATOR_ENABLED"
              detail="Displaying interactive 4-Tier ABAC policy authoring (FORBID > ESCALATE_HITL > PERMIT), Agent Capability Sandbox, and 10,000-event dry-run blast-radius simulator."
            />
          )}

          {abacLoading ? (
            <SkeletonRows rows={4} />
          ) : abacError || !sandbox ? (
            <ErrorRetryCard
              message={abacError ?? "Could not load ABAC policies."}
              onRetry={() => void loadAbac()}
            />
          ) : (
            <>
              <div className="grid gap-4 lg:grid-cols-2">
                {/* Rule Composer + 10,000-Event Dry-Run Simulator */}
                <form
                  onSubmit={(e) => void handleCreateRule(e)}
                  className="space-y-3.5 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div
                        translate="no"
                        className="notranslate font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase"
                      >
                        Precedence: FORBID &gt; ESCALATE_HITL &gt; PERMIT
                      </div>
                      <h2 className="mt-0.5 text-[17px] font-bold text-[var(--k-text)]">
                        4-Tier ABAC Rule Composer
                      </h2>
                    </div>
                    <Badge
                      tone={
                        ruleMode === "ENFORCE"
                          ? "danger"
                          : ruleMode === "DISABLED"
                            ? "neutral"
                            : "warning"
                      }
                    >
                      <span translate="no" className="notranslate">
                        {ruleMode}
                      </span>
                    </Badge>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <label className="text-[12px] font-medium text-[var(--k-text-secondary)] sm:col-span-2">
                      Rule Name
                      <input
                        type="text"
                        value={ruleName}
                        onChange={(e) => setRuleName(e.target.value)}
                        placeholder="e.g. Escalate cross-repo production writes"
                        className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      />
                    </label>

                    <label className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                      Policy Tier
                      <select
                        aria-label="Policy tier"
                        value={ruleTier}
                        onChange={(e) => {
                          const next = e.target.value as AbacTierOption;
                          setRuleTier(next);
                          if (next === "room" && !ruleRoomId && rooms[0]) {
                            setRuleRoomId(rooms[0].id);
                          }
                        }}
                        className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      >
                        <option value="org">Tier 1 · Organization</option>
                        <option value="department">Tier 2 · Department</option>
                        <option value="room">Tier 3 · Room</option>
                        <option value="agent">Tier 4 · Agent</option>
                      </select>
                    </label>

                    {ruleTier === "department" && (
                      <label className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                        Department ID
                        <input
                          type="text"
                          translate="no"
                          aria-label="ABAC department ID"
                          value={ruleDepartmentId}
                          onChange={(e) => setRuleDepartmentId(e.target.value)}
                          placeholder="dept_..."
                          className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                        />
                      </label>
                    )}

                    {ruleTier === "room" && (
                      <label className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                        Room
                        {rooms.length > 0 ? (
                          <select
                            aria-label="ABAC room ID"
                            value={ruleRoomId}
                            onChange={(e) => setRuleRoomId(e.target.value)}
                            className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                          >
                            <option value="">Select a room…</option>
                            {rooms.map((r) => (
                              <option key={r.id} value={r.id}>
                                #{r.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            translate="no"
                            aria-label="ABAC room ID"
                            value={ruleRoomId}
                            onChange={(e) => setRuleRoomId(e.target.value)}
                            placeholder="room_..."
                            className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                          />
                        )}
                      </label>
                    )}

                    {ruleTier === "agent" && (
                      <label className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                        Agent Employee ID
                        <input
                          type="text"
                          translate="no"
                          aria-label="ABAC employee ID"
                          value={ruleEmployeeId}
                          onChange={(e) => setRuleEmployeeId(e.target.value)}
                          placeholder="emp_..."
                          className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                        />
                      </label>
                    )}

                    <label className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                      Decision Effect
                      <select
                        translate="no"
                        value={ruleEffect}
                        onChange={(e) => setRuleEffect(e.target.value as AbacEffect)}
                        className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      >
                        <option value="FORBID">FORBID</option>
                        <option value="ESCALATE_HITL">ESCALATE_HITL</option>
                        <option value="PERMIT">PERMIT</option>
                      </select>
                    </label>

                    <label className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                      Enforcement Mode
                      <select
                        translate="no"
                        aria-label="Enforcement mode"
                        value={ruleMode}
                        onChange={(e) => setRuleMode(e.target.value as AbacEnforcementMode)}
                        className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      >
                        <option value="SHADOW_ENFORCE">SHADOW_ENFORCE</option>
                        <option value="ENFORCE">ENFORCE</option>
                        <option value="DISABLED">DISABLED</option>
                      </select>
                    </label>

                    <label className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                      Action Pattern
                      <input
                        type="text"
                        translate="no"
                        value={ruleAction}
                        onChange={(e) => setRuleAction(e.target.value)}
                        className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      />
                    </label>

                    <label className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                      Resource Pattern
                      <input
                        type="text"
                        translate="no"
                        value={ruleResource}
                        onChange={(e) => setRuleResource(e.target.value)}
                        className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      />
                    </label>

                    <label className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                      Condition Expression
                      <input
                        type="text"
                        translate="no"
                        value={ruleCondition}
                        onChange={(e) => setRuleCondition(e.target.value)}
                        className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      />
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={simulating}
                      data-testid="abac-simulate-btn"
                      onClick={() => void handleRunSimulation()}
                      className="inline-flex items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      {simulating
                        ? "Simulating 10,000 Events…"
                        : "Run 10,000-Event Dry-Run Simulation"}
                    </button>
                    <button
                      type="submit"
                      disabled={abacBusy || !ruleName.trim() || missingAbacScopeTarget}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)] disabled:opacity-45"
                    >
                      Save Policy Rule
                    </button>
                  </div>
                </form>

                {/* Agent Capability Sandbox (raw string drafts so typing commas works smoothly!) */}
                <div className="space-y-3.5 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                        Zero-Trust Execution Envelope
                      </div>
                      <h2 className="mt-0.5 text-[17px] font-bold text-[var(--k-text)]">
                        Agent Capability Sandbox
                      </h2>
                    </div>
                    <Badge tone="violet">
                      <span translate="no" className="notranslate">
                        {sandbox.max_data_classification.toUpperCase()}
                      </span>
                    </Badge>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <label className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                      Max Data Classification
                      <select
                        translate="no"
                        aria-label="Max data classification"
                        value={sandbox.max_data_classification}
                        onChange={(e) =>
                          setSandbox((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  max_data_classification: e.target.value as DataClassification,
                                }
                              : prev,
                          )
                        }
                        className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      >
                        <option value="public">public</option>
                        <option value="internal">internal</option>
                        <option value="confidential">confidential</option>
                        <option value="restricted">restricted</option>
                      </select>
                    </label>

                    <label className="text-[12px] font-medium text-[var(--k-text-secondary)]">
                      Max Spend / Turn (microcents)
                      <input
                        type="number"
                        min={0}
                        step={1_000_000}
                        aria-label="Max spend microcents per turn"
                        value={sandbox.max_spend_microcents_per_turn}
                        onChange={(e) =>
                          setSandbox((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  max_spend_microcents_per_turn: Math.max(
                                    0,
                                    Number(e.target.value) || 0,
                                  ),
                                }
                              : prev,
                          )
                        }
                        className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      />
                      <span className="mt-0.5 block font-mono text-[10.5px] text-[var(--k-text-muted)]">
                        = {formatMicrocentsUsd(sandbox.max_spend_microcents_per_turn)} / turn
                      </span>
                    </label>
                  </div>

                  <label className="block text-[12px] font-medium text-[var(--k-text-secondary)]">
                    Allowed MCP Tools (comma-separated)
                    <input
                      type="text"
                      translate="no"
                      aria-label="Allowed MCP tools"
                      value={mcpToolsDraft}
                      onChange={(e) => setMcpToolsDraft(e.target.value)}
                      onBlur={() =>
                        setSandbox((prev) =>
                          prev ? { ...prev, allowed_mcp_tools: parseCsvList(mcpToolsDraft) } : prev,
                        )
                      }
                      className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </label>

                  <label className="block text-[12px] font-medium text-[var(--k-text-secondary)]">
                    Allowed Repo Path Globs
                    <input
                      type="text"
                      translate="no"
                      aria-label="Allowed repo path globs"
                      value={repoGlobsDraft}
                      onChange={(e) => setRepoGlobsDraft(e.target.value)}
                      onBlur={() =>
                        setSandbox((prev) =>
                          prev
                            ? { ...prev, allowed_repo_path_globs: parseCsvList(repoGlobsDraft) }
                            : prev,
                        )
                      }
                      className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </label>

                  <label className="block text-[12px] font-medium text-[var(--k-text-secondary)]">
                    Egress Domain Allowlist
                    <input
                      type="text"
                      translate="no"
                      aria-label="Egress domain allowlist"
                      value={egressDomainsDraft}
                      onChange={(e) => setEgressDomainsDraft(e.target.value)}
                      onBlur={() =>
                        setSandbox((prev) =>
                          prev
                            ? { ...prev, egress_domain_allowlist: parseCsvList(egressDomainsDraft) }
                            : prev,
                        )
                      }
                      className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </label>

                  <div className="flex justify-end pt-1">
                    <button
                      type="button"
                      disabled={abacBusy}
                      data-testid="save-sandbox-btn"
                      onClick={() => void handleSaveSandbox()}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)] disabled:opacity-45"
                    >
                      <Save className="h-3.5 w-3.5" />
                      Save Sandbox
                    </button>
                  </div>
                </div>
              </div>

              {/* Blast-Radius Simulation Chart */}
              {simulation && (
                <div
                  data-testid="abac-simulation-result"
                  className="space-y-4 rounded-[20px] border border-[var(--k-accent-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-accent)] uppercase">
                        Blast-Radius Comparison · {fmtInt(simulation.evaluated_events)} Events
                      </div>
                      <h3 className="mt-0.5 text-[16px] font-bold text-[var(--k-text)]">
                        Dry-Run Decision Delta
                      </h3>
                    </div>
                    <Badge tone="cyan">{simulation.duration_ms}ms</Badge>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    {[
                      {
                        label: "allow_to_deny",
                        value: simulation.allow_to_deny,
                        barClass: "bg-[var(--k-danger)]",
                        tone: "danger" as const,
                      },
                      {
                        label: "deny_to_allow",
                        value: simulation.deny_to_allow,
                        barClass: "bg-[var(--k-accent)]",
                        tone: "accent" as const,
                      },
                      {
                        label: "escalate_hitl_count",
                        value: simulation.escalate_hitl_count,
                        barClass: "bg-[var(--k-warning)]",
                        tone: "warning" as const,
                      },
                      {
                        label: "unchanged_count",
                        value: simulation.unchanged_count,
                        barClass: "bg-[var(--k-success)]",
                        tone: "success" as const,
                      },
                    ].map((metric) => {
                      const pct =
                        simulation.evaluated_events > 0
                          ? Math.min(
                              100,
                              Math.round((metric.value / simulation.evaluated_events) * 1000) / 10,
                            )
                          : 0;
                      return (
                        <div
                          key={metric.label}
                          className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <code
                              translate="no"
                              className="notranslate font-mono text-[11px] font-semibold text-[var(--k-text-secondary)]"
                            >
                              {metric.label}
                            </code>
                            <Badge tone={metric.tone}>{pct}%</Badge>
                          </div>
                          <div className="mt-2 font-mono text-[22px] font-bold text-[var(--k-text)]">
                            {fmtInt(metric.value)}
                          </div>
                          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[var(--k-bg-tonal)]">
                            <div
                              className={`h-full rounded-full ${metric.barClass}`}
                              style={{ width: `${Math.max(metric.value > 0 ? 4 : 0, pct)}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {simulation.top_affected_actions.length > 0 && (
                    <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/70 p-3">
                      <div className="mb-2 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                        Top Affected Actions
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {simulation.top_affected_actions.map((item) => (
                          <div
                            key={`${item.action}:${item.delta}`}
                            className="inline-flex items-center gap-2 rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-1.5 font-mono text-[11.5px]"
                          >
                            <code
                              translate="no"
                              className="notranslate font-semibold text-[var(--k-text)]"
                            >
                              {item.action}
                            </code>
                            <Badge
                              tone={
                                item.delta === "allow_to_deny"
                                  ? "danger"
                                  : item.delta === "escalate_hitl"
                                    ? "warning"
                                    : "accent"
                              }
                            >
                              <span translate="no" className="notranslate">
                                {item.delta}
                              </span>
                            </Badge>
                            <span className="text-[var(--k-text-muted)]">{fmtInt(item.count)}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Active Policy Table */}
              <div className="rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
                <h3 className="text-[15.5px] font-bold text-[var(--k-text)]">
                  Active 4-Tier Policy Rules ({policies.length})
                </h3>
                {policies.length === 0 ? (
                  <p className="mt-3 mb-0 text-[13px] text-[var(--k-text-muted)]">
                    No ABAC policy rules defined yet. Compose a rule above and simulate its impact
                    before enforcing.
                  </p>
                ) : (
                  <div className="mt-3 space-y-2">
                    {policies.map((rule) => (
                      <div
                        key={rule.id}
                        className="flex flex-col gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 p-3 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge
                              tone={
                                rule.effect === "FORBID"
                                  ? "danger"
                                  : rule.effect === "ESCALATE_HITL"
                                    ? "warning"
                                    : "success"
                              }
                            >
                              <span translate="no" className="notranslate">
                                {rule.effect}
                              </span>
                            </Badge>
                            <Badge tone="neutral">
                              <span translate="no" className="notranslate">
                                {rule.tier}
                              </span>
                            </Badge>
                            <Badge
                              tone={
                                rule.enforcement_mode === "ENFORCE"
                                  ? "accent"
                                  : rule.enforcement_mode === "DISABLED"
                                    ? "neutral"
                                    : "violet"
                              }
                            >
                              <span translate="no" className="notranslate">
                                {rule.enforcement_mode}
                              </span>
                            </Badge>
                            <span className="text-[13px] font-semibold text-[var(--k-text)]">
                              {rule.name}
                            </span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-[var(--k-text-muted)]">
                            <code translate="no" className="notranslate">
                              {rule.action_pattern}
                            </code>
                            <span>on</span>
                            <code translate="no" className="notranslate">
                              {rule.resource_pattern}
                            </code>
                            <span>·</span>
                            <code translate="no" className="notranslate break-all">
                              {rule.condition_summary}
                            </code>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={abacBusy}
                          aria-label={`Delete rule ${rule.name}`}
                          onClick={() => void handleDeleteRule(rule)}
                          className="inline-flex shrink-0 items-center justify-center gap-1.5 self-end rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-2 text-[12px] font-medium text-[var(--k-text-muted)] hover:border-[var(--k-danger-border)] hover:text-[var(--k-danger)] sm:self-center"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span className="sm:hidden">Delete</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      )}

      {/* TAB 3: FinOps Microcent Router, Circuit-Breaker & KMS Envelope v2 */}
      {activeTab === "finops" && (
        <section
          role="tabpanel"
          id="v9-panel-finops"
          aria-labelledby="v9-tab-finops"
          className="space-y-4"
        >
          {finopsPreview && (
            <PreviewBanner
              flagName="V9_FINOPS_ROUTER_KMS_V2_ENABLED"
              detail="Displaying microcent department ledger, 70%/90% automatic model downgrade thresholds, EWMA & 6-turn loop circuit-breakers, and Per-Org KMS Envelope v2 rotation."
            />
          )}

          {finopsLoading ? (
            <SkeletonRows rows={4} />
          ) : finopsError || !finops ? (
            <ErrorRetryCard
              message={finopsError ?? "Could not load FinOps telemetry."}
              onRetry={() => void loadFinOps()}
            />
          ) : (
            <>
              {/* Top KPI Strip */}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-xs)]">
                  <div className="flex items-center justify-between text-[11.5px] font-semibold text-[var(--k-text-muted)]">
                    <span>Period Ledger ({finops.period_ym})</span>
                    <FinOpsBreakerIcon size={16} className="text-[var(--k-accent)]" />
                  </div>
                  <div className="mt-2 font-mono text-[22px] font-bold text-[var(--k-text)]">
                    {formatMicrocentsUsd(finops.total_spent_microcents)}
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-[var(--k-text-muted)]">
                    <span translate="no" className="notranslate">
                      {fmtInt(finops.total_spent_microcents)} µ¢
                    </span>{" "}
                    ({totalUtilizationPct}%)
                  </div>
                </div>

                <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-xs)]">
                  <div className="text-[11.5px] font-semibold text-[var(--k-text-muted)]">
                    Auto-Downgrade Thresholds
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Badge tone="warning">{finops.downgrade_threshold_warn_pct}% Warn</Badge>
                    <Badge tone="danger">{finops.downgrade_threshold_hard_pct}% Fallback</Badge>
                  </div>
                  <p className="mt-2 mb-0 text-[11.5px] text-[var(--k-text-muted)]">
                    Routes excess turns to fast-tier models automatically.
                  </p>
                </div>

                <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-xs)]">
                  <div className="text-[11.5px] font-semibold text-[var(--k-text-muted)]">
                    Circuit-Breakers
                  </div>
                  <div className="mt-2 font-mono text-[22px] font-bold text-[var(--k-text)]">
                    {finops.circuit_breakers.filter((cb) => cb.status === "tripped").length} Tripped
                  </div>
                  <div className="mt-1 text-[11.5px] text-[var(--k-text-muted)]">
                    EWMA anomaly &amp; 6-turn loop guard
                  </div>
                </div>

                <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-xs)]">
                  <div className="flex items-center justify-between text-[11.5px] font-semibold text-[var(--k-text-muted)]">
                    <span>Per-Org KMS DEK</span>
                    <Lock className="h-4 w-4 text-[var(--k-success)]" />
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <code
                      translate="no"
                      className="notranslate font-mono text-[16px] font-bold text-[var(--k-text)]"
                    >
                      {`${finops.kms.envelope_prefix} · v${finops.kms.key_version}`}
                    </code>
                    <Badge tone="success">Active</Badge>
                  </div>
                  <div className="mt-1 text-[11.5px] text-[var(--k-text-muted)]">
                    {finops.kms.rotation_interval_days}-day rotation window
                  </div>
                </div>
              </div>

              {/* Department Microcent Budgets */}
              <div className="rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                      Department Microcent Router
                    </div>
                    <h2 className="mt-0.5 text-[17px] font-bold text-[var(--k-text)]">
                      Budgets &amp; 70% / 90% Model Downgrade Gauges
                    </h2>
                  </div>
                  <span
                    translate="no"
                    className="notranslate font-mono text-[11px] text-[var(--k-text-muted)]"
                  >
                    1 USD = 100,000,000 µ¢
                  </span>
                </div>

                {finops.departments.length === 0 ? (
                  <p className="mt-4 mb-0 text-[13px] text-[var(--k-text-muted)]">
                    No department microcent budgets configured yet.
                  </p>
                ) : (
                  <div className="mt-4 space-y-3">
                    {finops.departments.map((dept) => {
                      const barTone =
                        dept.utilization_pct >= 90
                          ? "bg-[var(--k-danger)]"
                          : dept.utilization_pct >= 70
                            ? "bg-[var(--k-warning)]"
                            : "bg-[var(--k-accent)]";
                      const tierLabel =
                        dept.active_model_tier === "fallback_90"
                          ? "90% Fallback Model"
                          : dept.active_model_tier === "downgraded_70"
                            ? "70% Economy Tier"
                            : "Primary Model";
                      return (
                        <div
                          key={dept.department_id}
                          className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 p-3.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[13.5px] font-semibold text-[var(--k-text)]">
                                {dept.department_name}
                              </span>
                              <Badge
                                tone={
                                  dept.active_model_tier === "fallback_90"
                                    ? "danger"
                                    : dept.active_model_tier === "downgraded_70"
                                      ? "warning"
                                      : "success"
                                }
                              >
                                {tierLabel}
                              </Badge>
                            </div>
                            <div className="font-mono text-[12px] text-[var(--k-text-secondary)]">
                              {formatMicrocentsUsd(dept.spent_microcents)} /{" "}
                              {formatMicrocentsUsd(dept.budget_microcents)} ({dept.utilization_pct}
                              %)
                            </div>
                          </div>
                          <div className="relative mt-2.5 h-2.5 w-full overflow-hidden rounded-full bg-[var(--k-bg-tonal)]">
                            <div
                              className={`h-full rounded-full transition-all ${barTone}`}
                              style={{ width: `${Math.min(100, dept.utilization_pct)}%` }}
                            />
                            <span
                              aria-hidden="true"
                              title="70% model downgrade threshold"
                              className="absolute inset-y-0 left-[70%] w-[2px] bg-[var(--k-warning)]"
                            />
                            <span
                              aria-hidden="true"
                              title="90% hard fallback threshold"
                              className="absolute inset-y-0 left-[90%] w-[2px] bg-[var(--k-danger)]"
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="grid gap-4 lg:grid-cols-2">
                {/* EWMA & 6-Turn Loop Circuit-Breaker */}
                <div className="space-y-3 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
                  <div>
                    <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                      Runaway Protection
                    </div>
                    <h2 className="mt-0.5 text-[17px] font-bold text-[var(--k-text)]">
                      EWMA &amp; 6-Turn Loop Circuit-Breaker
                    </h2>
                  </div>

                  {finops.circuit_breakers.length === 0 ? (
                    <p className="mb-0 text-[13px] text-[var(--k-text-muted)]">
                      No circuit-breaker trips recorded. All rooms are operating within EWMA &amp;
                      turn bounds.
                    </p>
                  ) : (
                    finops.circuit_breakers.map((trip) => (
                      <div
                        key={trip.trip_id}
                        className="flex flex-col gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 p-3.5 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[13px] font-semibold text-[var(--k-text)]">
                              {trip.agent_name || trip.employee_id || "—"}
                            </span>
                            <Badge tone={trip.status === "tripped" ? "danger" : "success"}>
                              <span translate="no" className="notranslate">
                                {trip.status.toUpperCase()}
                              </span>
                            </Badge>
                            <Badge tone="neutral">
                              {trip.trigger_kind === "six_turn_loop"
                                ? trip.loop_turns !== null
                                  ? `${trip.loop_turns}-Turn Loop`
                                  : "6-Turn Loop"
                                : trip.ewma_ratio !== null
                                  ? `EWMA ${trip.ewma_ratio}x`
                                  : "EWMA Spike"}
                            </Badge>
                          </div>
                          <div className="mt-1 font-mono text-[11px] text-[var(--k-text-muted)]">
                            <span translate="no" className="notranslate">
                              {trip.room_name ? `#${trip.room_name}` : trip.room_id || "—"} ·{" "}
                              {trip.trip_id}
                            </span>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={trip.status === "reset" || finopsBusyId !== null}
                          onClick={() => void handleResetBreaker(trip.trip_id)}
                          className="inline-flex shrink-0 items-center justify-center gap-1.5 self-start rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)] disabled:opacity-45 sm:self-center"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          {trip.status === "reset" ? "Reset" : "Reset Breaker"}
                        </button>
                      </div>
                    ))
                  )}
                </div>

                {/* KMS Envelope v2 Card */}
                <div className="flex flex-col justify-between gap-4 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                          Envelope Encryption v2
                        </div>
                        <h2 className="mt-0.5 text-[17px] font-bold text-[var(--k-text)]">
                          Per-Org KMS DEK Lifecycle
                        </h2>
                      </div>
                      <MerkleAuditIcon size={20} className="text-[var(--k-accent)]" />
                    </div>

                    <dl className="grid grid-cols-2 gap-2.5 text-[12px]">
                      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3">
                        <dt className="text-[var(--k-text-muted)]">Envelope Prefix</dt>
                        <dd
                          translate="no"
                          className="notranslate mt-1 font-mono text-[13px] font-semibold text-[var(--k-accent)]"
                        >
                          {finops.kms.envelope_prefix}
                        </dd>
                      </div>
                      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3">
                        <dt className="text-[var(--k-text-muted)]">Key Version</dt>
                        <dd
                          translate="no"
                          className="notranslate mt-1 font-mono text-[13px] font-semibold text-[var(--k-text)]"
                        >
                          {`v${finops.kms.key_version} (${finops.kms.key_id})`}
                        </dd>
                      </div>
                      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3">
                        <dt className="text-[var(--k-text-muted)]">Wrapped Records</dt>
                        <dd className="mt-1 font-mono text-[13px] font-semibold text-[var(--k-text)]">
                          {fmtInt(finops.kms.wrapped_records_count)}
                        </dd>
                      </div>
                      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3">
                        <dt className="text-[var(--k-text-muted)]">Rotation Policy</dt>
                        <dd className="mt-1 font-mono text-[13px] font-semibold text-[var(--k-text)]">
                          Every {finops.kms.rotation_interval_days} days
                        </dd>
                      </div>
                      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3">
                        <dt className="text-[var(--k-text-muted)]">Last Rotated</dt>
                        <dd
                          title={finops.kms.last_rotated_at || undefined}
                          className="mt-1 font-mono text-[12.5px] font-semibold text-[var(--k-text)]"
                        >
                          {finops.kms.last_rotated_at
                            ? finops.kms.last_rotated_at.slice(0, 10)
                            : "Never"}
                        </dd>
                      </div>
                      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3">
                        <dt className="text-[var(--k-text-muted)]">Next Rotation Due</dt>
                        <dd
                          title={finops.kms.next_rotation_due_at || undefined}
                          className="mt-1 font-mono text-[12.5px] font-semibold text-[var(--k-text)]"
                        >
                          {finops.kms.next_rotation_due_at
                            ? finops.kms.next_rotation_due_at.slice(0, 10)
                            : "—"}
                        </dd>
                      </div>
                    </dl>
                  </div>

                  <button
                    type="button"
                    disabled={finopsBusyId !== null}
                    data-testid="kms-rotate-btn"
                    onClick={() => void handleRotateKms()}
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2.5 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                  >
                    <RefreshCw className="h-4 w-4" />
                    {finopsBusyId === "kms_rotate"
                      ? "Rotating DEK…"
                      : "Rotate Per-Org KMS DEK (90-Day Cycle)"}
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      )}

      {/* TAB 4: OTel GenAI Trace Flamegraph, Rubric Eval Gate & 2-Way Ecosystem */}
      {activeTab === "otel" && (
        <section
          role="tabpanel"
          id="v9-panel-otel"
          aria-labelledby="v9-tab-otel"
          className="space-y-4"
        >
          {otelPreview && (
            <PreviewBanner
              flagName="V9_OTEL_EVAL_GATE_ENABLED / V9_ECOSYSTEM_2WAY_ENABLED"
              detail="Displaying interactive OTel gen_ai.* span waterfall flamegraph, Automated Rubric Eval Gate, Remote OAuth 2.1 MCP Tool Routers, and 2-Way Figma Spatial Pin canvas."
            />
          )}

          {!effectiveRoomId ? (
            <div data-testid="otel-no-rooms-empty">
              <EmptyState
                title="Create a room first"
                description="Create a room in your workspace to inspect OTel trace flamegraphs, rubric evaluations, and Figma spatial pins."
              />
            </div>
          ) : (
            <>
              {/* Room & Trace Selector (explicit submit so typing trace ID does not spam fetches!) */}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!effectiveRoomId) return;
                  const nextTrace = traceIdInput.trim();
                  loadedTabsRef.current.otelKey = `${orgId}:${effectiveRoomId}:${nextTrace}`;
                  setActiveTraceId(nextTrace);
                  void loadOtelEcosystem(effectiveRoomId, nextTrace);
                }}
                className="flex flex-wrap items-end gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-xs)]"
              >
                <label className="min-w-[180px] flex-1 text-[12px] font-medium text-[var(--k-text-secondary)]">
                  Target Room
                  <select
                    aria-label="Target room for traces"
                    value={effectiveRoomId}
                    onChange={(e) => setSelectedRoomId(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                  >
                    {rooms.map((r) => (
                      <option key={r.id} value={r.id}>
                        #{r.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="min-w-[200px] flex-1 text-[12px] font-medium text-[var(--k-text-secondary)]">
                  OTel Trace ID
                  <input
                    type="text"
                    translate="no"
                    aria-label="OTel Trace ID"
                    value={traceIdInput}
                    onChange={(e) => setTraceIdInput(e.target.value)}
                    placeholder="Latest trace (or paste trace ID)"
                    className="notranslate mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                  />
                </label>
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)]"
                >
                  <Activity className="h-3.5 w-3.5" />
                  Load Trace
                </button>
              </form>

              {otelLoading ? (
                <SkeletonRows rows={4} />
              ) : otelError ? (
                <ErrorRetryCard
                  message={otelError}
                  onRetry={() => void loadOtelEcosystem(effectiveRoomId, activeTraceId)}
                />
              ) : (
                <>
                  {/* Interactive OTel GenAI Waterfall Flamegraph */}
                  <div
                    data-testid="otel-flamegraph"
                    className="space-y-4 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div
                          translate="no"
                          className="notranslate font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase"
                        >
                          OpenTelemetry GenAI Semantic Conventions (gen_ai.*)
                        </div>
                        <h2 className="mt-0.5 text-[17px] font-bold text-[var(--k-text)]">
                          Trace Waterfall Flamegraph
                        </h2>
                      </div>
                      {flamegraph && (
                        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                          <Badge tone="accent">{flamegraph.total_duration_ms}ms</Badge>
                          <Badge tone="cyan">
                            {fmtInt(flamegraph.total_input_tokens)} in /{" "}
                            {fmtInt(flamegraph.total_output_tokens)} out
                          </Badge>
                          <Badge tone="violet">
                            {formatMicrocentsUsd(flamegraph.total_cost_microcents)}
                          </Badge>
                        </div>
                      )}
                    </div>

                    {/* Waterfall Span Rows */}
                    {!flamegraph || flamegraph.spans.length === 0 ? (
                      <EmptyState
                        title="No trace spans recorded"
                        description="Trigger an agent turn or tool call in this room to inspect gen_ai.* flamegraph spans."
                      />
                    ) : (
                      <ul
                        className="m-0 list-none space-y-2 p-0"
                        aria-label="OTel flamegraph spans"
                      >
                        {flamegraph.spans.map((span) => {
                          const totalDur = Math.max(1, flamegraph.total_duration_ms);
                          const leftPct = Math.min(
                            96,
                            Math.round((span.start_offset_ms / totalDur) * 1000) / 10,
                          );
                          const widthPct = Math.max(
                            4,
                            Math.min(
                              100 - leftPct,
                              Math.round((span.duration_ms / totalDur) * 1000) / 10,
                            ),
                          );
                          const active = selectedSpan?.span_id === span.span_id;
                          const barColor =
                            span.status === "error"
                              ? "bg-[var(--k-danger)]"
                              : span.status === "hitl_paused"
                                ? "bg-[var(--k-warning)]"
                                : span.depth === 0
                                  ? "bg-[var(--k-accent)]"
                                  : "bg-[var(--k-cyan)]";

                          return (
                            <li key={span.span_id}>
                              <button
                                type="button"
                                aria-pressed={active}
                                onClick={() => setSelectedSpanId(span.span_id)}
                                className={`grid w-full grid-cols-1 gap-2 rounded-xl border p-2.5 text-left transition-colors md:grid-cols-12 md:items-center ${
                                  active
                                    ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)]/70"
                                    : "border-[var(--k-border)] bg-[var(--k-bg-elevated)]/55 hover:border-[var(--k-border-strong)]"
                                }`}
                              >
                                <div
                                  className="min-w-0 md:col-span-5"
                                  style={{ paddingLeft: `${span.depth * 14}px` }}
                                >
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <code
                                      translate="no"
                                      className="notranslate truncate font-mono text-[12px] font-semibold text-[var(--k-text)]"
                                    >
                                      {span.name}
                                    </code>
                                    <span
                                      translate="no"
                                      className="notranslate rounded bg-[var(--k-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--k-text-muted)]"
                                    >
                                      {span.model}
                                    </span>
                                  </div>
                                  <div className="mt-0.5 font-mono text-[10.5px] text-[var(--k-text-muted)]">
                                    {fmtInt(span.input_tokens)}→{fmtInt(span.output_tokens)} tok ·{" "}
                                    {formatMicrocentsUsd(span.cost_microcents)}
                                  </div>
                                </div>

                                <div className="md:col-span-5">
                                  <div className="relative h-5 w-full overflow-hidden rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)]">
                                    <div
                                      className={`absolute inset-y-0.5 rounded-md ${barColor}`}
                                      style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                                    />
                                  </div>
                                </div>

                                <div className="flex items-center justify-between gap-2 font-mono text-[11px] md:col-span-2 md:justify-end">
                                  <span className="font-semibold text-[var(--k-text)]">
                                    {span.duration_ms}ms
                                  </span>
                                  <Badge
                                    tone={
                                      span.status === "error"
                                        ? "danger"
                                        : span.status === "hitl_paused"
                                          ? "warning"
                                          : "success"
                                    }
                                  >
                                    <span translate="no" className="notranslate">
                                      {span.status}
                                    </span>
                                  </Badge>
                                </div>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}

                    {/* Selected Span Inspector */}
                    {selectedSpan && (
                      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <code
                            translate="no"
                            className="notranslate font-mono text-[12.5px] font-semibold text-[var(--k-accent)]"
                          >
                            {selectedSpan.name} ({selectedSpan.span_id})
                          </code>
                          <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                            +{selectedSpan.start_offset_ms}ms · {selectedSpan.duration_ms}ms ·{" "}
                            {fmtInt(selectedSpan.cost_microcents)} µ¢
                          </span>
                        </div>
                        {selectedSpan.attributes && (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {Object.entries(selectedSpan.attributes).map(([k, v]) => (
                              <code
                                key={k}
                                translate="no"
                                className="notranslate rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2 py-1 font-mono text-[11px] text-[var(--k-text-secondary)]"
                              >
                                {k}={String(v)}
                              </code>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Automated Rubric Eval Gate */}
                  <div className="rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                          Automated Quality &amp; Safety Gate
                        </div>
                        <h2 className="mt-0.5 text-[17px] font-bold text-[var(--k-text)]">
                          Rubric Eval Gate Results ({evals.length})
                        </h2>
                      </div>
                      <Badge tone="success">CI Gate Linked</Badge>
                    </div>

                    {evals.length === 0 ? (
                      <p className="mt-3 mb-0 text-[13px] text-[var(--k-text-muted)]">
                        No automated rubric evaluations recorded for this room yet.
                      </p>
                    ) : (
                      <div className="mt-3 space-y-2.5">
                        {evals.map((ev) => (
                          <div
                            key={ev.id}
                            className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 p-3.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                {ev.passed ? (
                                  <CheckCircle2 className="h-4 w-4 text-[var(--k-success)]" />
                                ) : (
                                  <AlertTriangle className="h-4 w-4 text-[var(--k-danger)]" />
                                )}
                                <span className="text-[13.5px] font-semibold text-[var(--k-text)]">
                                  {ev.rubric_name}
                                </span>
                                <Badge tone={ev.passed ? "success" : "danger"}>
                                  {ev.score}/100 (min {ev.threshold})
                                </Badge>
                              </div>
                              <div className="flex items-center gap-2 font-mono text-[11px] text-[var(--k-text-muted)]">
                                <span translate="no" className="notranslate">
                                  {ev.target_ref}
                                </span>
                                <span>·</span>
                                <span translate="no" className="notranslate">
                                  {ev.judge_model}
                                </span>
                              </div>
                            </div>
                            <p className="mt-1.5 mb-0 text-[12.5px] text-[var(--k-text-secondary)]">
                              {ev.rationale}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* 2-Way Ecosystem: Remote OAuth 2.1 MCP Tool Routers + Figma Spatial Pins */}
                  <div className="grid gap-4 lg:grid-cols-2">
                    {/* Remote OAuth 2.1 MCP Tool Routers */}
                    <div className="space-y-3 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div
                            translate="no"
                            className="notranslate font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase"
                          >
                            Pinned OAuth 2.1 + DPoP
                          </div>
                          <h2 className="mt-0.5 text-[16.5px] font-bold text-[var(--k-text)]">
                            Remote MCP Tool Routers
                          </h2>
                        </div>
                        <ProtocolMcpIcon size={20} className="shrink-0 text-[var(--k-accent)]" />
                      </div>

                      {mcpRouters.length === 0 ? (
                        <p className="mb-0 text-[13px] text-[var(--k-text-muted)]">
                          No remote OAuth 2.1 MCP routers configured for this organization.
                        </p>
                      ) : (
                        mcpRouters.map((router) => (
                          <div
                            key={router.id}
                            className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 p-3.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[13.5px] font-semibold text-[var(--k-text)]">
                                {router.name}
                              </span>
                              <Badge
                                tone={
                                  router.status === "active"
                                    ? "success"
                                    : router.status === "drift_blocked"
                                      ? "danger"
                                      : "warning"
                                }
                              >
                                <span translate="no" className="notranslate">
                                  {router.status}
                                </span>
                              </Badge>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-[var(--k-text-muted)]">
                              <code translate="no" className="notranslate break-all">
                                {router.endpoint_url}
                              </code>
                            </div>
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              <Badge tone="accent">
                                <span translate="no" className="notranslate">
                                  {router.oauth_flow}
                                </span>
                              </Badge>
                              <Badge tone="neutral">{router.tool_count} tools</Badge>
                              <code
                                translate="no"
                                className="notranslate rounded border border-[var(--k-border)] bg-[var(--k-surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--k-text-secondary)]"
                              >
                                {router.pinned_schema_sha256}
                              </code>
                            </div>
                          </div>
                        ))
                      )}
                    </div>

                    {/* 2-Way Figma Spatial Pin Canvas Preview */}
                    <div className="space-y-3 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                            2-Way Design Sync · Linear &amp; Figma
                          </div>
                          <h2 className="mt-0.5 text-[16.5px] font-bold text-[var(--k-text)]">
                            Figma Spatial Pin Canvas
                          </h2>
                        </div>
                        <span className="shrink-0 whitespace-nowrap">
                          <Badge tone="violet">{figmaPins.length} pins</Badge>
                        </span>
                      </div>

                      {/* Interactive Tokenized Coordinate Canvas */}
                      <div
                        data-testid="figma-pin-canvas"
                        className="k-grid-bg relative h-52 w-full overflow-hidden rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)]"
                      >
                        <div className="pointer-events-none absolute inset-3 rounded-xl border border-dashed border-[var(--k-border-strong)]/60 bg-[var(--k-surface)]/75 p-2.5">
                          <div className="flex items-center justify-between">
                            <span className="font-mono text-[10px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                              Frame: Room Studio v9
                            </span>
                            <Layers className="h-3.5 w-3.5 text-[var(--k-text-muted)]" />
                          </div>
                          <div className="mt-3 grid grid-cols-3 gap-2 opacity-65">
                            <div className="h-28 rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-rail)]" />
                            <div className="col-span-2 h-28 rounded-lg border border-[var(--k-border)] bg-[var(--k-bg)]" />
                          </div>
                        </div>

                        {figmaPins.map((pin, idx) => {
                          const active = selectedPin?.id === pin.id;
                          const safeTop = Math.max(36, Math.min(82, pin.y_pct));
                          return (
                            <button
                              key={pin.id}
                              type="button"
                              aria-label={`Select Figma pin ${idx + 1}: ${pin.frame_name}`}
                              aria-pressed={active}
                              onClick={() => setSelectedPinId(pin.id)}
                              style={{ left: `${pin.x_pct}%`, top: `${safeTop}%` }}
                              className={`absolute inline-flex h-8 w-8 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border font-mono text-[11px] font-bold shadow-[var(--k-shadow)] transition-transform ${
                                active
                                  ? "scale-110 border-[var(--k-accent)] bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                                  : "border-[var(--k-accent-border)] bg-[var(--k-surface)] text-[var(--k-accent)] hover:scale-105"
                              }`}
                            >
                              {idx + 1}
                            </button>
                          );
                        })}
                      </div>

                      {figmaPins.length === 0 ? (
                        <p className="mb-0 text-[13px] text-[var(--k-text-muted)]">
                          No Figma spatial pins synced for this room yet.
                        </p>
                      ) : (
                        selectedPin && (
                          <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <MapPin className="h-3.5 w-3.5 text-[var(--k-accent)]" />
                                <span className="text-[13px] font-semibold text-[var(--k-text)]">
                                  {selectedPin.frame_name}
                                </span>
                                <code
                                  translate="no"
                                  className="notranslate font-mono text-[10.5px] text-[var(--k-text-muted)]"
                                >
                                  node {selectedPin.figma_node_id}
                                </code>
                              </div>
                              <Badge
                                tone={
                                  selectedPin.status === "resolved"
                                    ? "success"
                                    : selectedPin.status === "in_progress"
                                      ? "warning"
                                      : "accent"
                                }
                              >
                                <span translate="no" className="notranslate">
                                  {selectedPin.status}
                                </span>
                              </Badge>
                            </div>
                            <p className="mt-1.5 mb-2 text-[12.5px] text-[var(--k-text-secondary)]">
                              {selectedPin.comment}
                            </p>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <AgentBadgeAvatar
                                  brandId={resolveAgentBrandId(selectedPin.assignee_agent)}
                                  size={22}
                                />
                                <span className="text-[12px] font-medium text-[var(--k-text)]">
                                  {selectedPin.assignee_agent}
                                </span>
                              </div>
                              {selectedPin.linear_issue_key && (
                                <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-[var(--k-accent)]">
                                  <ExternalLink className="h-3 w-3" />
                                  <span translate="no" className="notranslate">
                                    {selectedPin.linear_issue_key}
                                  </span>
                                </span>
                              )}
                            </div>
                          </div>
                        )
                      )}
                    </div>
                  </div>
                </>
              )}
            </>
          )}
        </section>
      )}

      {/* Tab 5: Compliance, SIEM & Watchdog (V10) */}
      {activeTab === "compliance" && (
        <section
          id="v9-panel-compliance"
          role="tabpanel"
          aria-labelledby="v9-tab-compliance"
          className="space-y-5"
        >
          <Suspense fallback={<SkeletonRows rows={6} />}>
            <V10ComplianceWatchdogTab
              key={complianceRefreshKey}
              orgId={orgId}
              rooms={rooms}
              selectedRoomId={selectedRoomId}
              onSelectRoomId={setSelectedRoomId}
            />
          </Suspense>
        </section>
      )}

      {/* Subtle Policy Governance Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/70 px-4 py-2.5 text-[11.5px] text-[var(--k-text-muted)]">
        <span className="inline-flex items-center gap-1.5">
          <ShieldAlert className="h-3.5 w-3.5 text-[var(--k-accent)]" />
          All policy mutations, passkey enrollments, and KMS rotations write immutable SHA-256 audit
          receipts.
        </span>
        <Link
          to={`${CONSOLE_URL}/audit`}
          className="font-mono font-semibold text-[var(--k-accent)] hover:underline"
        >
          Inspect Audit Ledger →
        </Link>
      </div>
    </div>
  );
}

export default V9ControlCenterPage;
