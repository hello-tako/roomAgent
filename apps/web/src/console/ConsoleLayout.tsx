import {
  Bell,
  Brain,
  Briefcase,
  ChevronDown,
  ChevronRight,
  Compass,
  ExternalLink,
  FileCheck2,
  FileText,
  GitBranch,
  GitPullRequest,
  Hash,
  History,
  Keyboard,
  LayoutDashboard,
  LayoutList,
  LogOut,
  Menu,
  Moon,
  Package,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
  Rocket,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Store,
  Sun,
  X,
} from "lucide-react";
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type FormEvent,
  type ReactNode,
} from "react";
import { Link, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
  createRoom,
  getSession,
  listNotifications,
  listRooms,
  logout,
  markAllNotificationsRead,
  onUnauthorized,
  subscribeSession,
  switchWorkspaceSession,
  type ConsoleNotification,
  type RoomSummary,
  type SessionUser,
  type WorkspaceSummary,
} from "../api/kumiro";
import { readW6Text } from "../api/w6";
import { KumiroLogoMark, KumiroWordmark } from "../shared/brand";
import {
  BRAND_URLS,
  CONSOLE_URL,
  isW4GalleryEnabled,
  isW4PacksEnabled,
  isW5IntegrationsEnabled,
  isW5MarketplaceEnabled,
  isW6ConsoleV2Enabled,
  isW6PackOnboardingEnabled,
  isW6PwaPushEnabled,
  isW7BillingV2Enabled,
  isW7EnterpriseEnabled,
  isW7ReferralsEnabled,
  isW7TeamRbacV2Enabled,
} from "../shared/constants";
import { LanguageSwitcher, useI18n } from "../shared/i18n";
import {
  CloudWorktreeIcon,
  ConvergenceRoomIcon,
  CrdtLiveStageIcon,
  FinOpsBreakerIcon,
  MerkleAuditIcon,
  OrchestratorNodeIcon,
  ProtocolMcpIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { PageTransition } from "../shared/motion/PageTransition";
import { registerKumiroServiceWorker } from "../shared/pwa";
import "../shared/task-board.css";
import { ThemeToggle, useSafeTheme } from "../shared/theme";
import { Badge, KeyboardShortcutsModal, Modal, SkeletonRows, useToast } from "../shared/ui";
import { toggleStoredRoomMode } from "./room-mode";

export interface ConsoleContextValue {
  orgId: string;
  user: SessionUser;
  activeWorkspace: WorkspaceSummary;
  workspaces: WorkspaceSummary[];
  rooms: RoomSummary[];
  refreshRooms: () => Promise<void>;
  switchWorkspace: (workspaceId: string) => void;
  openNewRoomModal: () => void;
}

const ConsoleContext = createContext<ConsoleContextValue | null>(null);

export function useConsole(): ConsoleContextValue {
  const ctx = useContext(ConsoleContext);
  if (!ctx) throw new Error("useConsole must be used inside ConsoleLayout");
  return ctx;
}

function deriveUserInitials(displayName?: string | null): string {
  const trimmed = (displayName ?? "").trim();
  if (!trimmed) return "KM";
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = Array.from(parts[0]!)[0] ?? "";
    const last = Array.from(parts[parts.length - 1]!)[0] ?? "";
    const pair = `${first}${last}`.toUpperCase();
    if (pair) return pair;
  }
  return Array.from(trimmed).slice(0, 2).join("").toUpperCase() || "KM";
}

type NavIconComponent = ComponentType<{ className?: string; size?: number }>;

interface NavItemDef {
  label: string;
  to: string;
  matchPrefix: string;
  icon: NavIconComponent;
}

interface NavHubDef {
  id: string;
  title: string;
  items: NavItemDef[];
  secondaryItems?: NavItemDef[];
  secondaryLabel?: string;
  includeRoomsTree?: boolean;
}

const SIDEBAR_COLLAPSE_KEY = "kumiro:sidebar-subgroups";

function readCollapsedGroups(): Record<string, boolean> {
  try {
    const raw =
      typeof window !== "undefined" ? window.localStorage?.getItem(SIDEBAR_COLLAPSE_KEY) : null;
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

export function ConsoleLayout({ children }: { children?: ReactNode }) {
  const { t, locale } = useI18n();
  const { theme, toggleTheme } = useSafeTheme();
  const w6 = readW6Text(t);
  const { pushToast } = useToast();
  const location = useLocation();
  const navigate = useNavigate();

  const [booting, setBooting] = useState(true);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [orgId, setOrgId] = useState<string>("");
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [notifications, setNotifications] = useState<ConsoleNotification[]>([]);

  const [collapsed, setCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [asyncHits, setAsyncHits] = useState<
    Array<{
      id: string;
      label: string;
      subtitle?: string;
      group: string;
      to: string;
      shortcut?: string;
    }>
  >([]);
  const [searchingAsync, setSearchingAsync] = useState(false);
  const searchSeqRef = useRef(0);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(() =>
    readCollapsedGroups(),
  );
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [newRoomOpen, setNewRoomOpen] = useState(false);
  const [newRoomName, setNewRoomName] = useState("");
  const [creatingRoom, setCreatingRoom] = useState(false);

  useEffect(() => {
    if (!isW6PwaPushEnabled()) return;
    void registerKumiroServiceWorker();
  }, []);

  const syncSession = useCallback(async () => {
    const s = await getSession();
    if (!s) {
      const nextParam = encodeURIComponent(location.pathname + location.search);
      void navigate(`${CONSOLE_URL}/login?next=${nextParam}`, { replace: true });
      return;
    }
    setUser(s.user);
    setWorkspaces(s.workspaces);
    setOrgId(s.activeWorkspaceId);
    setBooting(false);
  }, [location.pathname, location.search, navigate]);

  useEffect(() => {
    void syncSession();
    const unsubSession = subscribeSession(() => {
      void syncSession();
    });
    const unsubUnauth = onUnauthorized(() => {
      const nextParam = encodeURIComponent(location.pathname + location.search);
      void navigate(`${CONSOLE_URL}/login?reason=expired&next=${nextParam}`, { replace: true });
    });
    return () => {
      unsubSession();
      unsubUnauth();
    };
  }, [location.pathname, location.search, navigate, syncSession]);

  const refreshRooms = useCallback(async () => {
    if (!orgId) return;
    try {
      const [roomRes, notifRes] = await Promise.all([listRooms(orgId), listNotifications(orgId)]);
      setRooms(Array.isArray(roomRes.items) ? roomRes.items : []);
      setNotifications(Array.isArray(notifRes) ? notifRes : []);
    } catch {
      // handled by unauthorized listener or inline UI
    }
  }, [orgId]);

  useEffect(() => {
    if (!orgId) return;
    void refreshRooms();
  }, [orgId, refreshRooms]);

  useEffect(() => {
    setMobileMenuOpen(false);
    setWsMenuOpen(false);
    setNotifOpen(false);
    setUserMenuOpen(false);
  }, [location.pathname]);

  // Global keyboard shortcuts: Cmd/Ctrl+K, ?
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      const editing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (!editing && e.key === "?") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const switchWorkspace = useCallback(
    (workspaceId: string) => {
      if (!workspaceId || workspaceId === orgId) {
        setWsMenuOpen(false);
        return;
      }
      setWsMenuOpen(false);
      void switchWorkspaceSession(workspaceId)
        .then(({ workspaceId: nextOrgId }) => {
          setOrgId(nextOrgId);
          pushToast({ tone: "success", title: "Switched workspace" });
          void navigate(`${CONSOLE_URL}/overview`);
        })
        .catch((err: unknown) => {
          pushToast({
            tone: "error",
            title: "Could not switch workspace",
            description: err instanceof Error ? err.message : "Please try again.",
          });
        });
    },
    [navigate, orgId, pushToast],
  );

  const handleCreateRoom = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !newRoomName.trim() || creatingRoom) return;
    setCreatingRoom(true);
    try {
      const created = await createRoom(orgId, newRoomName.trim());
      setNewRoomName("");
      setNewRoomOpen(false);
      await refreshRooms();
      pushToast({ tone: "success", title: `Created #${created.name}` });
      void navigate(`${CONSOLE_URL}/rooms/${created.id}`);
    } catch (err: unknown) {
      pushToast({
        tone: "error",
        title: "Could not create room",
        description: err instanceof Error ? err.message : "Please try again.",
      });
    } finally {
      setCreatingRoom(false);
    }
  };

  const handleSignOut = async () => {
    await logout();
    pushToast({ tone: "info", title: "Signed out" });
    void navigate(`${CONSOLE_URL}/login`, { replace: true });
  };

  const activeWorkspace = useMemo(
    () =>
      workspaces.find((w) => w.id === orgId) ??
      workspaces[0] ?? {
        id: orgId,
        name: "Workspace",
        slug: "workspace",
        status: "active",
        role: "owner" as const,
      },
    [orgId, workspaces],
  );

  const unreadCount = notifications.filter((n) => !n.read).length;
  const userInitials = useMemo(() => deriveUserInitials(user?.display_name), [user?.display_name]);

  const w4PacksEnabled = isW4GalleryEnabled() || isW4PacksEnabled();
  const w5IntegrationsEnabled = isW5IntegrationsEnabled();
  const w5MarketplaceEnabled = isW5MarketplaceEnabled();
  const w6ConsoleV2Enabled = isW6ConsoleV2Enabled();
  const w6PackOnboardingEnabled = isW6PackOnboardingEnabled();
  const w7CommercialEnabled =
    isW7BillingV2Enabled() ||
    isW7TeamRbacV2Enabled() ||
    isW7EnterpriseEnabled() ||
    isW7ReferralsEnabled();

  const firstRoomHref = rooms[0] ? `${CONSOLE_URL}/rooms/${rooms[0].id}` : `${CONSOLE_URL}/rooms`;

  const activeRoomIdFromPath = useMemo(() => {
    const m = /\/rooms\/([^/?#]+)/.exec(location.pathname);
    return m?.[1] || rooms[0]?.id || "";
  }, [location.pathname, rooms]);

  const toggleSidebarGroup = useCallback((groupKey: string) => {
    setCollapsedGroups((prev) => {
      const next = { ...prev, [groupKey]: !prev[groupKey] };
      try {
        window.localStorage?.setItem(SIDEBAR_COLLAPSE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  // Debounced async cross-room Omni-Bar v2 search (Tasks, Artifacts/Docs, Memory FTS5, KG v2, Agents)
  useEffect(() => {
    if (!paletteOpen || !orgId) {
      setAsyncHits([]);
      setSearchingAsync(false);
      return;
    }
    const q = paletteQuery.trim();
    if (q.length < 2) {
      setAsyncHits([]);
      setSearchingAsync(false);
      return;
    }
    const seq = ++searchSeqRef.current;
    setSearchingAsync(true);
    const timer = window.setTimeout(() => {
      void import("./OmniBarSearch")
        .then((mod) =>
          mod.searchConsoleAcrossRooms({
            orgId,
            activeRoomId: activeRoomIdFromPath,
            query: q,
          }),
        )
        .then((hits) => {
          if (seq === searchSeqRef.current) {
            setAsyncHits(hits);
            setSearchingAsync(false);
          }
        })
        .catch(() => {
          if (seq === searchSeqRef.current) {
            setAsyncHits([]);
            setSearchingAsync(false);
          }
        });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [activeRoomIdFromPath, orgId, paletteOpen, paletteQuery]);

  // 5 Compact Core Hubs for V10 Hyperion Optical Rail
  const navHubs = useMemo<NavHubDef[]>(() => {
    const inboxItems: NavItemDef[] = [
      {
        label: { en: "Overview", vi: "Tổng quan", ja: "概要" }[locale],
        to: `${CONSOLE_URL}/overview`,
        matchPrefix: `${CONSOLE_URL}/overview`,
        icon: LayoutDashboard,
      },
      {
        label: t.console.nav.approvals,
        to: `${CONSOLE_URL}/approvals`,
        matchPrefix: `${CONSOLE_URL}/approvals`,
        icon: ZeroTrustHitlIcon,
      },
    ];

    const inboxSecondary: NavItemDef[] = [
      ...(w6ConsoleV2Enabled
        ? [
            {
              label: w6.nav.hub,
              to: `${CONSOLE_URL}/hub`,
              matchPrefix: `${CONSOLE_URL}/hub`,
              icon: Compass,
            },
          ]
        : []),
      ...(w6PackOnboardingEnabled
        ? [
            {
              label: w6.nav.onboardingV2,
              to: `${CONSOLE_URL}/onboarding-v2`,
              matchPrefix: `${CONSOLE_URL}/onboarding-v2`,
              icon: Rocket,
            },
          ]
        : []),
    ];

    const roomsItems: NavItemDef[] = [
      {
        label: t.console.nav.rooms,
        to: firstRoomHref,
        matchPrefix: `${CONSOLE_URL}/rooms`,
        icon: ConvergenceRoomIcon,
      },
      {
        label: { en: "Collab", vi: "Cộng tác", ja: "コラボ" }[locale],
        to: `${CONSOLE_URL}/collab`,
        matchPrefix: `${CONSOLE_URL}/collab`,
        icon: CrdtLiveStageIcon,
      },
    ];

    const agentsItems: NavItemDef[] = [
      {
        label: t.console.nav.agents,
        to: `${CONSOLE_URL}/agents`,
        matchPrefix: `${CONSOLE_URL}/agents`,
        icon: OrchestratorNodeIcon,
      },
      {
        label: { en: "Runtime", vi: "Runtime", ja: "ランタイム" }[locale],
        to: `${CONSOLE_URL}/runtime`,
        matchPrefix: `${CONSOLE_URL}/runtime`,
        icon: CloudWorktreeIcon,
      },
      ...(w5IntegrationsEnabled
        ? [
            {
              label: t.w5.navIntegrations,
              to: `${CONSOLE_URL}/integrations`,
              matchPrefix: `${CONSOLE_URL}/integrations`,
              icon: ProtocolMcpIcon,
            },
          ]
        : []),
    ];

    const packsItems: NavItemDef[] = [
      ...(w4PacksEnabled
        ? [
            {
              label: t.w4.navPacks,
              to: `${CONSOLE_URL}/packs`,
              matchPrefix: `${CONSOLE_URL}/packs`,
              icon: Package,
            },
          ]
        : []),
      ...(w5MarketplaceEnabled
        ? [
            {
              label: t.w5.navMarketplace,
              to: `${CONSOLE_URL}/marketplace`,
              matchPrefix: `${CONSOLE_URL}/marketplace`,
              icon: Store,
            },
          ]
        : []),
      {
        label: { en: "Replay Studio", vi: "Replay Studio", ja: "リプレイ" }[locale],
        to: `${CONSOLE_URL}/replays/architecture-preview`,
        matchPrefix: `${CONSOLE_URL}/replays`,
        icon: Play,
      },
    ];

    const workspacePrimary: NavItemDef[] = [
      {
        label: t.console.nav.tasks,
        to: `${CONSOLE_URL}/tasks`,
        matchPrefix: `${CONSOLE_URL}/tasks`,
        icon: LayoutList,
      },
      {
        label: t.console.nav.prs,
        to: `${CONSOLE_URL}/prs`,
        matchPrefix: `${CONSOLE_URL}/prs`,
        icon: GitPullRequest,
      },
      {
        label: {
          en: "Zero-Trust & Compliance",
          vi: "Bảo mật & Tuân thủ",
          ja: "ゼロトラスト & 準拠",
        }[locale],
        to: `${CONSOLE_URL}/v9-control`,
        matchPrefix: `${CONSOLE_URL}/v9-control`,
        icon: ShieldCheck,
      },
    ];

    const workspaceSecondary: NavItemDef[] = [
      {
        label: t.console.nav.audit,
        to: `${CONSOLE_URL}/audit`,
        matchPrefix: `${CONSOLE_URL}/audit`,
        icon: MerkleAuditIcon,
      },
      {
        label: t.console.nav.billing,
        to: `${CONSOLE_URL}/billing`,
        matchPrefix: `${CONSOLE_URL}/billing`,
        icon: FinOpsBreakerIcon,
      },
      ...(w7CommercialEnabled
        ? [
            {
              label: t.w7.navCommercial,
              to: `${CONSOLE_URL}/commercial`,
              matchPrefix: `${CONSOLE_URL}/commercial`,
              icon: Briefcase,
            },
          ]
        : []),
      {
        label: t.console.nav.settings,
        to: `${CONSOLE_URL}/settings`,
        matchPrefix: `${CONSOLE_URL}/settings`,
        icon: Settings,
      },
      ...(w6ConsoleV2Enabled
        ? [
            {
              label: w6.nav.designSystem,
              to: `${CONSOLE_URL}/design-system`,
              matchPrefix: `${CONSOLE_URL}/design-system`,
              icon: Palette,
            },
          ]
        : []),
    ];

    const hubCopy =
      locale === "vi"
        ? {
            inbox: "Hộp thư",
            rooms: `${t.console.nav.rooms} + Cây trực tiếp`,
            agents: "Agent & Giao thức",
            packs: "Gói ngành & Studio",
            workspace: "Quản trị & Không gian",
            moreWorkspace: "Kiểm toán, Thanh toán & Cài đặt",
            moreInbox: "Hub & Khởi tạo nhanh",
          }
        : locale === "ja"
          ? {
              inbox: "受信箱",
              rooms: `${t.console.nav.rooms} + ライブツリー`,
              agents: "エージェント & プロトコル",
              packs: "パック & スタジオ",
              workspace: "ワークスペース & ガバナンス",
              moreWorkspace: "監査・請求・設定",
              moreInbox: "ハブ & クイック設定",
            }
          : {
              inbox: "Inbox",
              rooms: "Rooms + Live Tree",
              agents: "Agents & Protocols",
              packs: "Packs & Studio",
              workspace: "Workspace & Governance",
              moreWorkspace: "Audit, Billing & Settings",
              moreInbox: "Hub & Quick Setup",
            };

    return [
      {
        id: "inbox",
        title: hubCopy.inbox,
        items: inboxItems,
        secondaryItems: inboxSecondary,
        secondaryLabel: hubCopy.moreInbox,
      },
      { id: "rooms", title: hubCopy.rooms, items: roomsItems, includeRoomsTree: true },
      { id: "agents", title: hubCopy.agents, items: agentsItems },
      { id: "packs", title: hubCopy.packs, items: packsItems },
      {
        id: "workspace",
        title: hubCopy.workspace,
        items: workspacePrimary,
        secondaryItems: workspaceSecondary,
        secondaryLabel: hubCopy.moreWorkspace,
      },
    ];
  }, [
    firstRoomHref,
    locale,
    t.console.nav.agents,
    t.console.nav.approvals,
    t.console.nav.audit,
    t.console.nav.billing,
    t.console.nav.prs,
    t.console.nav.rooms,
    t.console.nav.settings,
    t.console.nav.tasks,
    t.w4.navPacks,
    t.w5.navIntegrations,
    t.w5.navMarketplace,
    t.w7.navCommercial,
    w4PacksEnabled,
    w5IntegrationsEnabled,
    w5MarketplaceEnabled,
    w6.nav.designSystem,
    w6.nav.hub,
    w6.nav.onboardingV2,
    w6ConsoleV2Enabled,
    w6PackOnboardingEnabled,
    w7CommercialEnabled,
  ]);

  const flatNavItems = useMemo(
    () => navHubs.flatMap((hub) => [...hub.items, ...(hub.secondaryItems ?? [])]),
    [navHubs],
  );

  const mobileBottomHubs = useMemo(() => {
    const mCopy =
      locale === "vi"
        ? { inbox: "Hộp thư", packs: "Gói ngành", market: "Chợ", workspace: "Không gian" }
        : locale === "ja"
          ? { inbox: "受信箱", packs: "パック", market: "市場", workspace: "設定" }
          : { inbox: "Inbox", packs: "Packs", market: "Market", workspace: "Workspace" };
    const fourthHub = w4PacksEnabled
      ? {
          id: "packs",
          label: mCopy.packs,
          to: `${CONSOLE_URL}/packs`,
          matchPrefixes: [`${CONSOLE_URL}/packs`, `${CONSOLE_URL}/marketplace`],
          icon: Package as NavIconComponent,
        }
      : w5MarketplaceEnabled
        ? {
            id: "market",
            label: mCopy.market,
            to: `${CONSOLE_URL}/marketplace`,
            matchPrefixes: [`${CONSOLE_URL}/marketplace`],
            icon: Store as NavIconComponent,
          }
        : {
            id: "tasks",
            label: t.console.nav.tasks,
            to: `${CONSOLE_URL}/tasks`,
            matchPrefixes: [`${CONSOLE_URL}/tasks`, `${CONSOLE_URL}/prs`],
            icon: LayoutList as NavIconComponent,
          };

    const fifthHub =
      w4PacksEnabled || w5MarketplaceEnabled
        ? {
            id: "workspace",
            label: mCopy.workspace,
            to: `${CONSOLE_URL}/settings`,
            matchPrefixes: [
              `${CONSOLE_URL}/tasks`,
              `${CONSOLE_URL}/prs`,
              `${CONSOLE_URL}/audit`,
              `${CONSOLE_URL}/v9-control`,
              `${CONSOLE_URL}/replays`,
              `${CONSOLE_URL}/billing`,
              `${CONSOLE_URL}/commercial`,
              `${CONSOLE_URL}/settings`,
              `${CONSOLE_URL}/design-system`,
            ],
            icon: Settings as NavIconComponent,
          }
        : {
            id: "workspace",
            label: mCopy.workspace,
            to: `${CONSOLE_URL}/settings`,
            matchPrefixes: [
              `${CONSOLE_URL}/audit`,
              `${CONSOLE_URL}/v9-control`,
              `${CONSOLE_URL}/replays`,
              `${CONSOLE_URL}/billing`,
              `${CONSOLE_URL}/commercial`,
              `${CONSOLE_URL}/settings`,
              `${CONSOLE_URL}/design-system`,
            ],
            icon: Settings as NavIconComponent,
          };

    return [
      {
        id: "inbox",
        label: mCopy.inbox,
        to: `${CONSOLE_URL}/overview`,
        matchPrefixes: [
          `${CONSOLE_URL}/overview`,
          `${CONSOLE_URL}/approvals`,
          `${CONSOLE_URL}/hub`,
          `${CONSOLE_URL}/onboarding`,
        ],
        icon: LayoutDashboard as NavIconComponent,
      },
      {
        id: "rooms",
        label: t.console.nav.rooms,
        to: firstRoomHref,
        matchPrefixes: [`${CONSOLE_URL}/rooms`, `${CONSOLE_URL}/collab`],
        icon: ConvergenceRoomIcon as NavIconComponent,
      },
      {
        id: "agents",
        label: t.console.nav.agents,
        to: `${CONSOLE_URL}/agents`,
        matchPrefixes: [
          `${CONSOLE_URL}/agents`,
          `${CONSOLE_URL}/runtime`,
          `${CONSOLE_URL}/integrations`,
        ],
        icon: OrchestratorNodeIcon as NavIconComponent,
      },
      fourthHub,
      fifthHub,
    ];
  }, [
    firstRoomHref,
    locale,
    t.console.nav.agents,
    t.console.nav.rooms,
    t.console.nav.tasks,
    w4PacksEnabled,
    w5MarketplaceEnabled,
  ]);

  const paletteItems = useMemo(() => {
    const targetRoomBase = activeRoomIdFromPath
      ? `${CONSOLE_URL}/rooms/${activeRoomIdFromPath}`
      : firstRoomHref;

    const base: Array<{
      id: string;
      label: string;
      subtitle?: string;
      keywords?: string;
      group: string;
      to: string;
      shortcut?: string;
      icon: NavIconComponent;
      action?: () => void;
    }> = [
      ...rooms.map((r) => {
        const slug = (r as RoomSummary & { slug?: string }).slug;
        return {
          id: r.id,
          label: `#${r.name}`,
          keywords: [r.name, slug, r.id].filter(Boolean).join(" "),
          group: "Rooms",
          to: `${CONSOLE_URL}/rooms/${r.id}`,
          icon: ConvergenceRoomIcon as NavIconComponent,
        };
      }),
      {
        id: "open-control-tab",
        label: "Open V9/V10 Control Tab",
        subtitle: "Passkeys, ABAC, FinOps, OTel, Compliance & Watchdog",
        keywords: "v9 v10 control center compliance siem watchdog passkey abac finops otel",
        group: "Quick Actions",
        to: `${CONSOLE_URL}/v9-control`,
        shortcut: "G C",
        icon: ShieldCheck as NavIconComponent,
      },
      {
        id: "launch-swarm-run",
        label: "Launch Swarm Run",
        subtitle: "5-stage multi-agent fan-out, debate & rubric gate",
        keywords: "swarm run dag orchestrator fan_out debate synthesize",
        group: "Quick Actions",
        to: `${targetRoomBase}?stage=swarm`,
        shortcut: "S W",
        icon: GitBranch as NavIconComponent,
      },
      {
        id: "create-checkpoint",
        label: "Create Time-Travel Checkpoint",
        subtitle: "Atomic CoW snapshot & speculative branch room",
        keywords: "time travel checkpoint snapshot branch diff merge",
        group: "Quick Actions",
        to: `${targetRoomBase}?stage=timetravel`,
        shortcut: "T T",
        icon: History as NavIconComponent,
      },
      {
        id: "simulate-abac",
        label: "Simulate ABAC",
        subtitle: "10,000-event policy blast-radius dry-run",
        keywords: "simulate abac policy firewall blast radius shadow enforce",
        group: "Quick Actions",
        to: `${CONSOLE_URL}/v9-control?tab=abac`,
        shortcut: "A B",
        icon: ZeroTrustHitlIcon as NavIconComponent,
      },
      {
        id: "run-rubric-eval",
        label: "Run Rubric Eval",
        subtitle: "Evaluate room diff against deterministic quality threshold",
        keywords: "rubric eval judge score threshold gate",
        group: "Quick Actions",
        to: `${targetRoomBase}?stage=live`,
        shortcut: "E V",
        icon: Sparkles as NavIconComponent,
      },
      {
        id: "export-compliance-bundle",
        label: "Export Compliance Bundle",
        subtitle: "Ed25519 + RFC 8785 JCS + Merkle (EU AI Act / SOC 2 / ISO-42001)",
        keywords: "export compliance bundle eu ai act soc2 iso 42001 ed25519 siem ocsf watchdog",
        group: "Quick Actions",
        to: `${CONSOLE_URL}/v9-control?tab=compliance`,
        shortcut: "C M",
        icon: FileCheck2 as NavIconComponent,
      },
      {
        id: "publish-public-replay",
        label: "Publish Public Replay",
        subtitle: "Create DLP-scrubbed verifiable room replay link",
        keywords: "publish public replay share dlp merkle fork",
        group: "Quick Actions",
        to: `${targetRoomBase}?stage=live`,
        shortcut: "R P",
        icon: Play as NavIconComponent,
      },
      {
        id: "toggle-room-mode",
        label: "Toggle Focus / Operator Mode",
        keywords: "focus operator mode telemetry seq sha256 room alt shift o",
        group: "Quick Actions",
        to: "",
        shortcut: "Alt+Shift+O",
        icon: SlidersHorizontal as NavIconComponent,
        action: () => {
          const next = toggleStoredRoomMode();
          pushToast({
            tone: "info",
            title: next === "operator" ? "Operator Mode active" : "Focus Mode active",
          });
        },
      },
      {
        id: "toggle-theme",
        label:
          theme === "dark"
            ? `Switch Theme (${t.console.themeLight})`
            : `Switch Theme (${t.console.themeDark})`,
        keywords: "switch theme toggle dark light appearance mode obsidian alabaster color scheme",
        group: "Quick Actions",
        to: "",
        shortcut: "Alt+Shift+T",
        icon: (theme === "dark" ? Sun : Moon) as NavIconComponent,
        action: () => toggleTheme(),
      },
      {
        id: "new-room",
        label: "Create New Room",
        keywords: "new room create channel",
        group: "Quick Actions",
        to: "",
        shortcut: "N R",
        icon: Plus as NavIconComponent,
        action: () => setNewRoomOpen(true),
      },
      ...flatNavItems.map((n) => ({
        id: n.to,
        label: n.label,
        keywords:
          n.matchPrefix === `${CONSOLE_URL}/v9-control`
            ? `${n.matchPrefix} passkey webauthn abac policy simulator finops kms otel trace flamegraph figma compliance siem watchdog`
            : n.matchPrefix,
        group: "Navigation",
        to: n.to,
        icon: n.icon,
      })),
      {
        id: "landing",
        label: "View Landing Page",
        keywords: "marketing home landing",
        group: "Marketing",
        to: "",
        icon: ExternalLink as NavIconComponent,
        action: () => window.location.assign(BRAND_URLS.SITE_URL || "/"),
      },
    ];
    const q = paletteQuery.trim().toLowerCase();
    const filteredLocal = q
      ? base.filter(
          (b) =>
            b.label.toLowerCase().includes(q) ||
            b.group.toLowerCase().includes(q) ||
            Boolean(b.subtitle && b.subtitle.toLowerCase().includes(q)) ||
            Boolean(b.keywords && b.keywords.toLowerCase().includes(q)),
        )
      : base;

    const iconForGroup = (grp: string): NavIconComponent => {
      if (grp === "Tasks") return LayoutList as NavIconComponent;
      if (grp === "Artifacts & Docs") return FileText as NavIconComponent;
      if (grp === "Memory & KG") return Brain as NavIconComponent;
      return OrchestratorNodeIcon as NavIconComponent;
    };

    const mappedAsync: typeof base = q
      ? asyncHits.map((hit) => ({
          id: hit.id,
          label: hit.label,
          subtitle: hit.subtitle,
          group: hit.group,
          to: hit.to,
          shortcut: hit.shortcut,
          icon: iconForGroup(hit.group),
        }))
      : [];

    return [...filteredLocal, ...mappedAsync];
  }, [
    activeRoomIdFromPath,
    asyncHits,
    firstRoomHref,
    flatNavItems,
    paletteQuery,
    pushToast,
    rooms,
    t.console.themeDark,
    t.console.themeLight,
    theme,
    toggleTheme,
  ]);

  const activatePaletteItem = useCallback(
    (item: (typeof paletteItems)[number] | undefined) => {
      if (!item) return;
      setPaletteOpen(false);
      setPaletteQuery("");
      setPaletteIndex(0);
      if (item.action) {
        item.action();
      } else if (item.to) {
        void navigate(item.to);
      }
    },
    [navigate],
  );

  const ctxValue = useMemo<ConsoleContextValue | null>(
    () =>
      user
        ? {
            orgId,
            user,
            activeWorkspace,
            workspaces,
            rooms,
            refreshRooms,
            switchWorkspace,
            openNewRoomModal: () => setNewRoomOpen(true),
          }
        : null,
    [activeWorkspace, orgId, refreshRooms, rooms, switchWorkspace, user, workspaces],
  );

  if (booting || !ctxValue) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--k-bg)] p-6">
        <div className="w-full max-w-md space-y-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6 shadow-[var(--k-shadow-card)]">
          <KumiroWordmark size={26} />
          <SkeletonRows rows={4} />
        </div>
      </div>
    );
  }

  const renderSidebar = (inDrawer: boolean) => {
    const isNarrow = !inDrawer && collapsed;
    return (
      <div className="flex h-full flex-col">
        <div className="flex h-[52px] items-center justify-between border-b border-[var(--k-border)] px-3">
          <Link
            to={CONSOLE_URL}
            aria-label="Kumiro Console Home"
            className={`flex items-center gap-2 overflow-hidden ${isNarrow ? "mx-auto" : ""}`}
          >
            {isNarrow ? <KumiroLogoMark size={26} /> : <KumiroWordmark size={24} />}
          </Link>
          {!inDrawer && (
            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              aria-label="Toggle sidebar width"
              className="hidden rounded-lg p-1.5 text-[var(--k-text-muted)] transition-colors hover:bg-[var(--k-hover)] hover:text-[var(--k-text)] lg:inline-flex"
            >
              {collapsed ? (
                <PanelLeftOpen className="h-4 w-4" />
              ) : (
                <PanelLeftClose className="h-4 w-4" />
              )}
            </button>
          )}
        </div>

        <nav
          aria-label={inDrawer ? "Mobile drawer navigation" : "Primary navigation"}
          className="flex-1 space-y-3 overflow-y-auto px-2 py-2.5"
        >
          {navHubs.map((hub, hubIndex) => {
            const hubCollapsed = Boolean(collapsedGroups[`hub:${hub.id}`]);
            const subCollapsed = Boolean(collapsedGroups[`sub:${hub.id}`]);
            const secondaryItems = hub.secondaryItems ?? [];
            const renderNavLink = (item: NavItemDef) => {
              const Icon = item.icon;
              const active =
                location.pathname === item.to || location.pathname.startsWith(item.matchPrefix);
              return (
                <Link
                  key={item.matchPrefix}
                  to={item.to}
                  title={isNarrow ? item.label : undefined}
                  aria-label={isNarrow ? item.label : undefined}
                  className={`group relative flex min-h-[38px] items-center gap-2.5 rounded-[10px] text-[12.5px] font-medium transition-colors lg:min-h-[32px] ${
                    isNarrow ? "justify-center px-0 py-1.5" : "px-2.5 py-1.5"
                  } ${
                    active
                      ? "bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)] ring-1 ring-[var(--k-border)]"
                      : "text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                  }`}
                >
                  {active && !isNarrow && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-y-1.5 left-0 w-[2.5px] rounded-full bg-[var(--k-accent)]"
                    />
                  )}
                  <Icon className="h-4 w-4 shrink-0" />
                  {!isNarrow && <span className="truncate">{item.label}</span>}
                </Link>
              );
            };

            return (
              <div
                key={hub.id}
                data-testid={`nav-hub-${hub.id}`}
                className={
                  hubIndex > 0 && isNarrow
                    ? "border-t border-[var(--k-border)] pt-2.5"
                    : hubIndex > 0
                      ? "pt-0.5"
                      : ""
                }
              >
                {!isNarrow && (
                  <button
                    type="button"
                    aria-expanded={!hubCollapsed}
                    onClick={() => toggleSidebarGroup(`hub:${hub.id}`)}
                    className="mb-1 flex w-full items-center justify-between rounded-md px-2 py-0.5 text-left font-mono text-[10px] font-semibold tracking-[0.08em] text-[var(--k-text-muted)] uppercase transition-colors hover:text-[var(--k-text)]"
                  >
                    <span className="truncate">{hub.title}</span>
                    {hubCollapsed ? (
                      <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
                    )}
                  </button>
                )}

                {(!hubCollapsed || isNarrow) && (
                  <>
                    <div className="space-y-0.5">{hub.items.map(renderNavLink)}</div>

                    {secondaryItems.length > 0 && (
                      <div className="mt-1">
                        {!isNarrow && (
                          <button
                            type="button"
                            data-testid={`nav-subgroup-${hub.id}`}
                            aria-expanded={!subCollapsed}
                            onClick={() => toggleSidebarGroup(`sub:${hub.id}`)}
                            className="mb-0.5 flex w-full items-center justify-between rounded-md px-2.5 py-1 font-mono text-[9.5px] font-medium tracking-wider text-[var(--k-text-muted)] uppercase hover:bg-[var(--k-hover)] hover:text-[var(--k-text-secondary)]"
                          >
                            <span className="truncate">{hub.secondaryLabel || "More"}</span>
                            {subCollapsed ? (
                              <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                            ) : (
                              <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
                            )}
                          </button>
                        )}
                        {(!subCollapsed || isNarrow) && (
                          <div className="space-y-0.5">{secondaryItems.map(renderNavLink)}</div>
                        )}
                      </div>
                    )}

                    {hub.includeRoomsTree && !isNarrow && (
                      <div className="mt-1.5 ml-2 border-l border-[var(--k-border)] pl-2.5">
                        <div className="mb-1 flex items-center justify-between pr-1">
                          <span className="font-mono text-[10px] tracking-wider text-[var(--k-text-muted)] uppercase">
                            Live Tree
                          </span>
                          <button
                            type="button"
                            aria-label="Create room"
                            onClick={() => setNewRoomOpen(true)}
                            className="rounded-md p-1 text-[var(--k-text-muted)] transition-colors hover:bg-[var(--k-surface)] hover:text-[var(--k-accent)]"
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        <div className="space-y-0.5">
                          {rooms.length === 0 ? (
                            <div className="px-2 py-1 font-mono text-[11px] text-[var(--k-text-muted)]">
                              No rooms yet
                            </div>
                          ) : (
                            rooms.map((r) => {
                              const active = location.pathname === `${CONSOLE_URL}/rooms/${r.id}`;
                              const isPausedRoom = r.status === "paused";
                              return (
                                <Link
                                  key={r.id}
                                  to={`${CONSOLE_URL}/rooms/${r.id}`}
                                  className={`flex items-center gap-2 rounded-lg px-2 py-1 font-mono text-[12px] transition-colors ${
                                    active
                                      ? "bg-[var(--k-accent-soft)] font-medium text-[var(--k-accent)]"
                                      : "text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                                  }`}
                                >
                                  <span
                                    aria-hidden="true"
                                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                      isPausedRoom
                                        ? "bg-[var(--k-warning)]"
                                        : active
                                          ? "bg-[var(--k-accent)]"
                                          : "bg-[var(--k-success)]"
                                    }`}
                                  />
                                  <span className="truncate">#{r.name}</span>
                                </Link>
                              );
                            })
                          )}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </nav>

        {isNarrow ? (
          <div className="flex justify-center border-t border-[var(--k-border)] p-2">
            <ThemeToggle variant="icon" />
          </div>
        ) : (
          <div className="space-y-1.5 border-t border-[var(--k-border)] p-2.5">
            <ThemeToggle variant="row" />
            <button
              type="button"
              onClick={() => setShortcutsOpen(true)}
              className="flex w-full items-center justify-between rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 text-[12px] font-medium text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
            >
              <span className="flex items-center gap-2">
                <Keyboard className="h-3.5 w-3.5 text-[var(--k-accent)]" />
                Shortcuts
              </span>
              <kbd className="rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--k-text-muted)]">
                ?
              </kbd>
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <ConsoleContext.Provider value={ctxValue}>
      <div
        translate="no"
        className="notranslate v8-console flex min-h-screen overflow-x-clip bg-[var(--k-bg)] text-[var(--k-text)]"
      >
        {/* Desktop Precision Cool Slate Rail */}
        <aside
          className={`hidden shrink-0 border-r border-[var(--k-border)] bg-[var(--k-bg-rail)] transition-[width] duration-150 lg:sticky lg:top-0 lg:block lg:h-screen ${
            collapsed ? "w-[60px]" : "w-[236px]"
          }`}
        >
          {renderSidebar(false)}
        </aside>

        {/* Mobile Drawer */}
        {mobileMenuOpen && (
          <div className="fixed inset-0 z-[70] flex lg:hidden">
            <div
              className="fixed inset-0 bg-[var(--k-backdrop)] backdrop-blur-xs"
              onClick={() => setMobileMenuOpen(false)}
              aria-hidden="true"
            />
            <div className="relative z-10 w-[264px] max-w-[85vw] border-r border-[var(--k-border)] bg-[var(--k-bg-rail)] shadow-[var(--k-shadow-modal)]">
              <button
                type="button"
                aria-label="Close sidebar"
                onClick={() => setMobileMenuOpen(false)}
                className="absolute top-1.5 right-2 z-20 inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              >
                <X className="h-4 w-4" />
              </button>
              {renderSidebar(true)}
            </div>
          </div>
        )}

        {/* Main Column */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Top Bar: sleek 48px on mobile, 52px on desktop */}
          <header className="sticky top-0 z-40 flex h-12 min-w-0 items-center justify-between gap-2 border-b border-[var(--k-border)] bg-[var(--k-header-bg)] px-2.5 backdrop-blur-md sm:px-4 lg:h-[52px]">
            <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                aria-label="Open menu"
                onClick={() => setMobileMenuOpen(true)}
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text)] shadow-[var(--k-shadow-xs)] lg:hidden"
              >
                <Menu className="h-4 w-4" />
              </button>

              {/* Workspace Switcher */}
              <div className="relative min-w-0">
                <button
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={wsMenuOpen}
                  onClick={() => setWsMenuOpen((v) => !v)}
                  className="inline-flex h-9 max-w-full items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 text-[12.5px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] sm:px-3"
                >
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full bg-[var(--k-accent)]"
                  />
                  <span className="max-w-[110px] truncate sm:max-w-[200px]">
                    {activeWorkspace.name}
                  </span>
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--k-text-muted)]" />
                </button>
                {wsMenuOpen && (
                  <div className="absolute top-11 left-0 z-50 w-64 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-2 shadow-[var(--k-shadow-float)]">
                    <div className="px-2.5 py-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                      Workspaces
                    </div>
                    {workspaces.map((ws) => (
                      <button
                        key={ws.id}
                        type="button"
                        onClick={() => switchWorkspace(ws.id)}
                        className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left text-[13px] transition-colors ${
                          ws.id === orgId
                            ? "bg-[var(--k-accent-soft)] font-medium text-[var(--k-accent)]"
                            : "text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                        }`}
                      >
                        <span className="truncate">{ws.name}</span>
                        <span className="font-mono text-[10.5px] uppercase">{ws.role}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Raycast/Linear Omni-Bar Trigger */}
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="hidden h-9 max-w-md flex-1 items-center justify-between rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 text-[12.5px] text-[var(--k-text-muted)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-text-secondary)] md:flex"
            >
              <span className="flex items-center gap-2 truncate">
                <Search className="h-3.5 w-3.5 text-[var(--k-accent)]" />
                {t.console.searchPlaceholder}
              </span>
              <kbd className="rounded-md border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--k-text-muted)]">
                ⌘K
              </kbd>
            </button>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                aria-label="Open command palette"
                onClick={() => setPaletteOpen(true)}
                className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] md:hidden"
              >
                <Search className="h-4 w-4" />
              </button>

              <ThemeToggle compact />

              {/* Notifications Bell */}
              <div className="relative">
                <button
                  type="button"
                  aria-label="Notifications"
                  onClick={() => setNotifOpen((v) => !v)}
                  className="relative inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
                >
                  <Bell className="h-4 w-4" />
                  {unreadCount > 0 && (
                    <span
                      aria-hidden="true"
                      className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-[var(--k-accent)] ring-2 ring-[var(--k-surface)]"
                    />
                  )}
                </button>
                {notifOpen && (
                  <div className="absolute top-11 right-0 z-50 w-80 max-w-[calc(100vw-1.5rem)] rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-float)]">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-[13px] font-semibold text-[var(--k-text)]">
                        Notifications
                      </span>
                      {unreadCount > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            void markAllNotificationsRead(orgId).then(() => refreshRooms());
                          }}
                          className="font-mono text-[11px] text-[var(--k-accent)] hover:underline"
                        >
                          Mark all read
                        </button>
                      )}
                    </div>
                    {notifications.length === 0 ? (
                      <div className="py-6 text-center text-[12.5px] text-[var(--k-text-muted)]">
                        All clear.
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {notifications.map((n) => (
                          <Link
                            key={n.id}
                            to={n.href}
                            className="block rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-2.5 transition-colors hover:border-[var(--k-accent-border)]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[12.5px] font-semibold text-[var(--k-text)]">
                                {n.title}
                              </span>
                              <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                                {n.time}
                              </span>
                            </div>
                            <p className="mt-0.5 text-[12px] text-[var(--k-text-muted)]">
                              {n.body}
                            </p>
                          </Link>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* User Menu */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setUserMenuOpen((v) => !v)}
                  className="inline-flex h-9 items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-2 text-[12.5px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] sm:px-2.5"
                >
                  <span className="sr-only">Account menu for </span>
                  <span
                    aria-hidden="true"
                    className="flex h-6 w-6 items-center justify-center rounded-lg border border-[var(--k-violet-border)]/40 bg-[var(--k-violet-soft)] font-mono text-[11px] font-semibold text-[var(--k-violet)]"
                  >
                    {userInitials}
                  </span>
                  <span className="sr-only sm:not-sr-only sm:inline sm:max-w-[100px] sm:truncate">
                    {user?.display_name ?? "user"}
                  </span>
                </button>
                {userMenuOpen && (
                  <div className="absolute top-11 right-0 z-50 w-64 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-float)]">
                    <div className="border-b border-[var(--k-border)] pb-2.5">
                      <div className="text-[13px] font-semibold text-[var(--k-text)]">
                        {user?.display_name}
                      </div>
                      <div className="font-mono text-[11.5px] text-[var(--k-text-muted)]">
                        {activeWorkspace.name}
                      </div>
                    </div>

                    <div className="my-2.5 flex items-center justify-between">
                      <span className="text-[12px] text-[var(--k-text-muted)]">Language</span>
                      <LanguageSwitcher compact />
                    </div>

                    <div className="mb-2.5 flex items-center justify-between">
                      <span className="text-[12px] text-[var(--k-text-muted)]">
                        {theme === "dark" ? t.console.themeDark : t.console.themeLight}
                      </span>
                      <ThemeToggle compact />
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleSignOut()}
                      className="mt-1 flex w-full items-center gap-2 rounded-xl border-t border-[var(--k-border)] px-2.5 pt-2.5 pb-1.5 text-[13px] font-medium text-[var(--k-danger)] hover:bg-[var(--k-danger-soft)]"
                    >
                      <LogOut className="h-4 w-4" />
                      {t.console.signOut}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </header>

          {/* Route Outlet (safe pb-16 on mobile for 56px Thumb-Zone Bottom Bar) */}
          <main className="v8-console min-w-0 flex-1 pb-16 lg:pb-0">
            <PageTransition>{children ?? <Outlet />}</PageTransition>
          </main>
        </div>

        {/* Mobile 56px Thumb-Zone Bottom Navigation Bar (5 Core Hubs) */}
        <nav
          aria-label="Mobile hub navigation"
          className="fixed inset-x-0 bottom-0 z-40 flex h-14 items-stretch border-t border-[var(--k-border)] bg-[var(--k-surface-glass)] backdrop-blur-md lg:hidden"
        >
          {mobileBottomHubs.map((hub) => {
            const Icon = hub.icon;
            const active = hub.matchPrefixes.some((prefix) => location.pathname.startsWith(prefix));
            return (
              <Link
                key={hub.id}
                to={hub.to}
                className={`relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 text-[10.5px] font-medium transition-colors ${
                  active
                    ? "text-[var(--k-accent)]"
                    : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                }`}
              >
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute top-0 left-1/2 h-[2px] w-8 -translate-x-1/2 rounded-full bg-[var(--k-accent)]"
                  />
                )}
                <Icon className="h-[18px] w-[18px] shrink-0" />
                <span className="max-w-full truncate leading-none">{hub.label}</span>
              </Link>
            );
          })}
        </nav>
      </div>

      {/* Raycast / Linear Omni-Bar Command Palette */}
      <Modal
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        title="Command Palette"
        maxWidth="max-w-xl"
      >
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-accent)]"
          />
          <input
            type="text"
            role="combobox"
            aria-expanded={paletteOpen}
            aria-controls="command-palette-listbox"
            aria-activedescendant={
              paletteItems[paletteIndex]
                ? `palette-opt-${paletteItems[paletteIndex].group}-${paletteItems[paletteIndex].id}`
                : undefined
            }
            autoFocus
            aria-label="Command palette search"
            value={paletteQuery}
            onChange={(e) => {
              setPaletteQuery(e.target.value);
              setPaletteIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setPaletteIndex((idx) =>
                  paletteItems.length ? (idx + 1) % paletteItems.length : 0,
                );
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setPaletteIndex((idx) =>
                  paletteItems.length ? (idx - 1 + paletteItems.length) % paletteItems.length : 0,
                );
              } else if (e.key === "Enter") {
                e.preventDefault();
                activatePaletteItem(paletteItems[paletteIndex] ?? paletteItems[0]);
              }
            }}
            placeholder={t.console.searchPlaceholder}
            className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 pr-3.5 pl-10 text-[14px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
          />
        </div>

        <div
          id="command-palette-listbox"
          role="listbox"
          aria-label="Command palette results"
          className="mt-3 max-h-80 space-y-1 overflow-y-auto pr-0.5"
        >
          {searchingAsync && (
            <div
              role="status"
              className="flex items-center justify-between rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-1.5 font-mono text-[11px] text-[var(--k-text-muted)]"
            >
              <span>Searching rooms, tasks, artifacts, memory FTS5, KG v2 &amp; agents…</span>
            </div>
          )}
          {paletteItems.length === 0 && !searchingAsync ? (
            <div className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-6 text-center text-[13px] text-[var(--k-text-muted)]">
              No matching rooms, tasks, memory nodes, or actions.
            </div>
          ) : (
            paletteItems.map((item, idx) => {
              const selected = idx === paletteIndex;
              const prevGroup = idx > 0 ? paletteItems[idx - 1]?.group : null;
              const showGroupHeader = item.group !== prevGroup;
              const ItemIcon = item.icon;
              return (
                <Fragment key={`${item.group}-${item.id}`}>
                  {showGroupHeader && (
                    <div
                      role="presentation"
                      className={`px-2.5 pt-2 pb-1 font-mono text-[10px] font-semibold tracking-[0.08em] text-[var(--k-text-muted)] uppercase ${
                        idx === 0 ? "pt-0.5" : "mt-1 border-t border-[var(--k-border-subtle)]"
                      }`}
                    >
                      {item.group}
                    </div>
                  )}
                  <button
                    id={`palette-opt-${item.group}-${item.id}`}
                    role="option"
                    aria-selected={selected}
                    type="button"
                    onMouseEnter={() => setPaletteIndex(idx)}
                    onClick={() => activatePaletteItem(item)}
                    className={`flex min-h-[42px] w-full items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-left text-[13px] transition-colors ${
                      selected
                        ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                        : "border-transparent text-[var(--k-text)] hover:bg-[var(--k-hover)]"
                    }`}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2.5">
                      <ItemIcon
                        className={`h-4 w-4 shrink-0 ${
                          selected ? "text-[var(--k-accent)]" : "text-[var(--k-text-muted)]"
                        }`}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{item.label}</span>
                        {item.subtitle && (
                          <span className="block truncate font-mono text-[10.5px] text-[var(--k-text-muted)]">
                            {item.subtitle}
                          </span>
                        )}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {item.shortcut && (
                        <kbd className="rounded-md border border-[var(--k-border)] bg-[var(--k-surface)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)]">
                          {item.shortcut}
                        </kbd>
                      )}
                      <Badge tone={selected ? "accent" : "neutral"}>{item.group}</Badge>
                    </span>
                  </button>
                </Fragment>
              );
            })
          )}
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--k-border-subtle)] pt-2.5 font-mono text-[11px] text-[var(--k-text-muted)]">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 text-[10px]">
                ↑↓
              </kbd>
              Navigate
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 text-[10px]">
                ↵
              </kbd>
              Open
            </span>
          </div>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 text-[10px]">
              Esc
            </kbd>
            Close
          </span>
        </div>
      </Modal>

      {/* New Room Modal */}
      <Modal
        open={newRoomOpen}
        onClose={() => setNewRoomOpen(false)}
        title="Create a new room"
        subtitle="Scope agent conversations, tasks, and file leases to a dedicated room."
        maxWidth="max-w-md"
      >
        <form onSubmit={(e) => void handleCreateRoom(e)} className="space-y-4">
          <div className="relative">
            <Hash
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-accent)]"
            />
            <input
              type="text"
              required
              autoFocus
              aria-label="Room name"
              value={newRoomName}
              onChange={(e) => setNewRoomName(e.target.value)}
              placeholder="e.g. payments-worker"
              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 pr-3.5 pl-10 font-mono text-[14px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setNewRoomOpen(false)}
              className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creatingRoom}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              <ShieldCheck className="h-4 w-4" />
              <span>{creatingRoom ? "Creating…" : "Create room"}</span>
            </button>
          </div>
        </form>
      </Modal>

      <KeyboardShortcutsModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        title={t.console.shortcutsTitle}
      />
    </ConsoleContext.Provider>
  );
}
