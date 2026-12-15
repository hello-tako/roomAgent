import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  FileJson,
  FolderKanban,
  Layers,
  Lock,
  MessageSquare,
  PackageCheck,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Upload,
  Users,
  Video,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { errorText } from "../api/kumiro";
import {
  approveCommerceProduct,
  approvePackStep,
  approveSupportTicketReply,
  createAgencyClient,
  createCommerceProduct,
  createCreatorStoryboard,
  createEducationRubric,
  createEducationSubmission,
  createResearchReport,
  createResearchSource,
  createSupportTicket,
  draftSupportTicketReply,
  exportCommerceProductsCsv,
  exportCreatorStoryboardSrt,
  getPack,
  importCommerceProductsCsv,
  importCustomPack,
  installPackIntoRoom,
  isW4FeatureDisabledError,
  listAgencyClients,
  listCommerceProducts,
  listCreatorStoryboards,
  listEducationRubrics,
  listEducationSubmissions,
  listPacks,
  listResearchReports,
  listResearchSources,
  listRoomPacks,
  listSupportTickets,
  publishCommerceProduct,
  requestCommerceApproval,
  reviewEducationSubmission,
  runPackStep,
  verifyResearchSource,
  type AgencyClientRecord,
  type CommerceProductRecord,
  type CreatorStoryboardRecord,
  type EducationRubricRecord,
  type EducationSubmissionRecord,
  type IndustryPackDetail,
  type IndustryPackManifest,
  type IndustryPackSummary,
  type PackApprovalGate,
  type PackCategory,
  type PackInstallationRecord,
  type PackRoleSpec,
  type PackStepRunRecord,
  type PackWorkflowStep,
  type ResearchReportRecord,
  type ResearchSourceRecord,
  type SupportTicketRecord,
} from "../api/w4";
import { useI18n } from "../shared/i18n";
import { Badge, EmptyState, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

type W4ViewTab = "gallery" | "workspace";
type CategoryFilter = "all" | PackCategory;
type DomainOpsTab = "creator" | "commerce" | "research" | "support" | "agency" | "education";

const CATEGORY_FILTERS: readonly CategoryFilter[] = [
  "all",
  "dev",
  "creator",
  "commerce",
  "research",
  "support",
  "agency",
  "education",
  "localization",
];

const DOMAIN_OPS_TABS: ReadonlyArray<{ id: DomainOpsTab; label: string }> = [
  { id: "creator", label: "Creator Storyboard" },
  { id: "commerce", label: "Commerce Catalog" },
  { id: "research", label: "Research & Citations" },
  { id: "support", label: "Support SLA Inbox" },
  { id: "agency", label: "Agency Clients" },
  { id: "education", label: "Education Rubric" },
];

function isDomainOpsTab(value: string | undefined): value is DomainOpsTab {
  return (
    value === "creator" ||
    value === "commerce" ||
    value === "research" ||
    value === "support" ||
    value === "agency" ||
    value === "education"
  );
}

function packDisplayTitle(pack: Pick<IndustryPackSummary, "id" | "name" | "title">): string {
  return pack.title?.trim() || pack.name?.trim() || pack.id;
}

function packSummaryText(pack: Pick<IndustryPackSummary, "description" | "summary">): string {
  return pack.summary?.trim() || pack.description?.trim() || "";
}

function packCategory(pack: Pick<IndustryPackSummary, "id" | "category">): string {
  return pack.category?.trim() || pack.id;
}

function roleDisplay(role: string | PackRoleSpec): string {
  if (typeof role === "string") return role;
  return role.label ?? role.title ?? role.name ?? role.role ?? role.role_id ?? role.id ?? "role";
}

function gateDisplay(gate: string | PackApprovalGate): string {
  if (typeof gate === "string") return gate;
  return (
    gate.action_kind ??
    gate.step_id ??
    gate.title ??
    gate.label ??
    gate.action ??
    gate.id ??
    "approval"
  );
}

function stepRoleLabel(step: PackWorkflowStep): string | null {
  return step.owner_role ?? step.role ?? null;
}

function stepRequiresApproval(
  step: PackWorkflowStep,
  manifest: Pick<IndustryPackManifest, "approval_gates"> | null | undefined,
): boolean {
  if (step.requires_approval || step.approval_gate) return true;
  if (!manifest?.approval_gates) return false;
  return manifest.approval_gates.some(
    (g) => typeof g !== "string" && g.step_id === step.id && g.requires_human_approval === true,
  );
}

function safeExternalHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.href;
  } catch {
    return null;
  }
  return null;
}

function parseJsonSafe<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function getInstallationManifest(
  inst: PackInstallationRecord,
  catalog: IndustryPackSummary[],
): IndustryPackManifest | null {
  if (inst.manifest) return inst.manifest;
  if (inst.manifest_json) {
    const parsed = parseJsonSafe<IndustryPackManifest | null>(inst.manifest_json, null);
    if (parsed) return parsed;
  }
  const fromCatalog = catalog.find((p) => p.id === inst.pack_id);
  if (!fromCatalog) return null;
  return {
    id: fromCatalog.id,
    version: fromCatalog.version,
    name: fromCatalog.name,
    title: fromCatalog.title,
    category: fromCatalog.category,
    description: fromCatalog.description,
    summary: fromCatalog.summary,
    suggested_roles: fromCatalog.suggested_roles,
    tools: fromCatalog.tools,
    approval_gates: fromCatalog.approval_gates,
    workflow_steps: fromCatalog.workflow_steps ?? [],
  };
}

function stepStatusTone(
  status: PackStepRunRecord["status"],
): "neutral" | "accent" | "warning" | "success" | "danger" {
  switch (status) {
    case "completed":
      return "success";
    case "pending_approval":
      return "warning";
    case "blocked":
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

function commerceStatusTone(
  status: CommerceProductRecord["publish_status"],
): "neutral" | "accent" | "warning" | "success" | "danger" {
  switch (status) {
    case "published":
      return "success";
    case "approved":
      return "accent";
    case "pending_approval":
      return "warning";
    case "rejected":
      return "danger";
    default:
      return "neutral";
  }
}

const SAMPLE_CUSTOM_PACK_JSON = JSON.stringify(
  {
    id: "custom-ops",
    version: "1.0.0",
    name: "Custom Ops Pack",
    category: "custom",
    summary: "Custom declarative workflow imported cleanly from open pack JSON format.",
    room_template: {
      slug: "custom-ops-room",
      default_name: "Custom Ops Room",
      brief: "Coordinate multi-agent execution with explicit human release approval gates.",
      default_view: "custom",
    },
    suggested_roles: [
      {
        role_id: "planner",
        label: "Execution Planner",
        instructions: "Break objectives into clear workflow steps and handoffs.",
        recommended_clients: ["claude-code", "gemini-cli"],
      },
      {
        role_id: "reviewer",
        label: "Human Approver",
        instructions: "Verify step artifacts before release sign-off.",
        recommended_clients: ["human-console"],
      },
    ],
    tools: ["room_post", "task_create"],
    approval_gates: [
      {
        step_id: "release-signoff",
        action_kind: "publish_external",
        requires_human_approval: true,
      },
    ],
    workflow_steps: [
      {
        id: "draft-plan",
        title: "Draft execution plan",
        owner_role: "planner",
        output_kind: "plan",
        sample_output: "Phased execution plan with risk checks.",
      },
      {
        id: "release-signoff",
        title: "Approve release bundle",
        owner_role: "reviewer",
        output_kind: "approval",
        sample_output: "Human approval signed before release.",
      },
    ],
    docs_md: "# Custom Ops Pack\nRun declarative multi-step agent rooms with explicit gates.",
    starter_prompts: ["Outline step deliverables and request human release approval."],
  },
  null,
  2,
);

export function W4PacksPage() {
  const { orgId, rooms, refreshRooms } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();

  const [activeTab, setActiveTab] = useState<W4ViewTab>("gallery");
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [packs, setPacks] = useState<IndustryPackSummary[]>([]);
  const [loadingPacks, setLoadingPacks] = useState(true);
  const [featureDisabled, setFeatureDisabled] = useState(false);

  const [selectedRoomId, setSelectedRoomId] = useState("");
  const [extraRooms, setExtraRooms] = useState<Array<{ id: string; name: string }>>([]);
  const [installingPackId, setInstallingPackId] = useState<string | null>(null);

  const [detailPack, setDetailPack] = useState<IndustryPackDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const [customDrawerOpen, setCustomDrawerOpen] = useState(false);
  const [customJson, setCustomJson] = useState(SAMPLE_CUSTOM_PACK_JSON);
  const [customError, setCustomError] = useState<string | null>(null);
  const [importingCustom, setImportingCustom] = useState(false);

  const [installations, setInstallations] = useState<PackInstallationRecord[]>([]);
  const [stepRuns, setStepRuns] = useState<PackStepRunRecord[]>([]);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [runningStepKey, setRunningStepKey] = useState<string | null>(null);
  const [approvingRunId, setApprovingRunId] = useState<string | null>(null);

  // Domain Pack Ops state
  const [domainTab, setDomainTab] = useState<DomainOpsTab>("creator");
  const [storyboards, setStoryboards] = useState<CreatorStoryboardRecord[]>([]);
  const [srtPreview, setSrtPreview] = useState<string | null>(null);
  const [sceneTitle, setSceneTitle] = useState("");
  const [sceneSpeaker, setSceneSpeaker] = useState("Narrator");
  const [sceneDialogue, setSceneDialogue] = useState("");

  const [products, setProducts] = useState<CommerceProductRecord[]>([]);
  const [prodSku, setProdSku] = useState("");
  const [prodTitle, setProdTitle] = useState("");
  const [prodPriceCents, setProdPriceCents] = useState("2900");
  const [csvImportText, setCsvImportText] = useState(
    "sku,title,locale,price_cents,currency,publish_channel\nSKU-100,Starter Kit,en,2900,USD,shopify",
  );
  const [csvExportPreview, setCsvExportPreview] = useState<string | null>(null);

  const [sources, setSources] = useState<ResearchSourceRecord[]>([]);
  const [reports, setReports] = useState<ResearchReportRecord[]>([]);
  const [sourceClaimId, setSourceClaimId] = useState("claim-1");
  const [sourceTitle, setSourceTitle] = useState("");
  const [sourceUrl, setSourceUrl] = useState("https://example.org/spec");
  const [reportTitle, setReportTitle] = useState("");
  const [reportBodyMd, setReportBodyMd] = useState("## Executive Summary\n\nVerified findings.");

  const [tickets, setTickets] = useState<SupportTicketRecord[]>([]);
  const [ticketChannel, setTicketChannel] = useState<SupportTicketRecord["channel"]>("slack");
  const [ticketRequester, setTicketRequester] = useState("customer-01");
  const [ticketSubject, setTicketSubject] = useState("");
  const [draftReplies, setDraftReplies] = useState<Record<string, string>>({});

  const [clients, setClients] = useState<AgencyClientRecord[]>([]);
  const [clientName, setClientName] = useState("");
  const [clientSlug, setClientSlug] = useState("");

  const [rubrics, setRubrics] = useState<EducationRubricRecord[]>([]);
  const [submissions, setSubmissions] = useState<EducationSubmissionRecord[]>([]);
  const [rubricTitle, setRubricTitle] = useState("");
  const [submissionLearner, setSubmissionLearner] = useState("learner-01");
  const [submissionText, setSubmissionText] = useState("");

  useEffect(() => {
    document.title = `${t.w4.title} · Kumiro Console`;
  }, [t.w4.title]);

  const availableRooms = useMemo(() => {
    const map = new Map<string, { id: string; name: string }>();
    for (const r of rooms) map.set(r.id, { id: r.id, name: r.name });
    for (const r of extraRooms) {
      if (!map.has(r.id)) map.set(r.id, r);
    }
    return Array.from(map.values());
  }, [extraRooms, rooms]);

  useEffect(() => {
    if (availableRooms.length === 0) return;
    if (!selectedRoomId || !availableRooms.some((r) => r.id === selectedRoomId)) {
      setSelectedRoomId(availableRooms[0]?.id ?? "");
    }
  }, [availableRooms, selectedRoomId]);

  const loadCatalog = useCallback(async () => {
    if (!orgId) return;
    setLoadingPacks(true);
    setFeatureDisabled(false);
    try {
      const res = await listPacks(orgId);
      setPacks(res.packs ?? []);
    } catch (err) {
      if (isW4FeatureDisabledError(err)) {
        setFeatureDisabled(true);
        setPacks([]);
      } else {
        pushToast({ tone: "error", title: errorText(err, "Failed to load packs") });
      }
    } finally {
      setLoadingPacks(false);
    }
  }, [orgId, pushToast]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const loadDomainOps = useCallback(
    async (roomId: string, domain: DomainOpsTab) => {
      if (!orgId || !roomId) return;
      try {
        if (domain === "creator") {
          const res = await listCreatorStoryboards(orgId, roomId);
          setStoryboards(res.storyboards);
        } else if (domain === "commerce") {
          const res = await listCommerceProducts(orgId, roomId);
          setProducts(res.products);
        } else if (domain === "research") {
          const [srcRes, rptRes] = await Promise.all([
            listResearchSources(orgId, roomId),
            listResearchReports(orgId, roomId),
          ]);
          setSources(srcRes.sources);
          setReports(rptRes.reports);
        } else if (domain === "support") {
          const res = await listSupportTickets(orgId, roomId);
          setTickets(res.tickets);
        } else if (domain === "agency") {
          const res = await listAgencyClients(orgId, roomId);
          setClients(res.clients);
        } else if (domain === "education") {
          const [rubRes, subRes] = await Promise.all([
            listEducationRubrics(orgId, roomId),
            listEducationSubmissions(orgId, roomId),
          ]);
          setRubrics(rubRes.rubrics);
          setSubmissions(subRes.submissions);
        }
      } catch (err) {
        if (!isW4FeatureDisabledError(err)) {
          pushToast({ tone: "error", title: errorText(err, "Failed to load pack operations") });
        }
      }
    },
    [orgId, pushToast],
  );

  const loadRoomWorkspace = useCallback(
    async (roomId: string) => {
      if (!orgId || !roomId) {
        setInstallations([]);
        setStepRuns([]);
        return;
      }
      setLoadingWorkspace(true);
      try {
        const res = await listRoomPacks(orgId, roomId);
        setInstallations(res.installations ?? []);
        setStepRuns(res.step_runs ?? []);
      } catch (err) {
        if (!isW4FeatureDisabledError(err)) {
          pushToast({ tone: "error", title: errorText(err, "Failed to load room packs") });
        }
      } finally {
        setLoadingWorkspace(false);
      }
    },
    [orgId, pushToast],
  );

  useEffect(() => {
    if (!selectedRoomId || activeTab !== "workspace") return;
    void loadRoomWorkspace(selectedRoomId);
    void loadDomainOps(selectedRoomId, domainTab);
  }, [activeTab, domainTab, loadDomainOps, loadRoomWorkspace, selectedRoomId]);

  const filteredPacks = useMemo(() => {
    if (categoryFilter === "all") return packs;
    return packs.filter((p) => packCategory(p) === categoryFilter);
  }, [categoryFilter, packs]);

  const handleInstallPack = async (pack: IndustryPackSummary) => {
    if (!orgId) return;
    setInstallingPackId(pack.id);
    try {
      const res = await installPackIntoRoom(orgId, pack.id, {
        ...(selectedRoomId ? { room_id: selectedRoomId } : { room_name: `${pack.id}-room` }),
      });
      if (res.room?.id) {
        setExtraRooms((prev) =>
          prev.some((r) => r.id === res.room.id)
            ? prev
            : [...prev, { id: res.room.id, name: res.room.name }],
        );
        setSelectedRoomId(res.room.id);
      }
      await refreshRooms();
      const cat = packCategory(pack);
      if (isDomainOpsTab(cat)) {
        setDomainTab(cat);
      }
      setActiveTab("workspace");
      if (res.room?.id) {
        await loadRoomWorkspace(res.room.id);
      }
      pushToast({
        tone: "success",
        title: `${packDisplayTitle(pack)} · ${t.w4.installedBadge}`,
        description: res.room?.name ? `#${res.room.name}` : undefined,
      });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Pack installation failed") });
    } finally {
      setInstallingPackId(null);
    }
  };

  const handleInspectPack = async (packId: string) => {
    if (!orgId) return;
    setLoadingDetail(true);
    try {
      const res = await getPack(orgId, packId);
      setDetailPack(res.pack);
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Could not load pack manifest") });
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleImportCustomPack = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId) return;
    setCustomError(null);
    let parsed: Record<string, unknown>;
    try {
      const val = JSON.parse(customJson) as unknown;
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        setCustomError("Manifest must be a JSON object.");
        return;
      }
      parsed = val as Record<string, unknown>;
    } catch (err) {
      setCustomError(err instanceof Error ? err.message : "Invalid JSON syntax");
      return;
    }

    setImportingCustom(true);
    try {
      const res = await importCustomPack(orgId, parsed);
      setPacks((prev) => {
        const filtered = prev.filter((p) => p.id !== res.pack.id);
        return [res.pack, ...filtered];
      });
      setCustomDrawerOpen(false);
      pushToast({
        tone: "success",
        title: `${packDisplayTitle(res.pack)} imported`,
      });
    } catch (err) {
      setCustomError(errorText(err, "Custom pack import failed"));
    } finally {
      setImportingCustom(false);
    }
  };

  const handleRunStep = async (installationId: string, step: PackWorkflowStep) => {
    if (!orgId || !selectedRoomId) return;
    const key = `${installationId}:${step.id}`;
    setRunningStepKey(key);
    try {
      const res = await runPackStep(orgId, selectedRoomId, installationId, step.id, {
        sample: true,
        step_title: step.title,
      });
      setStepRuns((prev) => [res.step_run, ...prev]);
      pushToast({
        tone: res.step_run.status === "pending_approval" ? "warning" : "success",
        title: `${step.title}: ${res.step_run.status}`,
      });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Step execution failed") });
    } finally {
      setRunningStepKey(null);
    }
  };

  const handleApproveRun = async (runId: string) => {
    if (!orgId || !selectedRoomId) return;
    setApprovingRunId(runId);
    try {
      const res = await approvePackStep(orgId, selectedRoomId, runId, "Approved in W4 console");
      setStepRuns((prev) => prev.map((r) => (r.id === runId ? res.step_run : r)));
      pushToast({ tone: "success", title: "Step approved" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Approval failed") });
    } finally {
      setApprovingRunId(null);
    }
  };

  // Domain action handlers
  const handleCreateStoryboard = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !sceneTitle.trim()) return;
    try {
      const res = await createCreatorStoryboard(orgId, selectedRoomId, {
        title: sceneTitle.trim(),
        scene_no: storyboards.length + 1,
        speaker: sceneSpeaker.trim() || "Narrator",
        dialogue: sceneDialogue.trim() || "Opening scene narration.",
        duration_sec: 8,
      });
      setStoryboards((prev) => [...prev, res.storyboard]);
      setSceneTitle("");
      setSceneDialogue("");
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Could not add storyboard scene") });
    }
  };

  const handleExportSrt = async () => {
    if (!orgId || !selectedRoomId) return;
    try {
      const srt = await exportCreatorStoryboardSrt(orgId, selectedRoomId);
      setSrtPreview(srt);
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "SRT export failed") });
    }
  };

  const handleCreateProduct = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !prodSku.trim() || !prodTitle.trim()) return;
    try {
      const res = await createCommerceProduct(orgId, selectedRoomId, {
        sku: prodSku.trim(),
        title: prodTitle.trim(),
        locale: "en",
        price_cents: Math.max(0, Number.parseInt(prodPriceCents, 10) || 0),
        currency: "USD",
        publish_channel: "shopify",
      });
      setProducts((prev) => [res.product, ...prev]);
      setProdSku("");
      setProdTitle("");
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Product creation failed") });
    }
  };

  const handleImportCsv = async () => {
    if (!orgId || !selectedRoomId || !csvImportText.trim()) return;
    try {
      const res = await importCommerceProductsCsv(orgId, selectedRoomId, csvImportText);
      const list = await listCommerceProducts(orgId, selectedRoomId);
      setProducts(list.products);
      pushToast({ tone: "success", title: `Imported ${res.imported} catalog row(s)` });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "CSV import failed") });
    }
  };

  const handleExportCsv = async () => {
    if (!orgId || !selectedRoomId) return;
    try {
      const csv = await exportCommerceProductsCsv(orgId, selectedRoomId);
      setCsvExportPreview(csv);
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "CSV export failed") });
    }
  };

  const handleProductTransition = async (
    productId: string,
    action: "request" | "approve" | "publish",
  ) => {
    if (!orgId || !selectedRoomId) return;
    try {
      const res =
        action === "request"
          ? await requestCommerceApproval(orgId, selectedRoomId, productId)
          : action === "approve"
            ? await approveCommerceProduct(orgId, selectedRoomId, productId)
            : await publishCommerceProduct(orgId, selectedRoomId, productId);
      setProducts((prev) => prev.map((p) => (p.id === productId ? res.product : p)));
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Commerce transition failed") });
    }
  };

  const handleAddSource = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !sourceTitle.trim() || !sourceUrl.trim()) return;
    try {
      const res = await createResearchSource(orgId, selectedRoomId, {
        claim_id: sourceClaimId.trim() || "claim-1",
        title: sourceTitle.trim(),
        source_url: sourceUrl.trim(),
      });
      setSources((prev) => [res.source, ...prev]);
      setSourceTitle("");
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Source creation failed") });
    }
  };

  const handleVerifySource = async (sourceId: string, status: "verified" | "disputed") => {
    if (!orgId || !selectedRoomId) return;
    try {
      const res = await verifyResearchSource(orgId, selectedRoomId, sourceId, status);
      setSources((prev) => prev.map((s) => (s.id === sourceId ? res.source : s)));
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Verification update failed") });
    }
  };

  const handleCreateReport = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !reportTitle.trim()) return;
    const verifiedIds = sources
      .filter((s) => s.verification_status === "verified")
      .map((s) => s.id);
    if (verifiedIds.length === 0) {
      pushToast({
        tone: "warning",
        title: "Verify at least one citation URL before generating a research report.",
      });
      return;
    }
    try {
      const res = await createResearchReport(orgId, selectedRoomId, {
        title: reportTitle.trim(),
        body_md: reportBodyMd,
        source_ids: verifiedIds,
      });
      setReports((prev) => [res.report, ...prev]);
      setReportTitle("");
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Report generation failed") });
    }
  };

  const handleCreateTicket = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !ticketSubject.trim()) return;
    try {
      const res = await createSupportTicket(orgId, selectedRoomId, {
        channel: ticketChannel,
        requester_ref: ticketRequester.trim() || "customer-01",
        subject: ticketSubject.trim(),
      });
      setTickets((prev) => [res.ticket, ...prev]);
      setTicketSubject("");
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Ticket creation failed") });
    }
  };

  const handleDraftTicket = async (ticketId: string) => {
    if (!orgId || !selectedRoomId) return;
    const text = draftReplies[ticketId]?.trim() || "We are investigating and will update shortly.";
    try {
      const res = await draftSupportTicketReply(orgId, selectedRoomId, ticketId, text);
      setTickets((prev) => prev.map((tk) => (tk.id === ticketId ? res.ticket : tk)));
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Draft reply failed") });
    }
  };

  const handleApproveTicket = async (ticketId: string) => {
    if (!orgId || !selectedRoomId) return;
    try {
      const res = await approveSupportTicketReply(orgId, selectedRoomId, ticketId);
      setTickets((prev) => prev.map((tk) => (tk.id === ticketId ? res.ticket : tk)));
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Ticket approval failed") });
    }
  };

  const handleCreateClient = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !clientName.trim()) return;
    const slug =
      clientSlug.trim() ||
      clientName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    try {
      const res = await createAgencyClient(orgId, selectedRoomId, {
        client_name: clientName.trim(),
        client_slug: slug || "client-room",
      });
      setClients((prev) => [res.client, ...prev]);
      setClientName("");
      setClientSlug("");
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Client room creation failed") });
    }
  };

  const handleCreateRubric = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !rubricTitle.trim()) return;
    try {
      const res = await createEducationRubric(orgId, selectedRoomId, {
        title: rubricTitle.trim(),
        max_score: 100,
        criteria: [
          { name: "Clarity & Structure", points: 50 },
          { name: "Evidence & Accuracy", points: 50 },
        ],
      });
      setRubrics((prev) => [res.rubric, ...prev]);
      setRubricTitle("");
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Rubric creation failed") });
    }
  };

  const handleCreateSubmission = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || rubrics.length === 0 || !submissionText.trim()) return;
    try {
      const res = await createEducationSubmission(orgId, selectedRoomId, {
        rubric_id: rubrics[0]!.id,
        learner_ref: submissionLearner.trim() || "learner-01",
        submission_text: submissionText.trim(),
        draft_score: 88,
        draft_feedback: "Well-structured argument; awaiting instructor review.",
      });
      setSubmissions((prev) => [res.submission, ...prev]);
      setSubmissionText("");
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Submission failed") });
    }
  };

  const handleReviewSubmission = async (
    submissionId: string,
    decision: "approved" | "returned",
  ) => {
    if (!orgId || !selectedRoomId) return;
    try {
      const res = await reviewEducationSubmission(orgId, selectedRoomId, submissionId, {
        decision,
      });
      setSubmissions((prev) => prev.map((s) => (s.id === submissionId ? res.submission : s)));
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Review failed") });
    }
  };

  return (
    <div
      translate="no"
      className="notranslate min-w-0 max-w-full space-y-5 overflow-x-hidden p-4 sm:p-6"
    >
      {/* Header */}
      <header className="flex min-w-0 flex-col justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:flex-row sm:items-center sm:p-6">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--k-accent)]">
            <Layers className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="truncate font-mono uppercase tracking-wider">Wave W4 Packs</span>
          </div>
          <h1 className="mt-1 text-[22px] font-semibold tracking-[-0.02em] text-[var(--k-text)] break-words">
            {t.w4.title}
          </h1>
          <p className="mt-1 text-[13.5px] text-[var(--k-text-muted)] break-words">
            {t.w4.subtitle}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setCustomError(null);
              setCustomDrawerOpen(true);
            }}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[13px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent-border)]"
          >
            <Upload className="h-4 w-4 text-[var(--k-accent)]" aria-hidden="true" />
            <span>{t.w4.customPackTitle}</span>
          </button>
          <button
            type="button"
            onClick={() => void loadCatalog()}
            aria-label="Refresh packs"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Primary View Switcher */}
      <div
        role="tablist"
        aria-label="W4 Packs sections"
        className="flex flex-wrap items-center gap-2 border-b border-[var(--k-border)] pb-3"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "gallery"}
          onClick={() => setActiveTab("gallery")}
          className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl px-4 py-2 text-[13.5px] font-medium transition-colors ${
            activeTab === "gallery"
              ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
              : "text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
          }`}
        >
          <Sparkles className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t.w4.galleryTab}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "workspace"}
          onClick={() => setActiveTab("workspace")}
          className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl px-4 py-2 text-[13.5px] font-medium transition-colors ${
            activeTab === "workspace"
              ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
              : "text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
          }`}
        >
          <PackageCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{t.w4.workspaceTab}</span>
        </button>

        <div className="ml-auto flex min-w-0 items-center gap-2">
          <label
            htmlFor="w4-room-select"
            className="text-[12px] font-medium text-[var(--k-text-muted)]"
          >
            {t.w4.selectRoom}
          </label>
          <select
            id="w4-room-select"
            aria-label={t.w4.selectRoom}
            value={selectedRoomId}
            onChange={(e) => setSelectedRoomId(e.target.value)}
            className="min-h-[44px] max-w-[190px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
          >
            <option value="">New room on install</option>
            {availableRooms.map((r) => (
              <option key={r.id} value={r.id}>
                #{r.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {featureDisabled && (
        <div
          role="status"
          className="flex items-start gap-3 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-3.5 text-[13.5px] text-[var(--k-text-secondary)]"
        >
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-warning)]"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <div className="font-medium text-[var(--k-text)]">W4 Packs Engine Disabled</div>
            <p className="mt-0.5 mb-0 text-[13px] text-[var(--k-text-muted)]">
              Enable W4_PACKS_ENGINE_ENABLED and W4_GALLERY_ENABLED to activate pack installations.
            </p>
          </div>
        </div>
      )}

      {/* TAB 1: TEMPLATE GALLERY */}
      {activeTab === "gallery" && (
        <section className="min-w-0 space-y-4">
          {/* Category Filter Bar */}
          <div
            role="group"
            aria-label="Filter packs by category"
            className="flex flex-wrap items-center gap-2"
          >
            {CATEGORY_FILTERS.map((cat) => {
              const selected = categoryFilter === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setCategoryFilter(cat)}
                  className={`min-h-[44px] rounded-full border px-3.5 py-1.5 text-[12.5px] font-medium transition-colors sm:min-h-[36px] ${
                    selected
                      ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                      : "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
                  }`}
                >
                  {t.w4.categories[cat]}
                </button>
              );
            })}
          </div>

          {loadingPacks ? (
            <SkeletonRows rows={4} />
          ) : filteredPacks.length === 0 ? (
            <EmptyState
              title="No industry packs match this filter"
              description="Try another category filter or import a custom pack JSON manifest."
            />
          ) : (
            <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {filteredPacks.map((pack) => {
                const title = packDisplayTitle(pack);
                const summary = packSummaryText(pack);
                const cat = packCategory(pack);
                const isInstalling = installingPackId === pack.id;
                return (
                  <article
                    key={pack.id}
                    data-testid={`pack-card-${pack.id}`}
                    className="flex min-w-0 flex-col justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5"
                  >
                    <div className="min-w-0 space-y-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h2 className="m-0 text-[16px] font-semibold text-[var(--k-text)] break-words">
                            {title}
                          </h2>
                          <div className="mt-0.5 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                            {pack.id} · v{pack.version} · {cat}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={pack.enabled ? "success" : "neutral"}>
                            {pack.enabled ? t.w4.enabledBadge : t.w4.disabledBadge}
                          </Badge>
                          {pack.source === "custom_file" && <Badge tone="violet">custom</Badge>}
                        </div>
                      </div>

                      {summary && (
                        <p className="m-0 text-[13px] leading-relaxed text-[var(--k-text-secondary)] break-words">
                          {summary}
                        </p>
                      )}

                      <div className="space-y-2 text-[12px]">
                        <div>
                          <span className="font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                            {t.w4.rolesLabel}:
                          </span>
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            {(pack.suggested_roles ?? []).map((r, idx) => (
                              <Badge key={`${pack.id}-role-${idx}`} tone="violet">
                                {roleDisplay(r)}
                              </Badge>
                            ))}
                          </div>
                        </div>

                        <div>
                          <span className="font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                            {t.w4.toolsLabel}:
                          </span>
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            {(pack.tools ?? []).map((tool) => (
                              <Badge key={`${pack.id}-tool-${tool}`} tone="neutral">
                                {tool}
                              </Badge>
                            ))}
                          </div>
                        </div>

                        <div>
                          <span className="font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                            {t.w4.approvalGatesLabel}:
                          </span>
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            {(pack.approval_gates ?? []).length === 0 ? (
                              <span className="text-[var(--k-text-muted)]">None</span>
                            ) : (
                              (pack.approval_gates ?? []).map((g, idx) => (
                                <Badge key={`${pack.id}-gate-${idx}`} tone="warning">
                                  <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                                  {gateDisplay(g)}
                                </Badge>
                              ))
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 border-t border-[var(--k-border)] pt-3">
                      <button
                        type="button"
                        data-testid={`install-pack-${pack.id}`}
                        disabled={!pack.enabled || isInstalling}
                        onClick={() => void handleInstallPack(pack)}
                        className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
                      >
                        <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>{isInstalling ? t.w4.installingPack : t.w4.installPack}</span>
                      </button>

                      <button
                        type="button"
                        data-testid={`inspect-pack-${pack.id}`}
                        onClick={() => void handleInspectPack(pack.id)}
                        className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent-border)]"
                      >
                        <FileJson className="h-4 w-4" aria-hidden="true" />
                        <span>Manifest</span>
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {/* Pack Manifest Detail Panel */}
          {(loadingDetail || detailPack) && (
            <div className="rounded-[18px] border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-4 sm:p-5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="m-0 text-[15px] font-semibold text-[var(--k-text)]">
                    {detailPack
                      ? `${packDisplayTitle(detailPack)} · v${detailPack.version}`
                      : "Loading..."}
                  </h3>
                  {detailPack?.docs_md && (
                    <p className="mt-1 mb-0 text-[13px] whitespace-pre-wrap text-[var(--k-text-secondary)]">
                      {detailPack.docs_md}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  aria-label="Close manifest detail"
                  onClick={() => setDetailPack(null)}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-[var(--k-border)] text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
              {detailPack && (detailPack.workflow_steps ?? []).length > 0 && (
                <div className="mt-3 space-y-2">
                  <div className="font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                    {t.w4.workflowStepsLabel}
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {detailPack.workflow_steps.map((step, i) => {
                      const roleText = stepRoleLabel(step);
                      const gated = stepRequiresApproval(step, detailPack);
                      return (
                        <div
                          key={step.id}
                          className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 text-[12.5px]"
                        >
                          <div className="font-medium text-[var(--k-text)]">
                            {i + 1}. {step.title}
                          </div>
                          <div className="mt-1 flex flex-wrap gap-1.5">
                            {roleText && <Badge tone="violet">{roleText}</Badge>}
                            {gated && <Badge tone="warning">{t.w4.mandatoryGateBadge}</Badge>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* TAB 2: ACTIVE ROOM PACK WORKSPACE */}
      {activeTab === "workspace" && (
        <section className="min-w-0 space-y-6">
          {!selectedRoomId ? (
            <EmptyState
              title={t.w4.noRoomSelected}
              description="Install any pack from the Template Gallery to spin up a configured room."
              action={
                <button
                  type="button"
                  onClick={() => setActiveTab("gallery")}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)]"
                >
                  {t.w4.galleryTab}
                </button>
              }
            />
          ) : (
            <>
              {/* Installed Packs & Workflow Steps */}
              <div className="space-y-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="m-0 text-[16px] font-semibold text-[var(--k-text)]">
                    {t.w4.workflowStepsLabel}
                  </h2>
                  <button
                    type="button"
                    onClick={() => void loadRoomWorkspace(selectedRoomId)}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12.5px] text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Refresh</span>
                  </button>
                </div>

                {loadingWorkspace ? (
                  <SkeletonRows rows={3} />
                ) : installations.length === 0 ? (
                  <EmptyState
                    title="No packs installed in this room"
                    description="Choose a pack from the Template Gallery to install workflow steps and approval gates."
                    action={
                      <button
                        type="button"
                        onClick={() => setActiveTab("gallery")}
                        className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)]"
                      >
                        {t.w4.galleryTab}
                      </button>
                    }
                  />
                ) : (
                  <div className="space-y-4">
                    {installations.map((inst) => {
                      const manifest = getInstallationManifest(inst, packs);
                      const steps = manifest?.workflow_steps ?? [];
                      return (
                        <div
                          key={inst.id}
                          data-testid={`installation-${inst.pack_id}`}
                          className="space-y-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="text-[15px] font-semibold text-[var(--k-text)]">
                                {manifest ? packDisplayTitle(manifest) : inst.pack_id}
                              </div>
                              <div className="font-mono text-[11.5px] text-[var(--k-text-muted)]">
                                {inst.pack_id} · v{inst.pack_version} · {inst.pack_source}
                              </div>
                            </div>
                            <Badge tone="success">{inst.status}</Badge>
                          </div>

                          <div className="space-y-2">
                            {steps.map((step, idx) => {
                              const run = stepRuns.find(
                                (r) => r.installation_id === inst.id && r.step_id === step.id,
                              );
                              const runKey = `${inst.id}:${step.id}`;
                              const isRunning = runningStepKey === runKey;
                              const isApproving = run ? approvingRunId === run.id : false;
                              return (
                                <div
                                  key={step.id}
                                  className="flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 sm:flex-row sm:items-center"
                                >
                                  <div className="min-w-0 space-y-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="text-[13.5px] font-medium text-[var(--k-text)]">
                                        {idx + 1}. {step.title}
                                      </span>
                                      {stepRoleLabel(step) && (
                                        <Badge tone="violet">{stepRoleLabel(step)}</Badge>
                                      )}
                                      {stepRequiresApproval(step, manifest) && (
                                        <Badge tone="warning">
                                          <Lock className="h-3 w-3" aria-hidden="true" />
                                          {t.w4.mandatoryGateBadge}
                                        </Badge>
                                      )}
                                      {run && (
                                        <Badge tone={stepStatusTone(run.status)}>
                                          {run.status}
                                        </Badge>
                                      )}
                                    </div>
                                    {(step.description || step.sample_output) && (
                                      <p className="m-0 text-[12px] text-[var(--k-text-muted)]">
                                        {step.description || step.sample_output}
                                      </p>
                                    )}
                                  </div>

                                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                                    <button
                                      type="button"
                                      data-testid={`run-step-${inst.pack_id}-${step.id}`}
                                      disabled={isRunning}
                                      onClick={() => void handleRunStep(inst.id, step)}
                                      className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent-border)] disabled:opacity-50"
                                    >
                                      <Play
                                        className="h-3.5 w-3.5 text-[var(--k-accent)]"
                                        aria-hidden="true"
                                      />
                                      <span>{t.w4.runSampleStep}</span>
                                    </button>

                                    {run && run.status === "pending_approval" && (
                                      <button
                                        type="button"
                                        data-testid={`approve-run-${run.id}`}
                                        disabled={isApproving}
                                        onClick={() => void handleApproveRun(run.id)}
                                        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
                                      >
                                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                        <span>{t.w4.approveStep}</span>
                                      </button>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Domain Pack Operations Switcher */}
              <div className="space-y-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="m-0 text-[16px] font-semibold text-[var(--k-text)]">
                    {t.w4.packOpsTitle}
                  </h2>
                </div>

                <div
                  role="tablist"
                  aria-label="Specialized pack tools"
                  className="flex flex-wrap items-center gap-2"
                >
                  {DOMAIN_OPS_TABS.map((tab) => {
                    const selected = domainTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        onClick={() => setDomainTab(tab.id)}
                        className={`min-h-[44px] rounded-xl border px-3 py-1.5 text-[12.5px] font-medium transition-colors sm:min-h-[38px] ${
                          selected
                            ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                            : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
                        }`}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>

                {/* 1. Creator Storyboard & SRT */}
                {domainTab === "creator" && (
                  <div className="space-y-4">
                    <form
                      onSubmit={(e) => void handleCreateStoryboard(e)}
                      className="grid grid-cols-1 gap-2 sm:grid-cols-4"
                    >
                      <input
                        type="text"
                        aria-label="Scene title"
                        placeholder="Scene title"
                        value={sceneTitle}
                        onChange={(e) => setSceneTitle(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <input
                        type="text"
                        aria-label="Speaker"
                        placeholder="Speaker"
                        value={sceneSpeaker}
                        onChange={(e) => setSceneSpeaker(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <input
                        type="text"
                        aria-label="Dialogue"
                        placeholder="Dialogue line"
                        value={sceneDialogue}
                        onChange={(e) => setSceneDialogue(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="submit"
                          className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)]"
                        >
                          <Video className="h-4 w-4" aria-hidden="true" />
                          <span>Add Scene</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleExportSrt()}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px] font-medium text-[var(--k-text)]"
                        >
                          <Download className="h-4 w-4" aria-hidden="true" />
                          <span>Export SRT</span>
                        </button>
                      </div>
                    </form>

                    {storyboards.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[var(--k-border)] p-4 text-[13px] text-[var(--k-text-muted)]">
                        No storyboard scenes yet. Add a scene and export timed SRT captions.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {storyboards.map((scene) => (
                          <div
                            key={scene.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 text-[13px]"
                          >
                            <div className="min-w-0">
                              <div className="font-medium text-[var(--k-text)]">
                                Scene {scene.scene_no}: {scene.title}
                              </div>
                              <div className="text-[12px] text-[var(--k-text-muted)]">
                                {scene.speaker}: {scene.dialogue} ({scene.duration_sec}s)
                              </div>
                            </div>
                            <Badge tone="accent">{scene.status}</Badge>
                          </div>
                        ))}
                      </div>
                    )}

                    {srtPreview !== null && (
                      <pre className="overflow-x-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 font-mono text-[12px] text-[var(--k-text-secondary)]">
                        {srtPreview}
                      </pre>
                    )}
                  </div>
                )}

                {/* 2. Commerce Catalog & Mandatory Approval Gate */}
                {domainTab === "commerce" && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[#fbbf2444] bg-[var(--k-warning-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-warning)]">
                      <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>
                        {t.w4.mandatoryGateBadge}: Catalog items cannot publish until
                        human-approved.
                      </span>
                    </div>

                    <form
                      onSubmit={(e) => void handleCreateProduct(e)}
                      className="grid grid-cols-1 gap-2 sm:grid-cols-4"
                    >
                      <input
                        type="text"
                        aria-label="Product SKU"
                        placeholder="SKU (e.g. SKU-101)"
                        value={prodSku}
                        onChange={(e) => setProdSku(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <input
                        type="text"
                        aria-label="Product title"
                        placeholder="Product title"
                        value={prodTitle}
                        onChange={(e) => setProdTitle(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <input
                        type="number"
                        min={0}
                        aria-label="Price in cents"
                        placeholder="Price cents"
                        value={prodPriceCents}
                        onChange={(e) => setProdPriceCents(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <button
                        type="submit"
                        className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)]"
                      >
                        <ShoppingBag className="h-4 w-4" aria-hidden="true" />
                        <span>Add Product</span>
                      </button>
                    </form>

                    <div className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3">
                      <label
                        htmlFor="w4-commerce-csv"
                        className="block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                      >
                        Catalog CSV Import / Export
                      </label>
                      <textarea
                        id="w4-commerce-csv"
                        aria-label="Catalog CSV payload"
                        rows={2}
                        value={csvImportText}
                        onChange={(e) => setCsvImportText(e.target.value)}
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-2.5 font-mono text-[12px] text-[var(--k-text)]"
                      />
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => void handleImportCsv()}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--k-text)]"
                        >
                          <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Import CSV</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleExportCsv()}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--k-text)]"
                        >
                          <Download className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Export CSV</span>
                        </button>
                      </div>
                      {csvExportPreview !== null && (
                        <pre className="overflow-x-auto rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] p-2.5 font-mono text-[11.5px] text-[var(--k-text-secondary)]">
                          {csvExportPreview}
                        </pre>
                      )}
                    </div>

                    {products.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[var(--k-border)] p-4 text-[13px] text-[var(--k-text-muted)]">
                        No catalog items yet. Add a product or import CSV to test the approval gate.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {products.map((prod) => (
                          <div
                            key={prod.id}
                            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 text-[13px]"
                          >
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-semibold text-[var(--k-text)]">
                                  {prod.title}
                                </span>
                                <span className="font-mono text-[11.5px] text-[var(--k-text-muted)]">
                                  {prod.sku} · {(prod.price_cents / 100).toFixed(2)} {prod.currency}
                                </span>
                                <Badge tone={commerceStatusTone(prod.publish_status)}>
                                  {prod.publish_status}
                                </Badge>
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              {prod.publish_status === "draft" && (
                                <button
                                  type="button"
                                  onClick={() => void handleProductTransition(prod.id, "request")}
                                  className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)]"
                                >
                                  Request Approval
                                </button>
                              )}
                              {prod.publish_status === "pending_approval" && (
                                <button
                                  type="button"
                                  onClick={() => void handleProductTransition(prod.id, "approve")}
                                  className="min-h-[44px] rounded-xl bg-[var(--k-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)]"
                                >
                                  Approve Catalog Item
                                </button>
                              )}
                              {prod.publish_status === "approved" && (
                                <button
                                  type="button"
                                  onClick={() => void handleProductTransition(prod.id, "publish")}
                                  className="min-h-[44px] rounded-xl bg-[var(--k-success)] px-3 py-1.5 text-[12px] font-semibold text-black"
                                >
                                  Publish
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* 3. Research Citations & TOC Reports */}
                {domainTab === "research" && (
                  <div className="space-y-4">
                    <form
                      onSubmit={(e) => void handleAddSource(e)}
                      className="grid grid-cols-1 gap-2 sm:grid-cols-4"
                    >
                      <input
                        type="text"
                        aria-label="Claim ID"
                        placeholder="Claim ID"
                        value={sourceClaimId}
                        onChange={(e) => setSourceClaimId(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <input
                        type="text"
                        aria-label="Source title"
                        placeholder="Source title"
                        value={sourceTitle}
                        onChange={(e) => setSourceTitle(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <input
                        type="url"
                        aria-label="Citation URL"
                        placeholder="https://..."
                        value={sourceUrl}
                        onChange={(e) => setSourceUrl(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <button
                        type="submit"
                        className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)]"
                      >
                        <BookOpen className="h-4 w-4" aria-hidden="true" />
                        <span>Add Citation</span>
                      </button>
                    </form>

                    {sources.length > 0 && (
                      <div className="space-y-2">
                        {sources.map((src) => {
                          const safeUrl = safeExternalHttpUrl(src.source_url);
                          return (
                            <div
                              key={src.id}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 text-[13px]"
                            >
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-medium text-[var(--k-text)]">
                                    [{src.claim_id}] {src.title}
                                  </span>
                                  <Badge
                                    tone={
                                      src.verification_status === "verified"
                                        ? "success"
                                        : src.verification_status === "disputed"
                                          ? "danger"
                                          : "warning"
                                    }
                                  >
                                    {src.verification_status}
                                  </Badge>
                                </div>
                                {safeUrl && (
                                  <a
                                    href={safeUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="mt-1 inline-flex items-center gap-1 font-mono text-[11.5px] text-[var(--k-accent)] hover:underline break-all"
                                  >
                                    <span>{safeUrl}</span>
                                    <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                                  </a>
                                )}
                              </div>
                              <div className="flex flex-wrap gap-2">
                                <button
                                  type="button"
                                  onClick={() => void handleVerifySource(src.id, "verified")}
                                  className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)]"
                                >
                                  Verify
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleVerifySource(src.id, "disputed")}
                                  className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-danger)]"
                                >
                                  Dispute
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <form
                      onSubmit={(e) => void handleCreateReport(e)}
                      className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
                    >
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                        <input
                          type="text"
                          aria-label="Report title"
                          placeholder="TOC Report title"
                          value={reportTitle}
                          onChange={(e) => setReportTitle(e.target.value)}
                          className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 text-[13px] text-[var(--k-text)] sm:col-span-2"
                        />
                        <button
                          type="submit"
                          className="min-h-[44px] rounded-xl bg-[var(--k-accent)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)]"
                        >
                          Generate TOC Report
                        </button>
                      </div>
                      <textarea
                        aria-label="Report markdown"
                        rows={2}
                        value={reportBodyMd}
                        onChange={(e) => setReportBodyMd(e.target.value)}
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-2.5 font-mono text-[12px] text-[var(--k-text)]"
                      />
                    </form>

                    {reports.map((rpt) => {
                      const toc =
                        rpt.toc ??
                        parseJsonSafe<Array<{ level?: number; text?: string; title?: string }>>(
                          rpt.toc_json,
                          [],
                        );
                      return (
                        <div
                          key={rpt.id}
                          className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 text-[13px]"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-[var(--k-text)]">{rpt.title}</span>
                            <Badge tone="accent">{rpt.citation_count} citations</Badge>
                          </div>
                          {toc.length > 0 && (
                            <ul className="mt-2 mb-0 list-disc pl-5 text-[12px] text-[var(--k-text-secondary)]">
                              {toc.map((item, idx) => (
                                <li key={`${rpt.id}-toc-${idx}`}>
                                  {item.text ?? item.title ?? "Section"}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* 4. Support Omnichannel SLA Inbox */}
                {domainTab === "support" && (
                  <div className="space-y-4">
                    <form
                      onSubmit={(e) => void handleCreateTicket(e)}
                      className="grid grid-cols-1 gap-2 sm:grid-cols-4"
                    >
                      <select
                        aria-label="Support channel"
                        value={ticketChannel}
                        onChange={(e) =>
                          setTicketChannel(e.target.value as SupportTicketRecord["channel"])
                        }
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      >
                        <option value="slack">Slack</option>
                        <option value="discord">Discord</option>
                        <option value="telegram">Telegram</option>
                        <option value="line">LINE</option>
                        <option value="email">Email</option>
                        <option value="web">Web</option>
                      </select>
                      <input
                        type="text"
                        aria-label="Requester handle"
                        placeholder="Requester ref"
                        value={ticketRequester}
                        onChange={(e) => setTicketRequester(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <input
                        type="text"
                        aria-label="Ticket subject"
                        placeholder="Ticket subject"
                        value={ticketSubject}
                        onChange={(e) => setTicketSubject(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <button
                        type="submit"
                        className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)]"
                      >
                        <MessageSquare className="h-4 w-4" aria-hidden="true" />
                        <span>Create Ticket</span>
                      </button>
                    </form>

                    {tickets.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[var(--k-border)] p-4 text-[13px] text-[var(--k-text-muted)]">
                        No support tickets in this room inbox.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {tickets.map((tk) => (
                          <div
                            key={tk.id}
                            className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 text-[13px]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge tone="violet">{tk.channel}</Badge>
                                <span className="font-semibold text-[var(--k-text)]">
                                  {tk.subject}
                                </span>
                                <Badge
                                  tone={
                                    tk.approval_status === "approved" ||
                                    tk.approval_status === "sent"
                                      ? "success"
                                      : "warning"
                                  }
                                >
                                  {tk.approval_status}
                                </Badge>
                              </div>
                              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--k-text-muted)]">
                                <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                                SLA: {tk.sla_due_at}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <input
                                type="text"
                                aria-label={`Draft reply for ${tk.subject}`}
                                placeholder="Agent draft reply..."
                                value={draftReplies[tk.id] ?? tk.draft_reply}
                                onChange={(e) =>
                                  setDraftReplies((prev) => ({ ...prev, [tk.id]: e.target.value }))
                                }
                                className="min-h-[44px] min-w-[200px] flex-1 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12.5px] text-[var(--k-text)]"
                              />
                              <button
                                type="button"
                                onClick={() => void handleDraftTicket(tk.id)}
                                className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)]"
                              >
                                Save Draft
                              </button>
                              {(tk.approval_status === "pending" ||
                                tk.approval_status === "rejected") && (
                                <button
                                  type="button"
                                  onClick={() => void handleApproveTicket(tk.id)}
                                  className="min-h-[44px] rounded-xl bg-[var(--k-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)]"
                                >
                                  Approve Reply
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* 5. Agency Multi-Client Rooms */}
                {domainTab === "agency" && (
                  <div className="space-y-4">
                    <form
                      onSubmit={(e) => void handleCreateClient(e)}
                      className="grid grid-cols-1 gap-2 sm:grid-cols-3"
                    >
                      <input
                        type="text"
                        aria-label="Client name"
                        placeholder="Client name"
                        value={clientName}
                        onChange={(e) => setClientName(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <input
                        type="text"
                        aria-label="Client slug"
                        placeholder="client-slug"
                        value={clientSlug}
                        onChange={(e) => setClientSlug(e.target.value)}
                        className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <button
                        type="submit"
                        className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)]"
                      >
                        <Users className="h-4 w-4" aria-hidden="true" />
                        <span>Create Client Room</span>
                      </button>
                    </form>

                    {clients.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[var(--k-border)] p-4 text-[13px] text-[var(--k-text-muted)]">
                        No isolated client rooms configured yet.
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {clients.map((cl) => (
                          <div
                            key={cl.id}
                            className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 text-[13px]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-[var(--k-text)]">
                                {cl.client_name}
                              </span>
                              <Badge tone="success">{cl.status}</Badge>
                            </div>
                            <div className="mt-1 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                              slug: {cl.client_slug} · room: {cl.workspace_room_id}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* 6. Education Rubrics & Submissions */}
                {domainTab === "education" && (
                  <div className="space-y-4">
                    <form
                      onSubmit={(e) => void handleCreateRubric(e)}
                      className="flex flex-wrap gap-2"
                    >
                      <input
                        type="text"
                        aria-label="Rubric title"
                        placeholder="Rubric title (e.g. Week 4 Essay)"
                        value={rubricTitle}
                        onChange={(e) => setRubricTitle(e.target.value)}
                        className="min-h-[44px] min-w-[200px] flex-1 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                      />
                      <button
                        type="submit"
                        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)]"
                      >
                        <FolderKanban className="h-4 w-4" aria-hidden="true" />
                        <span>Create Rubric</span>
                      </button>
                    </form>

                    {rubrics.length > 0 && (
                      <form
                        onSubmit={(e) => void handleCreateSubmission(e)}
                        className="grid grid-cols-1 gap-2 sm:grid-cols-3"
                      >
                        <input
                          type="text"
                          aria-label="Learner ID"
                          placeholder="Learner ref"
                          value={submissionLearner}
                          onChange={(e) => setSubmissionLearner(e.target.value)}
                          className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                        />
                        <input
                          type="text"
                          aria-label="Submission excerpt"
                          placeholder="Submission text..."
                          value={submissionText}
                          onChange={(e) => setSubmissionText(e.target.value)}
                          className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
                        />
                        <button
                          type="submit"
                          className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px] font-medium text-[var(--k-text)]"
                        >
                          Submit for Draft Grade
                        </button>
                      </form>
                    )}

                    {submissions.length > 0 && (
                      <div className="space-y-2">
                        {submissions.map((sub) => (
                          <div
                            key={sub.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 text-[13px]"
                          >
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-semibold text-[var(--k-text)]">
                                  {sub.learner_ref}
                                </span>
                                <Badge
                                  tone={sub.review_status === "approved" ? "success" : "warning"}
                                >
                                  {sub.review_status}
                                </Badge>
                                {sub.draft_score !== null && (
                                  <span className="font-mono text-[11.5px] text-[var(--k-text-muted)]">
                                    score: {sub.draft_score}
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 text-[12px] text-[var(--k-text-secondary)]">
                                {sub.draft_feedback || sub.submission_text}
                              </div>
                            </div>
                            {(sub.review_status === "draft_graded" ||
                              sub.review_status === "pending_review") && (
                              <div className="flex flex-wrap gap-2">
                                <button
                                  type="button"
                                  onClick={() => void handleReviewSubmission(sub.id, "approved")}
                                  className="min-h-[44px] rounded-xl bg-[var(--k-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)]"
                                >
                                  Approve Grade
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleReviewSubmission(sub.id, "returned")}
                                  className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)]"
                                >
                                  Return
                                </button>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      )}

      {/* Custom Pack JSON Import Drawer */}
      {customDrawerOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t.w4.customPackTitle}
          className="fixed inset-0 z-[80] flex justify-end"
        >
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-xs"
            onClick={() => setCustomDrawerOpen(false)}
            aria-hidden="true"
          />
          <div className="relative z-10 flex h-full w-full max-w-md flex-col border-l border-[var(--k-border-strong)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-modal)]">
            <div className="flex items-start justify-between gap-3 border-b border-[var(--k-border)] pb-3">
              <div>
                <h2 className="m-0 text-[17px] font-semibold text-[var(--k-text)]">
                  {t.w4.customPackTitle}
                </h2>
                <p className="mt-1 mb-0 text-[12.5px] text-[var(--k-text-muted)]">
                  Register an organization-scoped declarative pack manifest without core code edits.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close custom pack drawer"
                onClick={() => setCustomDrawerOpen(false)}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleImportCustomPack(e)}
              className="mt-4 flex flex-1 flex-col gap-3"
            >
              <label
                htmlFor="w4-custom-pack-json"
                className="text-[12.5px] font-medium text-[var(--k-text-secondary)]"
              >
                Manifest JSON
              </label>
              <textarea
                id="w4-custom-pack-json"
                aria-label={t.w4.customPackPlaceholder}
                value={customJson}
                onChange={(e) => setCustomJson(e.target.value)}
                rows={14}
                className="w-full flex-1 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3 font-mono text-[12px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
              />
              {customError && (
                <div
                  role="alert"
                  className="rounded-xl border border-[#f8717144] bg-[var(--k-danger-soft)] px-3 py-2 text-[12.5px] text-[var(--k-danger)]"
                >
                  {customError}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCustomDrawerOpen(false)}
                  className="min-h-[44px] rounded-xl px-4 py-2 text-[13px] text-[var(--k-text-secondary)]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={importingCustom}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
                >
                  <Upload className="h-4 w-4" aria-hidden="true" />
                  <span>{t.w4.customPackImport}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default W4PacksPage;
