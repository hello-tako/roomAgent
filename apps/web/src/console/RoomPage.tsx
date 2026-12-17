import {
  Brain,
  Check,
  Code2,
  Copy,
  Eye,
  ExternalLink,
  GitBranch,
  History,
  KeyRound,
  Layers,
  Network,
  PanelRightClose,
  PanelRightOpen,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  UserPlus,
  Wifi,
  WifiOff,
  Workflow,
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
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  ApiError,
  applyRoomControl,
  createTask,
  getGraph,
  getRoom,
  issueAgentBotPat,
  issueAgentJoinCode,
  listBotTemplates,
  listEmployees,
  listLeases,
  listPlaybooks,
  listRoomEvents,
  listRoomMemoryEntries,
  listTasks,
  postRoomMessage,
  quickConnectBot,
  requestJson,
  runRoomPlaybook,
  type BotTemplateItem,
  type EmployeeSummary,
  type GatewayProtocol,
  type LeaseItem,
  type QuickConnectBotResponse,
  type RoomDetailResponse,
  type RoomEvent,
  type RoomMemoryEntry,
  type RoomPlaybookItem,
  type TaskListItem,
} from "../api/kumiro";
import { CONSOLE_API_URL } from "../api/origin";
import {
  AGENT_BRAND_LIST,
  AGENT_BRANDS,
  AgentBadgeAvatar,
  AgentLogo,
  formatMcpJoinInstruction,
  resolveAgentBrandId,
  type AgentBrandId,
} from "../shared/agent-logos";
import { CONSOLE_URL } from "../shared/constants";
import {
  ConvergenceRoomIcon,
  DeterministicLeaseIcon,
  GlassBoxThoughtIcon,
  OrchestratorNodeIcon,
} from "../shared/kumiro-icons";
import { AgentState } from "../shared/motion/AgentState";
import { ConfirmDialog } from "../../../../packages/ui/src/ConfirmDialog";
import { Badge, EmptyState, Modal, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";
import {
  AgentMentionPopover,
  SlashCommandPopover,
  deriveAgentRoleLabel,
  filterStructuredSlashCommands,
  type RoomMentionCandidate,
  type StructuredSlashCommand,
} from "./RoomComposerMenus";
import { RoomEventCard, type ElicitationAnswerState } from "./RoomEventCard";
import { useRoomMode } from "./room-mode";
import { useRoomSocket, type RoomSocketStatus } from "./useRoomSocket";

const RoomHyperionStage = lazy(() =>
  import("./RoomHyperionStage").then((m) => ({ default: m.RoomHyperionStage })),
);

function isFeatureDisabled(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.code === "FEATURE_DISABLED";
}

export function escapeTomlString(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
}

function buildPatSnippet(brandId: AgentBrandId, apiUrl: string, token: string): string {
  const apiBase = apiUrl.replace(/\/+$/, "");
  const mcpUrl = `${apiBase}/mcp`;
  const authHeader = `Bearer ${token}`;
  if (brandId === "codex") {
    return `[mcp_servers.kumiro]\nurl = "${escapeTomlString(mcpUrl)}"\nhttp_headers = { Authorization = "${escapeTomlString(authHeader)}" }`;
  }
  if (brandId === "copilot") {
    return JSON.stringify(
      {
        servers: {
          kumiro: {
            type: "http",
            url: mcpUrl,
            headers: {
              Authorization: authHeader,
            },
          },
        },
      },
      null,
      2,
    );
  }
  if (brandId === "windsurf") {
    return JSON.stringify(
      {
        mcpServers: {
          kumiro: {
            serverUrl: mcpUrl,
            headers: {
              Authorization: authHeader,
            },
          },
        },
      },
      null,
      2,
    );
  }
  const standardMcp = {
    mcpServers: {
      kumiro: {
        url: mcpUrl,
        headers: {
          Authorization: authHeader,
        },
      },
    },
  };
  if (brandId === "mcp") {
    const roomsUrl = `${apiBase}/v1/rooms`;
    return JSON.stringify(
      {
        authorization: authHeader,
        mcp: standardMcp,
        rest_v1: {
          list_rooms_url: roomsUrl,
          example_curl: `curl -H "Authorization: ${authHeader}" "${roomsUrl}"`,
        },
      },
      null,
      2,
    );
  }
  return JSON.stringify(standardMcp, null, 2);
}

const TEMPLATES_DISABLED_MESSAGE =
  "V7 Gateway is currently disabled on this workspace. Use the Join Code tab to connect an MCP agent right now.";

function formatTtl(expiresAt: string, nowMs: number): { label: string; urgent: boolean } {
  const sec = Math.max(0, Math.floor((Date.parse(expiresAt) - nowMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return {
    label: `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`,
    urgent: sec > 0 && sec < 180,
  };
}

function socketBadgeMeta(status: RoomSocketStatus): {
  label: string;
  tone: "success" | "warning" | "neutral" | "accent";
} {
  if (status === "live") return { label: "LIVE WS", tone: "success" };
  if (status === "reconnecting") return { label: "RECONNECTING", tone: "warning" };
  if (status === "fallback") return { label: "FALLBACK POLL", tone: "neutral" };
  return { label: "CONNECTING", tone: "accent" };
}

type InspectorTab =
  "tasks" | "swarm" | "timetravel" | "kg" | "live" | "leases" | "memory" | "agents";
type TimelineFilter = "all" | "messages" | "tasks" | "leases";

const STAGE_MIN_WIDTH = 340;
const STAGE_HARD_MAX_WIDTH = 760;
const STAGE_DEFAULT_WIDTH = 440;
const STAGE_WIDTH_STORAGE_KEY = "kumiro:room-stage-width";

function computeStageMaxWidth(): number {
  if (typeof window === "undefined" || !window.innerWidth) return STAGE_HARD_MAX_WIDTH;
  return Math.max(
    STAGE_MIN_WIDTH,
    Math.min(STAGE_HARD_MAX_WIDTH, Math.floor(window.innerWidth * 0.52)),
  );
}

function readPersistedStageWidth(): number {
  try {
    const raw =
      typeof window !== "undefined" ? window.localStorage?.getItem(STAGE_WIDTH_STORAGE_KEY) : null;
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
    if (Number.isFinite(parsed)) {
      return Math.max(STAGE_MIN_WIDTH, Math.min(computeStageMaxWidth(), parsed));
    }
  } catch {
    // ignore storage errors
  }
  return STAGE_DEFAULT_WIDTH;
}

function normalizeStageParam(raw: string | null): InspectorTab | null {
  if (!raw) return null;
  if (raw === "dag" || raw === "swarm") return "swarm";
  if (
    raw === "tasks" ||
    raw === "timetravel" ||
    raw === "kg" ||
    raw === "live" ||
    raw === "leases" ||
    raw === "memory" ||
    raw === "agents"
  ) {
    return raw;
  }
  return null;
}

const STRUCTURED_ROOM_COMMANDS = new Set([
  "/assign",
  "/handoff",
  "/plan",
  "/doc",
  "/remember",
  "/budget",
  "/worktree",
]);

export function RoomPage() {
  const { roomId: paramRoomId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const { orgId, rooms, openNewRoomModal } = useConsole();
  const { pushToast } = useToast();
  const navigate = useNavigate();

  const activeRoomId = paramRoomId ?? rooms[0]?.id ?? "";

  const [detail, setDetail] = useState<RoomDetailResponse | null>(null);
  const [events, setEvents] = useState<RoomEvent[]>([]);
  const [tasks, setTasks] = useState<TaskListItem[]>([]);
  const [leases, setLeases] = useState<LeaseItem[]>([]);
  const [memory, setMemory] = useState<RoomMemoryEntry[]>([]);
  const [orgEmployees, setOrgEmployees] = useState<EmployeeSummary[]>([]);
  const [graph, setGraph] = useState<{
    nodes: Array<{ id: string; key: string; title: string; state: string }>;
    edges: Array<{ from: string; to: string }>;
  }>({ nodes: [], edges: [] });

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [confirmEmergencyStop, setConfirmEmergencyStop] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [rightTab, setRightTab] = useState<InspectorTab>(
    () => normalizeStageParam(searchParams.get("stage")) ?? "tasks",
  );
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>("all");
  const { operatorMode, toggleRoomMode } = useRoomMode();
  const [manualComposerMenu, setManualComposerMenu] = useState<"slash" | "mention" | null>(null);
  const [dismissedMenuKey, setDismissedMenuKey] = useState<string | null>(null);
  const [menuActiveIndex, setMenuActiveIndex] = useState(0);
  const [stageOpen, setStageOpen] = useState(true);
  const [mobileStageOpen, setMobileStageOpen] = useState(false);
  const [stageWidth, setStageWidth] = useState<number>(() => readPersistedStageWidth());
  const [stageMaxWidth, setStageMaxWidth] = useState<number>(() => computeStageMaxWidth());
  const [isDesktopViewport, setIsDesktopViewport] = useState<boolean>(() =>
    typeof window === "undefined" || typeof window.innerWidth !== "number"
      ? true
      : window.innerWidth >= 1024,
  );
  const [sheetDragY, setSheetDragY] = useState(0);
  const sheetDragStartYRef = useRef<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Wave 5: Bot Templates + Playbooks state
  const [botTemplates, setBotTemplates] = useState<BotTemplateItem[]>([]);
  const [playbooks, setPlaybooks] = useState<RoomPlaybookItem[]>([]);
  const [templatesUnavailable, setTemplatesUnavailable] = useState(false);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [templatesAttempt, setTemplatesAttempt] = useState(0);
  const [playbooksUnavailable, setPlaybooksUnavailable] = useState(false);
  const [templatesLoaded, setTemplatesLoaded] = useState(false);
  const [runningPlaybookId, setRunningPlaybookId] = useState<string | null>(null);

  // Wave N2: Live Ephemeral Glass-Box Activity Stream + 1-Tap Elicitation Answers
  const [liveActivities, setLiveActivities] = useState<RoomEvent[]>([]);
  const [glassBoxExpanded, setGlassBoxExpanded] = useState(false);
  const [elicitationAnswers, setElicitationAnswers] = useState<
    Record<string, ElicitationAnswerState>
  >({});

  // Invite / Connect Agent Modal
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteAgent, setInviteAgent] = useState<AgentBrandId>("claude");
  const [inviteEmployeeId, setInviteEmployeeId] = useState<string>("");
  const [inviteAuthMode, setInviteAuthMode] = useState<"template" | "pat" | "joincode">("template");
  const [userPickedInviteTab, setUserPickedInviteTab] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>("muse");
  const [selectedProtocol, setSelectedProtocol] = useState<GatewayProtocol>("mcp");
  const [templateBotName, setTemplateBotName] = useState<string>("");
  const [quickConnectResult, setQuickConnectResult] = useState<QuickConnectBotResponse | null>(
    null,
  );
  const [issuedSecret, setIssuedSecret] = useState("");
  const [issuingSecret, setIssuingSecret] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);

  const timelineEndRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!paramRoomId && rooms[0]) {
      const qs = searchParams.toString();
      void navigate(`${CONSOLE_URL}/rooms/${rooms[0].id}${qs ? `?${qs}` : ""}`, { replace: true });
    }
  }, [navigate, paramRoomId, rooms, searchParams]);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  useEffect(() => {
    const requested = normalizeStageParam(searchParams.get("stage"));
    if (requested) {
      setRightTab(requested);
      setStageOpen(true);
      if (typeof window !== "undefined" && window.innerWidth < 1024) {
        setMobileStageOpen(true);
      }
    }
  }, [searchParams]);

  useEffect(() => {
    const onResize = () => {
      const nextMax = computeStageMaxWidth();
      setStageMaxWidth(nextMax);
      setStageWidth((w) => Math.max(STAGE_MIN_WIDTH, Math.min(nextMax, w)));
      if (typeof window.innerWidth === "number") {
        setIsDesktopViewport(window.innerWidth >= 1024);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const persistStageWidth = useCallback((width: number) => {
    try {
      window.localStorage?.setItem(STAGE_WIDTH_STORAGE_KEY, String(Math.round(width)));
    } catch {
      // ignore storage errors
    }
  }, []);

  const selectStageTab = useCallback(
    (next: InspectorTab) => {
      setRightTab(next);
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          updated.set("stage", next);
          return updated;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const startStageResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = stageWidth;
    let latestW = startW;

    const onMove = (moveEvent: PointerEvent) => {
      const delta = startX - moveEvent.clientX;
      const maxW = computeStageMaxWidth();
      latestW = Math.max(STAGE_MIN_WIDTH, Math.min(maxW, startW + delta));
      setStageWidth(latestW);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      persistStageWidth(latestW);
      dragCleanupRef.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    dragCleanupRef.current = onUp;
  };

  const handleDividerKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setStageWidth((w) => {
        const next = Math.min(computeStageMaxWidth(), w + 24);
        persistStageWidth(next);
        return next;
      });
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setStageWidth((w) => {
        const next = Math.max(STAGE_MIN_WIDTH, w - 24);
        persistStageWidth(next);
        return next;
      });
    }
  };

  const handleSheetPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    sheetDragStartYRef.current = e.clientY;
    setSheetDragY(0);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const handleSheetPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (sheetDragStartYRef.current === null) return;
    const delta = e.clientY - sheetDragStartYRef.current;
    setSheetDragY(delta > 0 ? Math.min(360, delta) : 0);
  };

  const handleSheetPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (sheetDragStartYRef.current === null) return;
    const delta = e.clientY - sheetDragStartYRef.current;
    sheetDragStartYRef.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    if (delta >= 72) {
      setSheetDragY(0);
      setMobileStageOpen(false);
    } else {
      setSheetDragY(0);
    }
  };

  const refreshSidePanels = useCallback(async () => {
    if (!orgId || !activeRoomId) return;
    try {
      const [roomRes, taskRes, leaseRes, memRes] = await Promise.all([
        getRoom(orgId, activeRoomId),
        listTasks(orgId, { roomId: activeRoomId }),
        listLeases(orgId, activeRoomId),
        listRoomMemoryEntries(orgId, activeRoomId),
      ]);
      setDetail(roomRes);
      setTasks(taskRes.items);
      setLeases(leaseRes.leases);
      setMemory(memRes);
      const root = taskRes.items[0];
      setGraph(
        root
          ? await getGraph(orgId, root.id).catch(() => ({ nodes: [], edges: [] }))
          : { nodes: [], edges: [] },
      );
    } catch {
      // Non-fatal side panel refresh error
    }
  }, [activeRoomId, orgId]);

  const loadRoom = useCallback(async () => {
    if (!orgId || !activeRoomId) return;
    setLoading(true);
    try {
      const [roomRes, evRes, taskRes, leaseRes, memRes, empRes, elicRes] = await Promise.all([
        getRoom(orgId, activeRoomId),
        listRoomEvents(orgId, activeRoomId, 0),
        listTasks(orgId, { roomId: activeRoomId }),
        listLeases(orgId, activeRoomId),
        listRoomMemoryEntries(orgId, activeRoomId),
        listEmployees(orgId).catch(() => ({ items: [] as EmployeeSummary[], next_cursor: null })),
        requestJson<{
          elicitations?: Array<{
            id: string;
            status: "pending" | "answered" | "cancelled" | "expired";
            selected_option_id: string | null;
            response_text: string | null;
            options?: Array<{ id: string; label: string }>;
          }>;
        }>(
          `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(activeRoomId)}/elicitations`,
        ).catch(() => ({ elicitations: [] })),
      ]);
      setDetail(roomRes);
      setEvents(evRes.events);
      setLiveActivities([]);
      setTasks(taskRes.items);
      setLeases(leaseRes.leases);
      setMemory(memRes);
      setOrgEmployees(empRes.items.filter((e) => e.status === "active"));
      const initialAnswers: Record<string, ElicitationAnswerState> = {};
      for (const item of elicRes.elicitations ?? []) {
        if (item.status === "answered") {
          const matchedOpt = (item.options ?? []).find((o) => o.id === item.selected_option_id);
          initialAnswers[item.id] = {
            status: "answered",
            selectedOptionId: item.selected_option_id,
            selectedOptionLabel: matchedOpt?.label ?? null,
            responseText: item.response_text,
          };
        } else if (item.status === "expired" || item.status === "cancelled") {
          initialAnswers[item.id] = { status: "expired" };
        }
      }
      setElicitationAnswers(initialAnswers);
      const root = taskRes.items[0];
      setGraph(
        root
          ? await getGraph(orgId, root.id).catch(() => ({ nodes: [], edges: [] }))
          : { nodes: [], edges: [] },
      );
      document.title = `#${roomRes.room.name} · Kumiro Console`;
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load this room.");
    } finally {
      setLoading(false);
    }
  }, [activeRoomId, orgId]);

  useEffect(() => {
    void loadRoom();
  }, [loadRoom]);

  useEffect(() => {
    let cancelled = false;
    let tplDisabled = false;
    let tplError: string | null = null;
    let pbDisabled = false;
    setTemplatesLoaded(false);
    setTemplatesError(null);
    void Promise.all([
      listBotTemplates().catch((err: unknown) => {
        if (isFeatureDisabled(err)) {
          tplDisabled = true;
        } else if (err instanceof ApiError) {
          tplError = err.message.trim() || `Request failed (HTTP ${err.status}).`;
        } else {
          tplError =
            err instanceof Error && err.message.trim().length > 0
              ? err.message
              : "Could not load bot templates.";
        }
        return { templates: [] as BotTemplateItem[] };
      }),
      listPlaybooks().catch((err: unknown) => {
        if (isFeatureDisabled(err)) {
          pbDisabled = true;
        }
        return { playbooks: [] as RoomPlaybookItem[] };
      }),
    ]).then(([tRes, pRes]) => {
      if (cancelled) return;
      setTemplatesUnavailable(tplDisabled);
      setTemplatesError(tplError);
      setPlaybooksUnavailable(pbDisabled);
      setBotTemplates(Array.isArray(tRes.templates) ? tRes.templates : []);
      setPlaybooks(Array.isArray(pRes.playbooks) ? pRes.playbooks : []);
      setTemplatesLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [templatesAttempt]);

  useEffect(() => {
    if (templatesUnavailable && !userPickedInviteTab && inviteAuthMode === "template") {
      setInviteAuthMode("joincode");
    }
  }, [inviteAuthMode, templatesUnavailable, userPickedInviteTab]);

  const lastSeq = useMemo(
    () => events.reduce((max, ev) => (ev.seq > max ? ev.seq : max), 0),
    [events],
  );

  const mergeIncomingEvents = useCallback((incoming: RoomEvent[]) => {
    const ephemeralActivities = incoming.filter(
      (ev) => ev.type === "agent.activity.thought" || ev.type === "agent.activity.tool_call",
    );
    if (ephemeralActivities.length > 0) {
      setLiveActivities((prev) => {
        const next = [...prev];
        for (const act of ephemeralActivities) {
          const actId =
            typeof act.payload?.activity_id === "string" && act.payload.activity_id.length > 0
              ? act.payload.activity_id
              : act.id;
          const dedupeKey = `${act.actor_id ?? ""}:${actId}`;
          const existingIdx = next.findIndex((item) => {
            const existingActId =
              typeof item.payload?.activity_id === "string" && item.payload.activity_id.length > 0
                ? item.payload.activity_id
                : item.id;
            return `${item.actor_id ?? ""}:${existingActId}` === dedupeKey;
          });
          if (existingIdx >= 0) {
            next[existingIdx] = act;
          } else {
            next.push(act);
          }
        }
        return next.slice(-12);
      });
    }

    const timeline = incoming.filter(
      (ev) =>
        ev.type !== "delivery.updated" &&
        ev.type !== "agent.activity.thought" &&
        ev.type !== "agent.activity.tool_call",
    );
    if (timeline.length === 0) return;
    setEvents((prev) => {
      const seen = new Set(prev.map((e) => e.id));
      const fresh = timeline.filter((e) => !seen.has(e.id));
      return fresh.length === 0 ? prev : [...prev, ...fresh].sort((a, b) => a.seq - b.seq);
    });
  }, []);

  const { status: wsStatus, reconnectNow } = useRoomSocket({
    orgId,
    roomId: activeRoomId,
    enabled: Boolean(orgId && activeRoomId && !loading),
    lastSeq,
    onEvents: mergeIncomingEvents,
    onStateChangeHint: () => {
      void refreshSidePanels();
    },
  });

  useEffect(() => {
    timelineEndRef.current?.scrollIntoView?.({ behavior: "smooth" });
  }, [events.length]);

  const inviteCandidates = useMemo(() => {
    const map = new Map<string, { id: string; name: string; inRoom: boolean }>();
    for (const m of detail?.members ?? []) {
      map.set(m.employee_id, { id: m.employee_id, name: m.display_name, inRoom: true });
    }
    for (const e of orgEmployees) {
      if (!map.has(e.id)) {
        map.set(e.id, { id: e.id, name: e.display_name, inRoom: false });
      }
    }
    return [...map.values()];
  }, [detail?.members, orgEmployees]);

  useEffect(() => {
    if (inviteOpen && !inviteEmployeeId && inviteCandidates.length > 0) {
      setInviteEmployeeId(inviteCandidates[0]!.id);
    }
  }, [inviteCandidates, inviteEmployeeId, inviteOpen]);

  const openInviteModal = (preferredEmployeeId?: string) => {
    setInviteOpen(true);
    setIssuedSecret("");
    setQuickConnectResult(null);
    setJoinError(null);
    setCopiedInvite(false);
    setUserPickedInviteTab(false);
    if (preferredEmployeeId) {
      setInviteAuthMode(templatesUnavailable ? "joincode" : "pat");
      setInviteEmployeeId(preferredEmployeeId);
    } else {
      setInviteAuthMode(templatesUnavailable ? "joincode" : "template");
      const chosen = inviteCandidates[0]?.id ?? "";
      setInviteEmployeeId(chosen);
    }
  };

  const activeTemplate = useMemo(
    () => botTemplates.find((t) => t.id === selectedTemplateId) ?? botTemplates[0] ?? null,
    [botTemplates, selectedTemplateId],
  );

  const handleQuickConnectTemplate = async () => {
    if (!orgId || !activeTemplate) return;
    setIssuingSecret(true);
    setJoinError(null);
    setQuickConnectResult(null);
    try {
      const res = await quickConnectBot(orgId, {
        template_id: activeTemplate.id,
        display_name: templateBotName.trim() || activeTemplate.name,
        room_id: activeRoomId || null,
        protocol: selectedProtocol,
        expires_in_days: 90,
      });
      setQuickConnectResult(res);
      setIssuedSecret(res.token);
      await refreshSidePanels();
      pushToast({
        tone: "success",
        title: `${res.employee.display_name} created — paste the config below to finish connecting`,
      });
    } catch (err) {
      if (isFeatureDisabled(err)) {
        setTemplatesUnavailable(true);
        setJoinError(TEMPLATES_DISABLED_MESSAGE);
      } else {
        setJoinError(err instanceof Error ? err.message : "Quick-connect failed.");
      }
    } finally {
      setIssuingSecret(false);
    }
  };

  const handleRunPlaybook = async (playbookId: string, context?: string) => {
    if (!orgId || !activeRoomId) return;
    setRunningPlaybookId(playbookId);
    try {
      const res = await runRoomPlaybook(orgId, activeRoomId, playbookId, context);
      await refreshSidePanels();
      pushToast({
        tone: "success",
        title: `Playbook "${res.playbook_name}" launched (${res.tasks.length} tasks)`,
      });
    } catch (err) {
      if (isFeatureDisabled(err)) {
        setPlaybooksUnavailable(true);
        pushToast({
          tone: "warning",
          title: "Playbooks require V7 Gateway to be enabled on this workspace.",
        });
      } else {
        pushToast({
          tone: "error",
          title: err instanceof Error ? err.message : "Failed to run playbook",
        });
      }
    } finally {
      setRunningPlaybookId(null);
    }
  };

  const handleIssueCredential = async () => {
    if (inviteAuthMode === "template") {
      await handleQuickConnectTemplate();
      return;
    }
    if (!orgId || !inviteEmployeeId) {
      setJoinError("Select a target AI employee first.");
      return;
    }
    setIssuingSecret(true);
    setJoinError(null);
    setIssuedSecret("");
    try {
      if (inviteAuthMode === "pat") {
        const res = await issueAgentBotPat(
          orgId,
          inviteEmployeeId,
          `${AGENT_BRANDS[inviteAgent].name} (${detail?.room.name ?? "Room"})`,
          90,
        );
        setIssuedSecret(res.token);
        pushToast({ tone: "success", title: "Scoped Bot PAT issued (90d)" });
      } else {
        const res = await issueAgentJoinCode(orgId, inviteEmployeeId);
        setIssuedSecret(res.code);
        pushToast({ tone: "success", title: "One-time join code issued (10m)" });
      }
    } catch (err) {
      if (inviteAuthMode === "pat" && isFeatureDisabled(err)) {
        setJoinError(
          "Bot PATs require V7 Gateway to be enabled on this workspace. Use Join Code instead.",
        );
      } else {
        setJoinError("Could not issue credentials. Verify your role permissions and try again.");
      }
    } finally {
      setIssuingSecret(false);
    }
  };

  const handleRoomControl = async (action: "pause" | "resume") => {
    if (!orgId || !activeRoomId || !detail || pauseBusy) return;
    if (action === "pause" && detail.room.status === "paused") return;
    if (action === "resume" && detail.room.status !== "paused") return;
    const isResuming = action === "resume";
    setPauseBusy(true);
    try {
      await applyRoomControl(orgId, activeRoomId, action);
      pushToast({
        tone: isResuming ? "success" : "warning",
        title: isResuming ? "Room resumed" : "Room paused (Emergency Stop)",
      });
      await refreshSidePanels();
    } catch (err) {
      pushToast({
        tone: "error",
        title: isResuming ? "Could not resume room" : "Could not pause room",
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setPauseBusy(false);
    }
  };

  const handleSend = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!orgId || !activeRoomId || !message.trim() || sending) return;
    const body = message.trim();
    setSending(true);
    setMessage("");
    try {
      if (body.startsWith("/task ")) {
        const title = body.slice(6).trim();
        if (title) {
          await createTask(orgId, {
            title,
            objective: title,
            roomId: activeRoomId,
            assigneeId: null,
          });
          await refreshSidePanels();
          pushToast({ tone: "success", title: "Task created from /task command" });
        }
      } else if (body.startsWith("/playbook ")) {
        const rest = body.slice(10).trim();
        const [pbId, ...ctxParts] = rest.split(/\s+/);
        if (pbId) {
          await handleRunPlaybook(pbId, ctxParts.join(" ").trim() || undefined);
        }
      } else if (body === "/pause" || body === "/resume") {
        await applyRoomControl(orgId, activeRoomId, body === "/pause" ? "pause" : "resume");
        await refreshSidePanels();
        pushToast({
          tone: body === "/pause" ? "warning" : "success",
          title: body === "/pause" ? "Room paused" : "Room resumed",
        });
      } else if (body === "/invite") {
        openInviteModal();
      } else {
        const posted = await postRoomMessage(orgId, activeRoomId, body);
        mergeIncomingEvents([posted.event]);
        const headCmd = body.split(/\s+/)[0]?.toLowerCase() ?? "";
        if (STRUCTURED_ROOM_COMMANDS.has(headCmd)) {
          pushToast({ tone: "success", title: `Dispatched ${headCmd} command` });
        }
      }
    } catch {
      setMessage(body);
      pushToast({ tone: "error", title: "Failed to send message" });
    } finally {
      setSending(false);
      composerRef.current?.focus?.();
    }
  };

  const presenceMap = useMemo(() => {
    const map = new Map<
      string,
      { state: string; deliveryMode?: string; activeWorkCount: number }
    >();
    for (const p of detail?.presence ?? []) {
      map.set(p.employee_id, {
        state: p.state,
        activeWorkCount: p.active_work_count ?? 0,
        ...(p.delivery_mode ? { deliveryMode: p.delivery_mode } : {}),
      });
    }
    return map;
  }, [detail?.presence]);

  const employeeRoleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const e of orgEmployees) {
      const role = (e as EmployeeSummary & { role?: string }).role;
      if (role) map.set(e.id, role);
    }
    return map;
  }, [orgEmployees]);

  const mentionRoster = useMemo<RoomMentionCandidate[]>(() => {
    const list = inviteCandidates.length > 0 ? inviteCandidates : [];
    return list.map((cand) => {
      const info = presenceMap.get(cand.id);
      const memberPresence = info?.state ?? "offline";
      const avatarStatus: "online" | "working" | "idle" | "tripped" =
        memberPresence === "overloaded"
          ? "tripped"
          : (info?.activeWorkCount ?? 0) > 0
            ? "working"
            : memberPresence === "online"
              ? "online"
              : "idle";
      return {
        id: cand.id,
        displayName: cand.name,
        role: deriveAgentRoleLabel(cand.name, employeeRoleMap.get(cand.id)),
        presence: memberPresence,
        avatarStatus,
        inRoom: cand.inRoom,
      };
    });
  }, [employeeRoleMap, inviteCandidates, presenceMap]);

  const autoSlashActive = message.startsWith("/") && !message.includes(" ");
  const mentionRegexMatch = /(?:^|\s)@([A-Za-z0-9._-]{0,24})$/.exec(message);
  const autoMentionActive = Boolean(mentionRegexMatch);

  const slashMenuOpen =
    manualComposerMenu === "slash" || (autoSlashActive && dismissedMenuKey !== `slash:${message}`);
  const mentionMenuOpen =
    !slashMenuOpen &&
    (manualComposerMenu === "mention" ||
      (autoMentionActive && dismissedMenuKey !== `mention:${message}`));

  const slashMatches = useMemo<StructuredSlashCommand[]>(() => {
    if (!slashMenuOpen) return [];
    const query = autoSlashActive ? (message.split(/\s/)[0] ?? "/") : "/";
    return filterStructuredSlashCommands(query);
  }, [autoSlashActive, message, slashMenuOpen]);

  const mentionMatches = useMemo<RoomMentionCandidate[]>(() => {
    if (!mentionMenuOpen) return [];
    const query = (mentionRegexMatch?.[1] ?? "").toLowerCase();
    return mentionRoster
      .filter(
        (m) =>
          !query ||
          m.displayName.toLowerCase().replace(/\s+/g, "-").includes(query) ||
          m.displayName.toLowerCase().includes(query) ||
          m.role.toLowerCase().includes(query),
      )
      .slice(0, 6);
  }, [mentionMenuOpen, mentionRegexMatch, mentionRoster]);

  const activeMenuKind: "slash" | "mention" | null =
    slashMatches.length > 0 ? "slash" : mentionMatches.length > 0 ? "mention" : null;
  const activeMenuCount =
    activeMenuKind === "slash"
      ? slashMatches.length
      : activeMenuKind === "mention"
        ? mentionMatches.length
        : 0;
  const boundedMenuIndex = activeMenuCount > 0 ? menuActiveIndex % activeMenuCount : 0;

  const closeComposerMenu = useCallback(() => {
    setManualComposerMenu(null);
    if (autoSlashActive) setDismissedMenuKey(`slash:${message}`);
    else if (autoMentionActive) setDismissedMenuKey(`mention:${message}`);
  }, [autoMentionActive, autoSlashActive, message]);

  const applySlashCommand = useCallback((item: StructuredSlashCommand) => {
    setManualComposerMenu(null);
    setDismissedMenuKey(null);
    setMenuActiveIndex(0);
    setMessage(item.insertText);
    composerRef.current?.focus?.();
  }, []);

  const insertMention = useCallback((displayName: string) => {
    const handle = displayName.replace(/\s+/g, "-");
    setManualComposerMenu(null);
    setDismissedMenuKey(null);
    setMenuActiveIndex(0);
    setMessage((prev) => {
      if (/(?:^|\s)@[A-Za-z0-9._-]*$/.test(prev)) {
        return prev.replace(/@[A-Za-z0-9._-]*$/, `@${handle} `);
      }
      const sep = prev && !prev.endsWith(" ") && !prev.endsWith("\n") ? " " : "";
      return `${prev}${sep}@${handle} `;
    });
    composerRef.current?.focus?.();
  }, []);

  const handleComposerKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (activeMenuKind && activeMenuCount > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMenuActiveIndex((idx) => (idx + 1) % activeMenuCount);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMenuActiveIndex((idx) => (idx - 1 + activeMenuCount) % activeMenuCount);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeComposerMenu();
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        if (activeMenuKind === "slash") {
          const picked = slashMatches[boundedMenuIndex];
          if (picked) applySlashCommand(picked);
        } else {
          const picked = mentionMatches[boundedMenuIndex];
          if (picked) insertMention(picked.displayName);
        }
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const insertCodeSnippet = () => {
    setMessage((prev) => `${prev}${prev && !prev.endsWith("\n") ? "\n" : ""}\`\`\`ts\n\n\`\`\``);
    composerRef.current?.focus?.();
  };

  const memberNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of detail?.members ?? []) {
      map.set(m.employee_id, m.display_name);
    }
    for (const e of orgEmployees) {
      if (!map.has(e.id)) {
        map.set(e.id, e.display_name);
      }
    }
    return map;
  }, [detail?.members, orgEmployees]);

  const effectiveElicitationAnswers = useMemo(() => {
    const merged: Record<string, ElicitationAnswerState> = { ...elicitationAnswers };
    for (const ev of events) {
      if (ev.type === "agent.elicitation.responded") {
        const elicId =
          typeof ev.payload?.elicitation_id === "string" ? ev.payload.elicitation_id : null;
        if (elicId) {
          merged[elicId] = {
            status: "answered",
            selectedOptionId:
              typeof ev.payload?.selected_option_id === "string"
                ? ev.payload.selected_option_id
                : null,
            selectedOptionLabel:
              typeof ev.payload?.selected_option_label === "string"
                ? ev.payload.selected_option_label
                : null,
            responseText:
              typeof ev.payload?.response_text === "string" ? ev.payload.response_text : null,
          };
        }
      }
    }
    return merged;
  }, [elicitationAnswers, events]);

  const handleRespondElicitation = useCallback(
    async (input: { elicitationId: string; selectedOptionId?: string; responseText?: string }) => {
      if (!orgId || !activeRoomId) return;
      const res = await requestJson<{
        elicitation?: {
          id: string;
          status: "answered";
          selected_option_id: string | null;
          response_text: string | null;
          options?: Array<{ id: string; label: string }>;
        };
      }>(
        `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(activeRoomId)}/elicitations/${encodeURIComponent(input.elicitationId)}/respond`,
        {
          method: "POST",
          body: {
            ...(input.selectedOptionId ? { selected_option_id: input.selectedOptionId } : {}),
            ...(input.responseText ? { response_text: input.responseText } : {}),
          },
        },
      );
      const answered = res.elicitation;
      const chosenId = answered?.selected_option_id ?? input.selectedOptionId ?? null;
      const matchedLabel = (answered?.options ?? []).find((o) => o.id === chosenId)?.label ?? null;
      setElicitationAnswers((prev) => ({
        ...prev,
        [input.elicitationId]: {
          status: "answered",
          selectedOptionId: chosenId,
          selectedOptionLabel: matchedLabel,
          responseText: answered?.response_text ?? input.responseText ?? null,
        },
      }));
      pushToast({ tone: "success", title: "Choice sent to agent" });
    },
    [activeRoomId, orgId, pushToast],
  );

  const filteredEvents = useMemo(() => {
    const decorated = events.map((e) =>
      !e.actor_name && e.actor_id && memberNameMap.has(e.actor_id)
        ? { ...e, actor_name: memberNameMap.get(e.actor_id) }
        : e,
    );
    if (timelineFilter === "all") return decorated;
    if (timelineFilter === "messages") {
      return decorated.filter(
        (e) =>
          e.type === "room.message" ||
          e.type === "message.created" ||
          e.type.startsWith("agent.elicitation."),
      );
    }
    if (timelineFilter === "tasks") return decorated.filter((e) => e.type.startsWith("task."));
    return decorated.filter((e) => e.type.startsWith("lease."));
  }, [events, memberNameMap, timelineFilter]);

  const inviteSnippet = useMemo(() => {
    if (inviteAuthMode === "template") {
      if (!quickConnectResult) {
        if (templatesError) {
          return "Could not load bot templates. Retry above or switch to Join Code.";
        }
        if (templatesUnavailable) {
          return "1-Click Templates require V7 Gateway. Switch to Join Code to issue a 10-minute MCP join code.";
        }
        return "Pick any Coding Agent or Daily-Work Bot template (Claude, Codex, Gemini, Muse, Grokbot, Cue) and click 1-Click Connect.";
      }
      const conn = quickConnectResult.connection;
      if (quickConnectResult.protocol === "mcp" && conn.mcp_json) {
        return conn.mcp_json;
      }
      if (quickConnectResult.protocol === "acp" && conn.acp_config) {
        return JSON.stringify(conn.acp_config, null, 2);
      }
      const connExtra = conn as typeof conn & {
        auth_header_usage?: string;
        agent_api_endpoint?: string;
        mcp_url?: string;
        rest_base_url?: string;
        push_target_endpoint?: string;
        push_targets_management?: {
          endpoint: string;
          auth_required: string;
          note: string;
        };
        push_targets_note?: string;
        org_id?: string;
      };
      return JSON.stringify(
        {
          protocol: quickConnectResult.protocol,
          org_id: connExtra.org_id ?? orgId,
          room_id: quickConnectResult.room_id,
          employee_id: quickConnectResult.employee.id,
          role: quickConnectResult.employee.role,
          scopes: quickConnectResult.scopes,
          endpoint: conn.endpoint,
          authorization: conn.auth_header,
          ...(connExtra.auth_header_usage
            ? { authorization_usage: connExtra.auth_header_usage }
            : {}),
          ...(connExtra.agent_api_endpoint
            ? { agent_api_endpoint: connExtra.agent_api_endpoint }
            : {}),
          ...(connExtra.mcp_url ? { mcp_url: connExtra.mcp_url } : {}),
          ...(connExtra.rest_base_url ? { rest_base_url: connExtra.rest_base_url } : {}),
          a2a_agent_card_url: conn.a2a_agent_card_url,
          rest_openapi_url: conn.rest_openapi_url,
          ws_stream_url: conn.ws_stream_url,
          webhook_endpoint: conn.webhook_endpoint,
          ...(connExtra.push_target_endpoint
            ? { push_target_endpoint: connExtra.push_target_endpoint }
            : {}),
          ...(connExtra.push_targets_management
            ? { push_targets_management: connExtra.push_targets_management }
            : {}),
          ...(connExtra.push_targets_note
            ? { push_targets_note: connExtra.push_targets_note }
            : {}),
        },
        null,
        2,
      );
    }
    if (!issuedSecret) {
      return "Select an AI employee and click Issue Credential to generate a ready-to-use config.";
    }
    if (inviteAuthMode === "pat") {
      return buildPatSnippet(inviteAgent, CONSOLE_API_URL, issuedSecret);
    }
    const brand = AGENT_BRANDS[inviteAgent];
    if (brand.configFormat === "json") {
      return brand.mcpSnippetConfig();
    }
    return brand.mcpSnippet(issuedSecret, detail?.room.name ?? "Room");
  }, [
    detail?.room.name,
    inviteAgent,
    inviteAuthMode,
    issuedSecret,
    orgId,
    quickConnectResult,
    templatesError,
    templatesUnavailable,
  ]);

  const activeLeases = useMemo(() => leases.filter((l) => l.status === "active"), [leases]);
  const activeTasksCount = useMemo(
    () => tasks.filter((tk) => tk.state !== "COMPLETED" && tk.state !== "CANCELED").length,
    [tasks],
  );

  const cursorDeepLink = AGENT_BRANDS.cursor.oneClickDeepLink?.(activeRoomId);
  const vscodeDeepLink = AGENT_BRANDS.copilot.oneClickDeepLink?.(activeRoomId);

  if (!activeRoomId) {
    return (
      <div className="p-6">
        <EmptyState
          title="No rooms yet"
          description="Create your first room to coordinate coding agents and daily-work bots in real time."
          action={
            <button
              type="button"
              onClick={openNewRoomModal}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]"
            >
              <Plus className="h-4 w-4" />
              New room
            </button>
          }
        />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="p-6">
        <SkeletonRows rows={6} />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="p-6">
        <EmptyState
          title={loadError ?? "Room unavailable"}
          description="Verify your session and workspace permissions, then retry."
          action={
            <button
              type="button"
              onClick={() => void loadRoom()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]"
            >
              Retry
            </button>
          }
        />
      </div>
    );
  }

  const isPaused = detail.room.status === "paused";
  const wsMeta = socketBadgeMeta(wsStatus);
  const visiblePresenceMembers = detail.members.slice(0, 5);
  const overflowMemberCount = Math.max(0, detail.members.length - visiblePresenceMembers.length);

  const renderStageBody = () => (
    <>
      <div
        role="tablist"
        aria-label="Room contextual stage modes"
        className="flex items-center gap-0.5 overflow-x-auto border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)]/70 px-1.5 pt-1.5"
      >
        {(
          [
            { id: "tasks", label: "Tasks", count: tasks.length, icon: Workflow },
            { id: "swarm", label: "Swarm & DAG", count: null, icon: GitBranch },
            { id: "timetravel", label: "Time-Travel", count: null, icon: History },
            { id: "kg", label: "Knowledge Graph", count: null, icon: Network },
            { id: "live", label: "Live Stage", count: null, icon: Layers },
            {
              id: "leases",
              label: "Leases",
              count: activeLeases.length,
              icon: DeterministicLeaseIcon,
            },
            { id: "memory", label: "Memory", count: memory.length, icon: Brain },
            {
              id: "agents",
              label: "Agents",
              count: detail.members.length,
              icon: OrchestratorNodeIcon,
            },
          ] as const
        ).map((tab) => {
          const active = rightTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`room-stage-tab-${tab.id}`}
              onClick={() => selectStageTab(tab.id)}
              className={`inline-flex shrink-0 items-center justify-center gap-1 border-b-2 px-2 py-2 text-[11px] font-medium whitespace-nowrap transition-colors ${
                active
                  ? "border-[var(--k-accent)] text-[var(--k-accent)]"
                  : "border-transparent text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
              }`}
            >
              <span>{tab.label}</span>
              {tab.count !== null && (
                <span className="font-mono text-[10px] font-semibold">({tab.count})</span>
              )}
            </button>
          );
        })}
      </div>

      <div className="flex-1 space-y-2.5 overflow-y-auto p-3.5">
        {rightTab === "tasks" && (
          <>
            {playbooks.length > 0 && (
              <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-2.5">
                <div className="mb-1.5 font-mono text-[10px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                  1-Click Room Playbooks
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {playbooks.map((pb) => (
                    <button
                      key={pb.id}
                      type="button"
                      disabled={runningPlaybookId !== null}
                      onClick={() => void handleRunPlaybook(pb.id)}
                      title={pb.description}
                      className="rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] disabled:opacity-50"
                    >
                      {runningPlaybookId === pb.id ? "Launching…" : pb.name}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {tasks.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)]/50 p-4 text-[12.5px] text-[var(--k-text-muted)]">
                No tasks in this room yet. Type{" "}
                <code className="font-mono text-[11.5px] text-[var(--k-accent)]">/task ...</code>
                {playbooksUnavailable ? "." : " or launch a playbook above."}
              </div>
            ) : (
              tasks.map((task) => (
                <div
                  key={task.id}
                  className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-xs)]"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-[13px] font-semibold text-[var(--k-text)]">
                      {task.title}
                    </div>
                    <Badge
                      tone={
                        task.state === "COMPLETED"
                          ? "success"
                          : task.state === "FAILED" || task.state === "BLOCKED"
                            ? "danger"
                            : "violet"
                      }
                    >
                      {task.state}
                    </Badge>
                  </div>
                  <div className="mt-1.5 font-mono text-[11px] text-[var(--k-text-muted)]">
                    {task.id}
                  </div>
                </div>
              ))
            )}
          </>
        )}

        {(rightTab === "swarm" ||
          rightTab === "timetravel" ||
          rightTab === "kg" ||
          rightTab === "live") && (
          <Suspense
            fallback={
              <div className="p-3 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                Loading V10 stage module…
              </div>
            }
          >
            <RoomHyperionStage
              key={activeRoomId}
              mode={rightTab}
              orgId={orgId}
              roomId={activeRoomId}
              roomName={detail.room.name}
              graph={graph}
              onTasksChanged={() => void refreshSidePanels()}
              onNavigateBranch={(branchRoomId) =>
                void navigate(`${CONSOLE_URL}/rooms/${branchRoomId}`)
              }
            />
          </Suspense>
        )}

        {rightTab === "leases" && (
          <>
            {activeLeases.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)]/50 p-4 text-[12.5px] text-[var(--k-text-muted)]">
                No active file leases. Agents acquire atomic path leases before editing files.
              </div>
            ) : (
              activeLeases.map((lease) => {
                const ttl = formatTtl(lease.expires_at, nowMs);
                return (
                  <div
                    key={lease.lease_id}
                    className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-xs)]"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex flex-wrap gap-1">
                        {lease.paths.map((p) => (
                          <code
                            key={p}
                            translate="no"
                            className="notranslate rounded-md border border-[var(--k-accent-border)]/40 bg-[var(--k-accent-soft)] px-1.5 py-0.5 font-mono text-[11.5px] font-medium text-[var(--k-accent)]"
                          >
                            {p}
                          </code>
                        ))}
                      </div>
                      <Badge tone={ttl.urgent ? "danger" : "accent"}>{ttl.label}</Badge>
                    </div>
                    <div className="mt-1.5 font-mono text-[10.5px] text-[var(--k-text-muted)]">
                      Holder: {lease.employee_name || lease.employee_id}
                    </div>
                  </div>
                );
              })
            )}
          </>
        )}

        {rightTab === "memory" && (
          <>
            {memory.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)]/50 p-4 text-[12.5px] text-[var(--k-text-muted)]">
                Shared room memory is empty. Agents write durable decisions via{" "}
                <code className="font-mono text-[11.5px] text-[var(--k-accent)]">
                  room_memory_put
                </code>
                .
              </div>
            ) : (
              memory.map((entry) => (
                <div
                  key={entry.key}
                  className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-xs)]"
                >
                  <div className="font-mono text-[11.5px] font-semibold text-[var(--k-accent)]">
                    {entry.key}
                  </div>
                  <div className="mt-1 text-[12.5px] leading-relaxed text-[var(--k-text-secondary)]">
                    {entry.value}
                  </div>
                </div>
              ))
            )}
          </>
        )}

        {rightTab === "agents" && (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                Room Roster &amp; Presence ({detail.members.length})
              </span>
              <button
                type="button"
                aria-label="Refresh room roster"
                onClick={() => void refreshSidePanels()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1 font-mono text-[10.5px] text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
              >
                <RefreshCw className="h-3 w-3" />
                Refresh
              </button>
            </div>

            {inviteCandidates.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)]/50 p-4 text-[12.5px] text-[var(--k-text-muted)]">
                No agents connected yet. Use Connect Agent to onboard a bot in 1 click.
              </div>
            ) : (
              inviteCandidates.map((cand) => {
                const brandId = resolveAgentBrandId(cand.name);
                const info = presenceMap.get(cand.id);
                const memberPresence = info?.state ?? "offline";
                const avatarStatus: "online" | "working" | "idle" | "tripped" =
                  memberPresence === "overloaded"
                    ? "tripped"
                    : (info?.activeWorkCount ?? 0) > 0
                      ? "working"
                      : memberPresence === "online"
                        ? "online"
                        : "idle";
                return (
                  <div
                    key={cand.id}
                    className="flex items-center justify-between gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2.5 shadow-[var(--k-shadow-xs)]"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <AgentBadgeAvatar brandId={brandId} size={30} status={avatarStatus} />
                      <div className="min-w-0">
                        <div className="truncate text-[12.5px] font-semibold text-[var(--k-text)]">
                          {cand.name}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--k-text-muted)]">
                          <AgentState
                            state={
                              memberPresence === "offline"
                                ? "offline"
                                : (info?.activeWorkCount ?? 0) > 0
                                  ? "working"
                                  : memberPresence === "online"
                                    ? "online"
                                    : "idle"
                            }
                            label={memberPresence}
                          />
                          <span>· {cand.inRoom ? "In room" : "Workspace"}</span>
                          {info?.deliveryMode && (
                            <span className="rounded bg-[var(--k-bg-elevated)] px-1 py-0.5 text-[9.5px]">
                              {info.deliveryMode === "manual"
                                ? "Replies when opened"
                                : info.deliveryMode}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => openInviteModal(cand.id)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
                    >
                      <KeyRound className="h-3 w-3" />
                      Connect
                    </button>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </>
  );

  return (
    <div className="flex h-[calc(100dvh-6.5rem)] flex-col overflow-hidden bg-[var(--k-bg)] lg:h-[calc(100dvh-3.25rem)]">
      {/* Compact 48px Presence & Governance Header Strip */}
      <div className="flex min-h-[48px] flex-wrap items-center justify-between gap-2 border-b border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-1.5 sm:px-4">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <ConvergenceRoomIcon size={17} className="text-[var(--k-accent)]" />
            <h1 className="truncate text-[14.5px] font-semibold tracking-[-0.015em] text-[var(--k-text)]">
              #{detail.room.name}
            </h1>
          </div>

          <button
            type="button"
            onClick={reconnectNow}
            title="Click to reconnect WebSocket stream"
            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-0.5 font-mono text-[10.5px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-accent-border)]"
          >
            {wsStatus === "live" ? (
              <Wifi className="h-3 w-3 text-[var(--k-success)]" />
            ) : (
              <WifiOff className="h-3 w-3 text-[var(--k-warning)]" />
            )}
            <span>{wsMeta.label}</span>
          </button>

          {isPaused && <Badge tone="danger">PAUSED</Badge>}

          {/* Live Agent Presence Pills (click pill -> issue credential / connect modal) */}
          <div className="hidden items-center gap-1.5 border-l border-[var(--k-border)] pl-2.5 md:flex">
            {visiblePresenceMembers.length === 0 ? (
              <button
                type="button"
                onClick={() => openInviteModal()}
                className="inline-flex items-center gap-1.5 rounded-full border border-dashed border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-0.5 text-[11.5px] font-medium text-[var(--k-text-muted)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
              >
                No agents connected
              </button>
            ) : (
              <>
                {visiblePresenceMembers.map((member) => {
                  const brandId = resolveAgentBrandId(member.display_name);
                  const info = presenceMap.get(member.employee_id);
                  const memberPresence = info?.state ?? "offline";
                  const avatarStatus: "online" | "working" | "idle" | "tripped" =
                    memberPresence === "overloaded"
                      ? "tripped"
                      : (info?.activeWorkCount ?? 0) > 0
                        ? "working"
                        : memberPresence === "online"
                          ? "online"
                          : "idle";
                  return (
                    <button
                      key={member.employee_id}
                      type="button"
                      onClick={() => openInviteModal(member.employee_id)}
                      title={`Manage credentials for ${member.display_name} (${memberPresence})`}
                      className="inline-flex max-w-[140px] items-center gap-1.5 rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] py-0.5 pr-2.5 pl-1 text-[11.5px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] hover:bg-[var(--k-surface)]"
                    >
                      <AgentBadgeAvatar brandId={brandId} size={22} status={avatarStatus} />
                      <span className="truncate">{member.display_name}</span>
                    </button>
                  );
                })}
                {overflowMemberCount > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setRightTab("agents");
                      setStageOpen(true);
                    }}
                    className="rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)]"
                  >
                    +{overflowMemberCount}
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {/* Compact Tasks / Leases Telemetry */}
          <div className="hidden items-center gap-2 border-r border-[var(--k-border)] pr-2.5 font-mono text-[11px] text-[var(--k-text-muted)] xl:flex">
            <span>{activeTasksCount} tasks</span>
            <span>·</span>
            <span>{activeLeases.length} leases</span>
          </div>

          {/* Focus / Operator Mode Toggle (persisted kumiro:room-mode, Alt+Shift+O) */}
          <button
            type="button"
            data-testid="room-mode-toggle"
            data-room-mode={operatorMode ? "operator" : "focus"}
            aria-pressed={operatorMode}
            aria-label={
              operatorMode
                ? "Operator mode active, switch to Focus mode"
                : "Focus mode active, switch to Operator mode"
            }
            onClick={toggleRoomMode}
            title="Toggle between Focus Mode and Operator Telemetry Mode (Alt+Shift+O)"
            className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
              operatorMode
                ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
            }`}
          >
            {operatorMode ? (
              <SlidersHorizontal className="h-3.5 w-3.5" />
            ) : (
              <Eye className="h-3.5 w-3.5" />
            )}
            <span className="hidden sm:inline">{operatorMode ? "Operator" : "Focus"}</span>
          </button>

          <button
            type="button"
            aria-label="Connect Agent"
            onClick={() => openInviteModal()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
          >
            <UserPlus className="h-3.5 w-3.5 text-[var(--k-accent)]" />
            <span className="hidden sm:inline">Connect Agent</span>
          </button>

          {/* Desktop Stage Panel Toggle */}
          <button
            type="button"
            aria-expanded={stageOpen}
            aria-label={stageOpen ? "Hide stage panel" : "Show stage panel"}
            onClick={() => setStageOpen((v) => !v)}
            className={`hidden items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[12px] font-medium transition-colors lg:inline-flex ${
              stageOpen
                ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
            }`}
          >
            {stageOpen ? (
              <PanelRightClose className="h-3.5 w-3.5" />
            ) : (
              <PanelRightOpen className="h-3.5 w-3.5" />
            )}
            <span>Stage</span>
          </button>

          {/* Mobile Bottom Sheet Stage Toggle */}
          <button
            type="button"
            data-testid="mobile-stage-open-btn"
            aria-expanded={mobileStageOpen}
            onClick={() => setMobileStageOpen(true)}
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--k-text)] lg:hidden"
          >
            <PanelRightOpen className="h-3.5 w-3.5 text-[var(--k-accent)]" />
            <span>
              Stage ({activeTasksCount})<span className="sr-only"> panel</span>
            </span>
          </button>

          <button
            type="button"
            disabled={pauseBusy}
            aria-label={isPaused ? "Resume Room" : "Emergency Stop"}
            onClick={() => {
              if (isPaused) {
                void handleRoomControl("resume");
              } else {
                setConfirmEmergencyStop(true);
              }
            }}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[12px] font-semibold transition-colors disabled:opacity-50 ${
              isPaused
                ? "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]"
                : "border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] text-[var(--k-danger)] hover:border-[var(--k-danger)]"
            }`}
          >
            {isPaused ? (
              <>
                <Play className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Resume Room</span>
              </>
            ) : (
              <>
                <ShieldAlert className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Emergency Stop</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Adaptive 3-Pane Studio Canvas (Center Stream + Resizable Right Contextual Stage) */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Center: Activity Stream + Pro Composer */}
        <section
          aria-label="Room activity stream"
          className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--k-bg)]"
        >
          {/* Timeline Filter Strip */}
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-[var(--k-border)] bg-[var(--k-surface)]/80 px-3 py-1.5 sm:px-4">
            <div className="flex items-center gap-1 overflow-x-auto">
              {(
                [
                  { id: "all", label: `All (${events.length})` },
                  { id: "messages", label: "Messages" },
                  { id: "tasks", label: "Tasks" },
                  { id: "leases", label: "Leases" },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setTimelineFilter(f.id)}
                  className={`shrink-0 rounded-lg px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                    timelineFilter === f.id
                      ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                      : "text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <div className="flex shrink-0 items-center gap-2 font-mono text-[10.5px] text-[var(--k-text-muted)]">
              {operatorMode ? (
                <>
                  <span
                    data-testid="operator-mode-badge"
                    className="rounded bg-[var(--k-accent-soft)] px-1.5 py-0.5 font-semibold text-[var(--k-accent)]"
                  >
                    OPERATOR
                  </span>
                  <span translate="no" className="notranslate">
                    seq #{lastSeq}
                  </span>
                  {activeLeases.length > 0 && (
                    <span
                      translate="no"
                      className="notranslate hidden rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 sm:inline"
                    >
                      {activeLeases[0]?.paths[0] ?? "leased"}
                    </span>
                  )}
                </>
              ) : (
                <span data-testid="focus-mode-badge" className="text-[11px] font-sans">
                  Focus Mode
                </span>
              )}
            </div>
          </div>

          {/* Scrollable Event Stream */}
          <div className="flex-1 overflow-y-auto px-3 py-4 sm:px-5">
            <div
              className={`space-y-2.5 ${operatorMode ? "mx-auto max-w-5xl" : "mx-auto max-w-3xl"}`}
            >
              {filteredEvents.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-[var(--k-border)] bg-[var(--k-surface)] p-8 text-center text-[13px] text-[var(--k-text-muted)]">
                  No events match this filter yet. Start the thread or run{" "}
                  <code className="rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--k-accent)]">
                    /task
                  </code>{" "}
                  below.
                </div>
              ) : (
                filteredEvents.map((ev) => {
                  const elicId =
                    ev.type === "agent.elicitation.requested" &&
                    typeof ev.payload?.elicitation_id === "string"
                      ? ev.payload.elicitation_id
                      : null;
                  return (
                    <RoomEventCard
                      key={ev.id}
                      event={ev}
                      orgId={orgId}
                      operatorMode={operatorMode}
                      elicitationAnswer={elicId ? effectiveElicitationAnswers[elicId] : undefined}
                      onRespondElicitation={handleRespondElicitation}
                      onInspectTasks={() => {
                        setRightTab("tasks");
                        setStageOpen(true);
                        setMobileStageOpen(true);
                      }}
                      onInspectLeases={() => {
                        setRightTab("leases");
                        setStageOpen(true);
                        setMobileStageOpen(true);
                      }}
                    />
                  );
                })
              )}

              {/* Live Ephemeral Glass-Box Agent Activity Strip */}
              {liveActivities.length > 0 && (
                <div
                  aria-label="Live Glass-Box agent activity"
                  className="rounded-2xl border border-[var(--k-cyan-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-xs)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <GlassBoxThoughtIcon
                        size={16}
                        className="shrink-0 text-[var(--k-cyan-text)]"
                      />
                      <span className="text-[12px] font-semibold text-[var(--k-text)]">
                        Glass-Box Live Stream
                      </span>
                      <Badge tone="cyan">{liveActivities.length} ephemeral</Badge>
                      {(() => {
                        const latest = liveActivities[liveActivities.length - 1];
                        const latestTool =
                          typeof latest?.payload?.tool_name === "string"
                            ? latest.payload.tool_name
                            : null;
                        return latestTool ? (
                          <code
                            translate="no"
                            className="notranslate truncate rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--k-cyan-text)]"
                          >
                            {latestTool}
                          </code>
                        ) : null;
                      })()}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        aria-expanded={glassBoxExpanded}
                        onClick={() => setGlassBoxExpanded((v) => !v)}
                        className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1 font-mono text-[10.5px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
                      >
                        {glassBoxExpanded ? "Compact" : `Inspect (${liveActivities.length})`}
                      </button>
                      <button
                        type="button"
                        onClick={() => setLiveActivities([])}
                        className="rounded-lg px-2 py-1 font-mono text-[10.5px] text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                      >
                        Clear
                      </button>
                    </div>
                  </div>

                  {glassBoxExpanded ? (
                    <div className="mt-2.5 space-y-2">
                      {liveActivities.map((act) => {
                        const decoratedAct =
                          !act.actor_name && act.actor_id && memberNameMap.has(act.actor_id)
                            ? { ...act, actor_name: memberNameMap.get(act.actor_id) }
                            : act;
                        const actId =
                          typeof act.payload?.activity_id === "string" &&
                          act.payload.activity_id.length > 0
                            ? act.payload.activity_id
                            : act.id;
                        return (
                          <RoomEventCard
                            key={`${act.actor_id ?? ""}:${actId}`}
                            event={decoratedAct}
                            orgId={orgId}
                            operatorMode={operatorMode}
                          />
                        );
                      })}
                    </div>
                  ) : (
                    (() => {
                      const latest = liveActivities[liveActivities.length - 1];
                      if (!latest) return null;
                      const actorLabel =
                        latest.actor_name ??
                        (latest.actor_id ? memberNameMap.get(latest.actor_id) : undefined) ??
                        (latest.actor_id || "Agent");
                      const summaryText =
                        typeof latest.payload?.summary === "string"
                          ? latest.payload.summary
                          : (latest.body ?? latest.type);
                      const actId =
                        typeof latest.payload?.activity_id === "string"
                          ? latest.payload.activity_id
                          : null;
                      return (
                        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2 text-[12px] text-[var(--k-text-secondary)]">
                          <span className="font-semibold text-[var(--k-text)]">{actorLabel}:</span>
                          <span className="min-w-0 flex-1 truncate">{summaryText}</span>
                          {operatorMode && actId && (
                            <code
                              translate="no"
                              className="notranslate font-mono text-[10px] text-[var(--k-text-muted)]"
                            >
                              {actId}
                            </code>
                          )}
                        </div>
                      );
                    })()
                  )}
                </div>
              )}
              <div ref={timelineEndRef} />
            </div>
          </div>

          {/* Pro Composer with @mention & /slash autocomplete */}
          <form
            onSubmit={(e) => void handleSend(e)}
            className="relative border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)]/90 px-3 py-2.5 sm:px-4"
          >
            <div className={operatorMode ? "mx-auto max-w-5xl" : "mx-auto max-w-3xl"}>
              {slashMatches.length > 0 && (
                <SlashCommandPopover
                  items={slashMatches}
                  activeIndex={boundedMenuIndex}
                  onHighlight={setMenuActiveIndex}
                  onSelect={applySlashCommand}
                  onClose={closeComposerMenu}
                />
              )}

              {mentionMatches.length > 0 && (
                <AgentMentionPopover
                  items={mentionMatches}
                  activeIndex={boundedMenuIndex}
                  onHighlight={setMenuActiveIndex}
                  onSelect={(cand) => insertMention(cand.displayName)}
                  onClose={closeComposerMenu}
                />
              )}

              <div className="flex flex-col gap-2 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-2.5 shadow-[var(--k-shadow-xs)] transition-colors focus-within:border-[var(--k-accent)]">
                <textarea
                  ref={composerRef}
                  rows={2}
                  aria-label="Room message composer"
                  aria-controls={
                    activeMenuKind === "slash"
                      ? "room-slash-listbox"
                      : activeMenuKind === "mention"
                        ? "room-mention-listbox"
                        : undefined
                  }
                  aria-activedescendant={
                    activeMenuKind === "slash" && slashMatches[boundedMenuIndex]
                      ? `slash-opt-${slashMatches[boundedMenuIndex].id}`
                      : activeMenuKind === "mention" && mentionMatches[boundedMenuIndex]
                        ? `mention-opt-${mentionMatches[boundedMenuIndex].id}`
                        : undefined
                  }
                  value={message}
                  onChange={(e) => {
                    setMessage(e.target.value);
                    setMenuActiveIndex(0);
                    setDismissedMenuKey(null);
                    if (manualComposerMenu) setManualComposerMenu(null);
                  }}
                  onKeyDown={handleComposerKeyDown}
                  disabled={isPaused || sending}
                  placeholder={
                    isPaused
                      ? "Room is paused. Resume room to send messages."
                      : "Message room… (Type / for structured commands · @ for agents · Enter to send)"
                  }
                  className="max-h-36 min-h-[2.5rem] w-full resize-none bg-transparent text-[13.5px] text-[var(--k-text)] outline-none placeholder:text-[var(--k-text-muted)] disabled:opacity-50"
                />
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--k-border-subtle)] pt-2">
                  <div className="flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      disabled={isPaused || sending}
                      data-testid="composer-slash-trigger"
                      aria-expanded={slashMatches.length > 0}
                      aria-controls={slashMatches.length > 0 ? "room-slash-listbox" : undefined}
                      onClick={() => {
                        if (slashMatches.length > 0) {
                          closeComposerMenu();
                        } else {
                          setMenuActiveIndex(0);
                          setDismissedMenuKey(null);
                          setManualComposerMenu("slash");
                        }
                        composerRef.current?.focus?.();
                      }}
                      className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 font-mono text-[11px] font-medium transition-colors disabled:opacity-45 ${
                        slashMatches.length > 0
                          ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                          : "border-transparent text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      <span translate="no" className="notranslate">
                        &gt;_ /command
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={isPaused || sending}
                      data-testid="composer-mention-trigger"
                      aria-expanded={mentionMatches.length > 0}
                      aria-controls={mentionMatches.length > 0 ? "room-mention-listbox" : undefined}
                      onClick={() => {
                        if (mentionMatches.length > 0) {
                          closeComposerMenu();
                        } else {
                          setMenuActiveIndex(0);
                          setDismissedMenuKey(null);
                          setManualComposerMenu("mention");
                        }
                        composerRef.current?.focus?.();
                      }}
                      className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 font-mono text-[11px] font-medium transition-colors disabled:opacity-45 ${
                        mentionMatches.length > 0
                          ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                          : "border-transparent text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      <span translate="no" className="notranslate">
                        @agent
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={isPaused || sending}
                      onClick={insertCodeSnippet}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 font-mono text-[11px] text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)] disabled:opacity-45"
                    >
                      <Code2 className="h-3 w-3" />
                      Code
                    </button>
                    <Link
                      to={`${CONSOLE_URL}/v9-control`}
                      className="hidden items-center gap-1 rounded-lg px-2 py-1 font-mono text-[11px] text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-accent)] sm:inline-flex"
                    >
                      <ShieldCheck className="h-3 w-3" />
                      Zero-Trust
                    </Link>
                  </div>

                  <button
                    type="submit"
                    disabled={isPaused || sending || !message.trim()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-1.5 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-45"
                  >
                    <Send className="h-3.5 w-3.5" />
                    Send
                  </button>
                </div>
              </div>
            </div>
          </form>
        </section>

        {/* Interactive Drag Divider + Resizable Right Contextual Stage (Desktop) */}
        {stageOpen && (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize stage panel"
              aria-valuenow={stageWidth}
              aria-valuemin={STAGE_MIN_WIDTH}
              aria-valuemax={stageMaxWidth}
              tabIndex={0}
              onPointerDown={startStageResize}
              onKeyDown={handleDividerKeyDown}
              className="hidden w-2 shrink-0 cursor-col-resize items-center justify-center border-l border-[var(--k-border)] bg-[var(--k-bg-elevated)] transition-colors hover:bg-[var(--k-accent-soft)] focus-visible:bg-[var(--k-accent-soft)] lg:flex"
            >
              <span
                aria-hidden="true"
                className="h-9 w-1 rounded-full bg-[var(--k-border-strong)]/40"
              />
            </div>

            <aside
              aria-label="Contextual stage"
              data-testid="desktop-stage-aside"
              style={{ width: `min(${stageWidth}px, 52vw)` }}
              className="hidden min-h-0 shrink-0 flex-col border-l border-[var(--k-border)] bg-[var(--k-surface)] lg:flex"
            >
              {isDesktopViewport ? renderStageBody() : null}
            </aside>
          </>
        )}
      </div>

      {/* Mobile Bottom Sheet for Contextual Stage (< lg) */}
      {mobileStageOpen && !isDesktopViewport && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Contextual stage drawer"
          className="fixed inset-0 z-[70] flex flex-col justify-end lg:hidden"
        >
          <div
            aria-hidden="true"
            onClick={() => setMobileStageOpen(false)}
            className="fixed inset-0 bg-[var(--k-backdrop)] backdrop-blur-xs"
          />
          <div
            data-testid="mobile-stage-sheet"
            style={{
              transform: sheetDragY > 0 ? `translateY(${sheetDragY}px)` : undefined,
            }}
            className="relative z-10 flex max-h-[84dvh] flex-col overflow-hidden rounded-t-[22px] border-t border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-modal)] transition-transform duration-150"
          >
            <div
              data-testid="mobile-stage-handle"
              onPointerDown={handleSheetPointerDown}
              onPointerMove={handleSheetPointerMove}
              onPointerUp={handleSheetPointerEnd}
              onPointerCancel={handleSheetPointerEnd}
              className="flex touch-none items-center justify-between border-b border-[var(--k-border-subtle)] px-4 py-2.5 select-none"
            >
              <div className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className="h-1.5 w-10 rounded-full bg-[var(--k-border-strong)]/50"
                />
                <span className="text-[13px] font-semibold text-[var(--k-text)]">
                  Contextual Stage
                </span>
              </div>
              <button
                type="button"
                aria-label="Close stage drawer"
                onClick={() => setMobileStageOpen(false)}
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {renderStageBody()}
          </div>
        </div>
      )}

      {/* Connect Agent Modal (1-Click IDE Deep-Links + Bot Templates + Existing PAT / Join Code) */}
      <Modal
        open={inviteOpen}
        onClose={() => setInviteOpen(false)}
        title="Connect an Agent or Daily-Work Bot"
        subtitle="Install Kumiro MCP in 1 click for Cursor or VS Code, onboard a template bot, or issue a scoped credential."
      >
        <div className="space-y-4">
          {/* 1-Click IDE Deep-Links */}
          {(cursorDeepLink || vscodeDeepLink) && (
            <div className="rounded-xl border border-[var(--k-accent-border)]/45 bg-[var(--k-accent-soft)]/60 p-3">
              <div className="mb-2 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-accent)] uppercase">
                1-Click IDE Deep-Link Install
              </div>
              <div className="flex flex-wrap gap-2">
                {cursorDeepLink && (
                  <a
                    href={cursorDeepLink}
                    className="inline-flex items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)]"
                  >
                    <AgentLogo id="cursor" size={15} />
                    <span>Install in Cursor</span>
                    <ExternalLink className="h-3 w-3 text-[var(--k-text-muted)]" />
                  </a>
                )}
                {vscodeDeepLink && (
                  <a
                    href={vscodeDeepLink}
                    className="inline-flex items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)]"
                  >
                    <AgentLogo id="copilot" size={15} />
                    <span>Install in VS Code</span>
                    <ExternalLink className="h-3 w-3 text-[var(--k-text-muted)]" />
                  </a>
                )}
              </div>
            </div>
          )}

          {/* Mode Switcher */}
          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              aria-pressed={inviteAuthMode === "template"}
              onClick={() => {
                setUserPickedInviteTab(true);
                setInviteAuthMode("template");
                setIssuedSecret("");
                setQuickConnectResult(null);
                setJoinError(null);
              }}
              className={`rounded-xl border px-3 py-2 text-left text-[12px] transition-colors ${
                inviteAuthMode === "template"
                  ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)] text-[var(--k-text)]"
                  : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]"
              }`}
            >
              <div className="font-semibold">1-Click Template</div>
              <div className="mt-0.5 text-[10.5px] text-[var(--k-text-muted)]">
                Claude, Codex, Muse, Grokbot, Cue
              </div>
            </button>
            <button
              type="button"
              aria-pressed={inviteAuthMode === "pat"}
              onClick={() => {
                setUserPickedInviteTab(true);
                setInviteAuthMode("pat");
                setIssuedSecret("");
                setQuickConnectResult(null);
                setJoinError(null);
              }}
              className={`rounded-xl border px-3 py-2 text-left text-[12px] transition-colors ${
                inviteAuthMode === "pat"
                  ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)] text-[var(--k-text)]"
                  : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]"
              }`}
            >
              <div className="font-semibold">Existing Bot PAT</div>
              <div className="mt-0.5 text-[10.5px] text-[var(--k-text-muted)]">
                MCP, ACP, REST v1 &amp; A2A
              </div>
            </button>
            <button
              type="button"
              aria-pressed={inviteAuthMode === "joincode"}
              onClick={() => {
                setUserPickedInviteTab(true);
                setInviteAuthMode("joincode");
                setIssuedSecret("");
                setQuickConnectResult(null);
                setJoinError(null);
              }}
              className={`rounded-xl border px-3 py-2 text-left text-[12px] transition-colors ${
                inviteAuthMode === "joincode"
                  ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)] text-[var(--k-text)]"
                  : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]"
              }`}
            >
              <div className="font-semibold">Join Code</div>
              <div className="mt-0.5 text-[10.5px] text-[var(--k-text-muted)]">
                10-min CLI bridge code
              </div>
            </button>
          </div>

          {inviteAuthMode === "template" ? (
            <div className="space-y-3">
              {templatesError ? (
                <div
                  role="alert"
                  data-testid="templates-error-banner"
                  className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-3.5 text-[12.5px] text-[var(--k-danger)]"
                >
                  <p className="m-0 leading-relaxed">
                    Could not load bot templates: {templatesError}
                  </p>
                  <button
                    type="button"
                    onClick={() => setTemplatesAttempt((n) => n + 1)}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-danger)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-danger-soft)]"
                  >
                    Retry
                  </button>
                </div>
              ) : templatesUnavailable || (templatesLoaded && botTemplates.length === 0) ? (
                <div
                  role="status"
                  data-testid="templates-unavailable-card"
                  className="space-y-2.5 rounded-xl border border-[var(--k-info-border)]/50 bg-[var(--k-info-soft)] p-3.5 text-[12.5px] text-[var(--k-text)]"
                >
                  <p className="m-0 leading-relaxed text-[var(--k-text-secondary)]">
                    {templatesUnavailable
                      ? TEMPLATES_DISABLED_MESSAGE
                      : "No bot templates are currently available on this workspace. Use the Join Code tab to connect an MCP agent right now."}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setUserPickedInviteTab(true);
                      setInviteAuthMode("joincode");
                      setIssuedSecret("");
                      setQuickConnectResult(null);
                      setJoinError(null);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-soft)]"
                  >
                    Switch to Join Code
                  </button>
                </div>
              ) : !templatesLoaded ? (
                <div
                  role="status"
                  className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-3 text-[12.5px] text-[var(--k-text-muted)]"
                >
                  Loading bot templates...
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  {botTemplates.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => {
                        setSelectedTemplateId(tpl.id);
                        setSelectedProtocol(tpl.defaultProtocol);
                        setQuickConnectResult(null);
                      }}
                      className={`rounded-xl border px-3 py-2 text-left transition-colors ${
                        selectedTemplateId === tpl.id
                          ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)]"
                          : "border-[var(--k-border)] bg-[var(--k-bg-elevated)]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[12.5px] font-semibold text-[var(--k-text)]">
                          {tpl.name}
                        </span>
                        <span className="rounded bg-[var(--k-surface)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--k-text-muted)] uppercase">
                          {tpl.category === "daily_work" ? "daily" : tpl.category}
                        </span>
                      </div>
                      <div className="mt-0.5 line-clamp-1 text-[11px] text-[var(--k-text-muted)]">
                        {tpl.tagline}
                      </div>
                    </button>
                  ))}
                </div>
              )}

              {activeTemplate && (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label
                      htmlFor="room-bot-display-name"
                      className="block text-[11.5px] font-medium text-[var(--k-text-secondary)]"
                    >
                      Bot Display Name
                    </label>
                    <input
                      id="room-bot-display-name"
                      type="text"
                      value={templateBotName}
                      onChange={(e) => setTemplateBotName(e.target.value)}
                      placeholder={activeTemplate.name}
                      className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="room-bot-protocol"
                      className="block text-[11.5px] font-medium text-[var(--k-text-secondary)]"
                    >
                      Gateway Protocol
                    </label>
                    <select
                      id="room-bot-protocol"
                      value={selectedProtocol}
                      onChange={(e) => setSelectedProtocol(e.target.value as GatewayProtocol)}
                      className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    >
                      {(activeTemplate.supportedProtocols ?? []).map((p) => (
                        <option key={p} value={p}>
                          {p.toUpperCase()}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <>
              <div>
                <label
                  htmlFor={inviteCandidates.length > 0 ? "room-target-employee" : undefined}
                  className="block text-[12px] font-medium text-[var(--k-text-secondary)]"
                >
                  Target AI Employee
                </label>
                {inviteCandidates.length === 0 ? (
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2.5 text-[12.5px] text-[var(--k-text-secondary)]">
                    <span>No active AI employees in this workspace yet.</span>
                    <Link
                      to={`${CONSOLE_URL}/agents`}
                      onClick={() => setInviteOpen(false)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--k-accent)] px-3 py-1 text-[12px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)]"
                    >
                      <UserPlus className="h-3.5 w-3.5" />
                      Create an agent first
                    </Link>
                  </div>
                ) : (
                  <select
                    id="room-target-employee"
                    value={inviteEmployeeId}
                    onChange={(e) => {
                      setInviteEmployeeId(e.target.value);
                      setIssuedSecret("");
                      setJoinError(null);
                    }}
                    className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                  >
                    {inviteCandidates.map((cand) => (
                      <option key={cand.id} value={cand.id}>
                        {cand.name} {cand.inRoom ? "(in room)" : "(workspace)"}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="flex flex-wrap gap-1.5">
                {AGENT_BRAND_LIST.map((brand) => (
                  <button
                    key={brand.id}
                    type="button"
                    onClick={() => setInviteAgent(brand.id)}
                    className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[12px] transition-colors ${
                      inviteAgent === brand.id
                        ? "border-[var(--k-accent)] bg-[var(--k-accent-soft)] text-[var(--k-text)]"
                        : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]"
                    }`}
                  >
                    <AgentLogo id={brand.id} size={14} />
                    {brand.name}
                  </button>
                ))}
              </div>
            </>
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={
                issuingSecret ||
                (inviteAuthMode === "template" ? !activeTemplate : !inviteEmployeeId)
              }
              onClick={() => void handleIssueCredential()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              <KeyRound className="h-3.5 w-3.5" />
              {issuingSecret
                ? "Provisioning…"
                : inviteAuthMode === "template"
                  ? "1-Click Connect Bot"
                  : inviteAuthMode === "pat"
                    ? "Issue Scoped Bot PAT"
                    : "Issue One-Time Join Code"}
            </button>
            {issuedSecret && (
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(inviteSnippet);
                  setCopiedInvite(true);
                  window.setTimeout(() => setCopiedInvite(false), 1800);
                }}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 text-[12px] font-medium text-[var(--k-text)]"
              >
                {copiedInvite ? (
                  <Check className="h-3.5 w-3.5 text-[var(--k-success)]" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copiedInvite ? "Copied" : "Copy config"}
              </button>
            )}
          </div>

          {joinError && (
            <div
              role="alert"
              className="rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
            >
              {joinError}
            </div>
          )}

          {issuedSecret && inviteAuthMode === "pat" && AGENT_BRANDS[inviteAgent].configPath && (
            <div className="text-[11.5px] text-[var(--k-text-muted)]">
              Save to{" "}
              <code
                translate="no"
                className="notranslate font-mono text-[11.5px] text-[var(--k-text)]"
              >
                {AGENT_BRANDS[inviteAgent].configPath}
              </code>
            </div>
          )}

          {(!joinError || issuedSecret || quickConnectResult) && (
            <pre
              translate="no"
              data-testid="invite-snippet-pre"
              className="notranslate max-h-56 overflow-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 font-mono text-[11.5px] leading-5 text-[var(--k-text)]"
            >
              <code translate="no" className="notranslate">
                {inviteSnippet}
              </code>
            </pre>
          )}

          {issuedSecret &&
            inviteAuthMode === "joincode" &&
            AGENT_BRANDS[inviteAgent].configFormat === "json" && (
              <div
                data-testid="joincode-next-step"
                className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12px] text-[var(--k-text-secondary)]"
              >
                {AGENT_BRANDS[inviteAgent].configPath && (
                  <span>
                    Save to{" "}
                    <code
                      translate="no"
                      className="notranslate font-mono text-[11.5px] text-[var(--k-text)]"
                    >
                      {AGENT_BRANDS[inviteAgent].configPath}
                    </code>
                    , then ask the agent:{" "}
                  </span>
                )}
                <code
                  translate="no"
                  className="notranslate font-mono text-[11.5px] text-[var(--k-accent)]"
                >
                  {formatMcpJoinInstruction(issuedSecret)}
                </code>
              </div>
            )}
        </div>
      </Modal>

      <ConfirmDialog
        open={confirmEmergencyStop}
        tone="danger"
        title="Trigger emergency stop?"
        description={`Pause #${detail.room.name} and halt active agent execution and messaging until an operator resumes the room.`}
        confirmLabel="Pause room"
        busy={pauseBusy}
        onCancel={() => setConfirmEmergencyStop(false)}
        onConfirm={async () => {
          try {
            await handleRoomControl("pause");
          } finally {
            setConfirmEmergencyStop(false);
          }
        }}
      />
    </div>
  );
}
