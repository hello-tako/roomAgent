import {
  Bell,
  Bot,
  Briefcase,
  CheckSquare,
  ChevronDown,
  Compass,
  Cpu,
  CreditCard,
  GitPullRequest,
  Hash,
  Keyboard,
  Layers,
  LayoutDashboard,
  LayoutList,
  LogOut,
  Menu,
  Moon,
  Package,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Plus,
  Rocket,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  Store,
  Sun,
  X,
} from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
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
import { PageTransition } from "../shared/motion/PageTransition";
import { registerKumiroServiceWorker } from "../shared/pwa";
import "../shared/task-board.css";
import { useTheme } from "../shared/theme";
import { Badge, KeyboardShortcutsModal, Modal, SkeletonRows, useToast } from "../shared/ui";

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

export function ConsoleLayout({ children }: { children?: ReactNode }) {
  const { t, locale } = useI18n();
  const w6 = readW6Text(t);
  const { theme, toggleTheme } = useTheme();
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
      setRooms(roomRes.items);
      setNotifications(notifRes);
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

  // Global keyboard shortcuts: Cmd/Ctrl+K, ?, Esc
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

  const navItems = [
    {
      label: { en: "Overview", vi: "Tổng quan", ja: "概要" }[locale],
      to: `${CONSOLE_URL}/overview`,
      matchPrefix: `${CONSOLE_URL}/overview`,
      icon: LayoutDashboard,
    },
    {
      label: t.console.nav.rooms,
      to: rooms[0] ? `${CONSOLE_URL}/rooms/${rooms[0].id}` : `${CONSOLE_URL}/rooms`,
      matchPrefix: `${CONSOLE_URL}/rooms`,
      icon: Hash,
    },
    {
      label: t.console.nav.tasks,
      to: `${CONSOLE_URL}/tasks`,
      matchPrefix: `${CONSOLE_URL}/tasks`,
      icon: LayoutList,
    },
    {
      label: t.console.nav.agents,
      to: `${CONSOLE_URL}/agents`,
      matchPrefix: `${CONSOLE_URL}/agents`,
      icon: Bot,
    },
    {
      label: { en: "Runtime", vi: "Runtime", ja: "ランタイム" }[locale],
      to: `${CONSOLE_URL}/runtime`,
      matchPrefix: `${CONSOLE_URL}/runtime`,
      icon: Cpu,
    },
    {
      label: { en: "Collab", vi: "Cộng tác", ja: "コラボ" }[locale],
      to: `${CONSOLE_URL}/collab`,
      matchPrefix: `${CONSOLE_URL}/collab`,
      icon: Layers,
    },
    {
      label: t.console.nav.prs,
      to: `${CONSOLE_URL}/prs`,
      matchPrefix: `${CONSOLE_URL}/prs`,
      icon: GitPullRequest,
    },
    {
      label: t.console.nav.approvals,
      to: `${CONSOLE_URL}/approvals`,
      matchPrefix: `${CONSOLE_URL}/approvals`,
      icon: CheckSquare,
    },
    {
      label: t.console.nav.audit,
      to: `${CONSOLE_URL}/audit`,
      matchPrefix: `${CONSOLE_URL}/audit`,
      icon: ScrollText,
    },
    {
      label: t.console.nav.billing,
      to: `${CONSOLE_URL}/billing`,
      matchPrefix: `${CONSOLE_URL}/billing`,
      icon: CreditCard,
    },
    {
      label: t.console.nav.settings,
      to: `${CONSOLE_URL}/settings`,
      matchPrefix: `${CONSOLE_URL}/settings`,
      icon: Settings,
    },
    ...(isW6ConsoleV2Enabled()
      ? [
          {
            label: w6.nav.hub,
            to: `${CONSOLE_URL}/hub`,
            matchPrefix: `${CONSOLE_URL}/hub`,
            icon: Compass,
          },
        ]
      : []),
    ...(isW6PackOnboardingEnabled()
      ? [
          {
            label: w6.nav.onboardingV2,
            to: `${CONSOLE_URL}/onboarding-v2`,
            matchPrefix: `${CONSOLE_URL}/onboarding-v2`,
            icon: Rocket,
          },
        ]
      : []),
    ...(isW6ConsoleV2Enabled()
      ? [
          {
            label: w6.nav.designSystem,
            to: `${CONSOLE_URL}/design-system`,
            matchPrefix: `${CONSOLE_URL}/design-system`,
            icon: Palette,
          },
        ]
      : []),
    ...(isW4GalleryEnabled() || isW4PacksEnabled()
      ? [
          {
            label: t.w4.navPacks,
            to: `${CONSOLE_URL}/packs`,
            matchPrefix: `${CONSOLE_URL}/packs`,
            icon: Package,
          },
        ]
      : []),
    ...(isW5IntegrationsEnabled()
      ? [
          {
            label: t.w5.navIntegrations,
            to: `${CONSOLE_URL}/integrations`,
            matchPrefix: `${CONSOLE_URL}/integrations`,
            icon: Plug,
          },
        ]
      : []),
    ...(isW5MarketplaceEnabled()
      ? [
          {
            label: t.w5.navMarketplace,
            to: `${CONSOLE_URL}/marketplace`,
            matchPrefix: `${CONSOLE_URL}/marketplace`,
            icon: Store,
          },
        ]
      : []),
    ...(isW7BillingV2Enabled() ||
    isW7TeamRbacV2Enabled() ||
    isW7EnterpriseEnabled() ||
    isW7ReferralsEnabled()
      ? [
          {
            label: t.w7.navCommercial,
            to: `${CONSOLE_URL}/commercial`,
            matchPrefix: `${CONSOLE_URL}/commercial`,
            icon: Briefcase,
          },
        ]
      : []),
  ];

  const paletteItems = useMemo(() => {
    const base: Array<{
      id: string;
      label: string;
      keywords?: string;
      group: string;
      to: string;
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
        };
      }),
      ...navItems.map((n) => ({
        id: n.to,
        label: n.label,
        keywords: n.matchPrefix,
        group: "Navigation",
        to: n.to,
      })),
      {
        id: "new-room",
        label: "Create New Room",
        keywords: "new room create channel",
        group: "Action",
        to: "",
        action: () => setNewRoomOpen(true),
      },
      {
        id: "landing",
        label: "View Landing Page",
        keywords: "marketing home landing",
        group: "Marketing",
        to: "",
        action: () => window.location.assign(BRAND_URLS.SITE_URL || "/"),
      },
    ];
    const q = paletteQuery.trim().toLowerCase();
    return q
      ? base.filter(
          (b) =>
            b.label.toLowerCase().includes(q) ||
            b.group.toLowerCase().includes(q) ||
            Boolean(b.keywords && b.keywords.toLowerCase().includes(q)),
        )
      : base;
  }, [navItems, paletteQuery, rooms]);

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
        <div className="w-full max-w-md space-y-4">
          <KumiroWordmark size={26} />
          <SkeletonRows rows={4} />
        </div>
      </div>
    );
  }

  const SidebarContent = (
    <div className="flex h-full flex-col">
      <div className="flex h-14 items-center justify-between border-b border-[var(--k-border)] px-3.5">
        <Link to={CONSOLE_URL} className="flex items-center gap-2 overflow-hidden">
          {collapsed ? <KumiroLogoMark size={26} /> : <KumiroWordmark size={24} />}
        </Link>
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          aria-label="Toggle sidebar width"
          className="hidden rounded-lg p-1.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)] lg:inline-flex"
        >
          {collapsed ? (
            <PanelLeftOpen className="h-4 w-4" />
          ) : (
            <PanelLeftClose className="h-4 w-4" />
          )}
        </button>
      </div>

      <nav className="flex-1 space-y-1 overflow-y-auto p-2.5">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active =
            location.pathname === item.to || location.pathname.startsWith(item.matchPrefix);
          return (
            <Link
              key={item.matchPrefix}
              to={item.to}
              title={collapsed ? item.label : undefined}
              className={`flex min-h-[44px] items-center gap-2.5 rounded-xl px-3 py-2 text-[13.5px] font-medium transition-colors lg:min-h-0 ${
                active
                  ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                  : "text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              {!collapsed && <span className="truncate">{item.label}</span>}
            </Link>
          );
        })}

        {!collapsed && (
          <div className="mt-5 border-t border-[var(--k-border)] pt-4">
            <div className="mb-2 flex items-center justify-between px-2">
              <span className="font-mono text-[10.5px] tracking-wider text-[var(--k-text-muted)] uppercase">
                Active Rooms
              </span>
              <button
                type="button"
                aria-label="Create room"
                onClick={() => setNewRoomOpen(true)}
                className="rounded p-0.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-accent)]"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="space-y-0.5">
              {rooms.map((r) => {
                const active = location.pathname === `${CONSOLE_URL}/rooms/${r.id}`;
                return (
                  <Link
                    key={r.id}
                    to={`${CONSOLE_URL}/rooms/${r.id}`}
                    className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 font-mono text-[12.5px] ${
                      active
                        ? "bg-[var(--k-hover)] text-[var(--k-text)]"
                        : "text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                    }`}
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--k-accent)]" />
                    <span className="truncate">#{r.name}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        )}
      </nav>

      {!collapsed && (
        <div className="border-t border-[var(--k-border)] p-3">
          <button
            type="button"
            onClick={() => setShortcutsOpen(true)}
            className="flex w-full items-center justify-between rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12px] text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
          >
            <span className="flex items-center gap-2">
              <Keyboard className="h-3.5 w-3.5" />
              Shortcuts
            </span>
            <kbd className="rounded bg-[var(--k-surface)] px-1.5 py-0.5 font-mono text-[10.5px]">
              ?
            </kbd>
          </button>
        </div>
      )}
    </div>
  );

  return (
    <ConsoleContext.Provider value={ctxValue}>
      <div
        translate="no"
        className="notranslate v8-console flex min-h-screen overflow-x-hidden bg-[var(--k-bg)] text-[var(--k-text)]"
      >
        {/* Desktop Sidebar */}
        <aside
          className={`hidden shrink-0 border-r border-[var(--k-border)] bg-[var(--k-bg-elevated)] lg:block ${
            collapsed ? "w-16" : "w-60"
          }`}
        >
          {SidebarContent}
        </aside>

        {/* Mobile Drawer */}
        {mobileMenuOpen && (
          <div className="fixed inset-0 z-[70] flex lg:hidden">
            <div
              className="fixed inset-0 bg-black/70"
              onClick={() => setMobileMenuOpen(false)}
              aria-hidden="true"
            />
            <div className="relative z-10 w-64 max-w-[85vw] border-r border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)]">
              <button
                type="button"
                aria-label="Close sidebar"
                onClick={() => setMobileMenuOpen(false)}
                className="absolute top-2.5 right-2.5 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg p-1.5 text-[var(--k-text-muted)]"
              >
                <X className="h-4 w-4" />
              </button>
              {SidebarContent}
            </div>
          </div>
        )}

        {/* Main Column */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Top Bar */}
          <header className="sticky top-0 z-40 flex h-14 min-w-0 items-center justify-between gap-2 border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)]/90 px-3 backdrop-blur-md sm:px-5">
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                aria-label="Open menu"
                onClick={() => setMobileMenuOpen(true)}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl border border-[var(--k-border)] text-[var(--k-text)] lg:hidden"
              >
                <Menu className="h-4 w-4" />
              </button>

              {/* Workspace Switcher */}
              <div className="relative min-w-0">
                <button
                  type="button"
                  onClick={() => setWsMenuOpen((v) => !v)}
                  className="inline-flex min-h-[44px] max-w-full items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-1.5 text-[13px] font-medium text-[var(--k-text)] hover:border-[var(--k-border-strong)] sm:min-h-0"
                >
                  <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--k-accent)]" />
                  <span className="max-w-[105px] truncate sm:max-w-[200px]">
                    {activeWorkspace.name}
                  </span>
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--k-text-muted)]" />
                </button>
                {wsMenuOpen && (
                  <div className="absolute top-11 left-0 z-50 w-64 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-2 shadow-[var(--k-shadow-card)]">
                    <div className="px-2.5 py-1.5 font-mono text-[10.5px] text-[var(--k-text-muted)] uppercase">
                      Workspaces
                    </div>
                    {workspaces.map((ws) => (
                      <button
                        key={ws.id}
                        type="button"
                        onClick={() => switchWorkspace(ws.id)}
                        className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left text-[13px] ${
                          ws.id === orgId
                            ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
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

            {/* Search / Command Palette Trigger */}
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="hidden max-w-md flex-1 items-center justify-between rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3.5 py-1.5 text-[12.5px] text-[var(--k-text-muted)] hover:border-[var(--k-border-strong)] md:flex"
            >
              <span className="flex items-center gap-2 truncate">
                <Search className="h-3.5 w-3.5" />
                {t.console.searchPlaceholder}
              </span>
              <kbd className="rounded border border-[var(--k-border)] px-1.5 py-0.5 font-mono text-[10.5px]">
                ⌘K
              </kbd>
            </button>

            <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                aria-label="Open command palette"
                onClick={() => setPaletteOpen(true)}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-[var(--k-border)] text-[var(--k-text-secondary)] md:hidden"
              >
                <Search className="h-4 w-4" />
              </button>

              {/* Notifications Bell */}
              <div className="relative">
                <button
                  type="button"
                  aria-label="Notifications"
                  onClick={() => setNotifOpen((v) => !v)}
                  className="relative inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] hover:text-[var(--k-text)] sm:min-h-[36px] sm:min-w-[36px]"
                >
                  <Bell className="h-4 w-4" />
                  {unreadCount > 0 && (
                    <span className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-[var(--k-accent)]" />
                  )}
                </button>
                {notifOpen && (
                  <div className="absolute top-11 right-0 z-50 w-80 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-card)]">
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
                            className="block rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-2.5 hover:border-[var(--k-accent-border)]"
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
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[12.5px] font-medium text-[var(--k-text)] sm:min-h-[36px]"
                >
                  <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--k-violet-soft)] font-mono text-[11px] font-semibold text-[var(--k-violet)]">
                    {userInitials}
                  </span>
                  <span className="hidden max-w-[100px] truncate sm:inline">
                    {user?.display_name}
                  </span>
                </button>
                {userMenuOpen && (
                  <div className="absolute top-11 right-0 z-50 w-64 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-card)]">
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

                    <button
                      type="button"
                      onClick={toggleTheme}
                      className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-[13px] text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                    >
                      {theme === "dark" ? (
                        <Sun className="h-4 w-4 text-[var(--k-warning)]" />
                      ) : (
                        <Moon className="h-4 w-4 text-[var(--k-violet)]" />
                      )}
                      {theme === "dark" ? t.console.themeLight : t.console.themeDark}
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleSignOut()}
                      className="mt-1 flex w-full items-center gap-2 rounded-xl border-t border-[var(--k-border)] px-2.5 pt-2.5 pb-1.5 text-[13px] text-[var(--k-danger)] hover:bg-[var(--k-hover)]"
                    >
                      <LogOut className="h-4 w-4" />
                      {t.console.signOut}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </header>

          {/* Route Outlet */}
          <main className="v8-console min-w-0 flex-1">
            <PageTransition>{children ?? <Outlet />}</PageTransition>
          </main>
        </div>
      </div>

      {/* Command Palette */}
      <Modal
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        title="Command Palette"
        maxWidth="max-w-lg"
      >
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
              setPaletteIndex((idx) => (paletteItems.length ? (idx + 1) % paletteItems.length : 0));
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
          className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 text-[14px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
        />
        <div
          id="command-palette-listbox"
          role="listbox"
          aria-label="Command palette results"
          className="mt-3 max-h-72 space-y-1 overflow-y-auto"
        >
          {paletteItems.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--k-border)] px-3 py-4 text-center text-[13px] text-[var(--k-text-muted)]">
              No matching rooms or routes.
            </div>
          ) : (
            paletteItems.map((item, idx) => {
              const selected = idx === paletteIndex;
              return (
                <button
                  key={`${item.group}-${item.id}`}
                  id={`palette-opt-${item.group}-${item.id}`}
                  role="option"
                  aria-selected={selected}
                  type="button"
                  onClick={() => activatePaletteItem(item)}
                  className={`flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-[13.5px] text-[var(--k-text)] hover:bg-[var(--k-hover)] ${
                    selected ? "bg-[var(--k-hover)]" : ""
                  }`}
                >
                  <span className="truncate">{item.label}</span>
                  <Badge tone="neutral">{item.group}</Badge>
                </button>
              );
            })
          )}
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
            <Hash className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-accent)]" />
            <input
              type="text"
              required
              autoFocus
              value={newRoomName}
              onChange={(e) => setNewRoomName(e.target.value)}
              placeholder="e.g. payments-worker"
              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 pr-3.5 pl-10 font-mono text-[14px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setNewRoomOpen(false)}
              className="rounded-xl px-4 py-2 text-[13px] text-[var(--k-text-secondary)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creatingRoom}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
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
