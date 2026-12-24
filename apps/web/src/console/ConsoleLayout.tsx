import {
  Bell,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Hash,
  Keyboard,
  LayoutDashboard,
  LayoutList,
  LogOut,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  User,
  UserPlus,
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
  type RefObject,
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
import { KumiroLogoMark, KumiroWordmark } from "../shared/brand";
import { BRAND_URLS, CONSOLE_URL, isW6PwaPushEnabled } from "../shared/constants";
import { LanguageSwitcher, useI18n, type Locale } from "../shared/i18n";
import {
  ConvergenceRoomIcon,
  FinOpsBreakerIcon,
  OrchestratorNodeIcon,
  ProtocolMcpIcon,
} from "../shared/kumiro-icons";
import { PageTransition } from "../shared/motion/PageTransition";
import { registerKumiroServiceWorker } from "../shared/pwa";
import "../shared/task-board.css";
import { ThemeToggle, useSafeTheme } from "../shared/theme";
import { Badge, Modal, SkeletonRows, useToast } from "../shared/ui";
import { KeyboardShortcutsModal } from "./KeyboardShortcutsModal";
import type { OmniHitGroup } from "./OmniBarSearch";
import { UpgradeRequiredModal } from "./UpgradeRequiredModal";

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

type NavIcon = ComponentType<{ className?: string; size?: number }>;
type OpenMenu = "ws" | "notif" | "user" | null;
type Triplet = readonly [en: string, vi: string, ja: string];

interface NavItem {
  id: string;
  label: string;
  to: string;
  matchPrefix: string;
  icon: NavIcon;
}

interface PaletteItem {
  id: string;
  label: string;
  subtitle?: string;
  keywords?: string;
  group: string;
  to: string;
  shortcut?: string;
  icon: NavIcon;
  action?: () => void;
}

const LOCALE_IDX: Record<Locale, 0 | 1 | 2> = { en: 0, vi: 1, ja: 2 };

const T = {
  home: ["Kumiro Console Home", "Trang chủ Kumiro Console", "Kumiro コンソールホーム"],
  toggleSidebar: [
    "Toggle sidebar width",
    "Thu gọn hoặc mở rộng thanh bên",
    "サイドバー幅を切り替え",
  ],
  primaryNav: ["Primary navigation", "Điều hướng chính", "メインナビゲーション"],
  drawerNav: [
    "Mobile drawer navigation",
    "Điều hướng thanh bên di động",
    "モバイルドロワーナビゲーション",
  ],
  bottomNav: ["Mobile hub navigation", "Điều hướng dưới di động", "モバイル下部ナビゲーション"],
  workspace: ["Workspace", "Không gian làm việc", "ワークスペース"],
  workspaces: ["Workspaces", "Không gian làm việc", "ワークスペース"],
  switchWs: ["Switch workspace", "Chuyển không gian làm việc", "ワークスペースを切り替え"],
  openMenu: ["Open menu", "Mở menu", "メニューを開く"],
  closeSidebar: ["Close sidebar", "Đóng thanh bên", "サイドバーを閉じる"],
  openPalette: ["Open command palette", "Mở bảng lệnh và tìm kiếm", "コマンドパレットを開く"],
  notifications: ["Notifications", "Thông báo", "通知"],
  markAllRead: ["Mark all read", "Đánh dấu đã đọc hết", "すべて既読にする"],
  allClear: ["All clear.", "Không có thông báo mới.", "新しい通知はありません。"],
  accountMenuFor: ["Account menu for", "Menu tài khoản của", "アカウントメニュー:"],
  profile: ["Profile", "Hồ sơ", "プロフィール"],
  twoFactor: ["2FA", "Xác thực 2 bước (2FA)", "2段階認証 (2FA)"],
  language: ["Language", "Ngôn ngữ", "言語"],
  shortcuts: ["Shortcuts", "Phím tắt", "ショートカット"],
  createRoom: ["Create room", "Tạo phòng", "ルームを作成"],
  toggleRooms: ["Toggle rooms list", "Thu gọn hoặc mở rộng danh sách phòng", "ルーム一覧を開閉"],
  noRooms: ["No rooms yet", "Chưa có phòng nào", "ルームがありません"],
  overview: ["Overview", "Tổng quan", "概要"],
  rooms: ["Rooms", "Phòng", "ルーム"],
  agents: ["Agents", "Agents", "エージェント"],
  tasks: ["Tasks", "Công việc", "タスク"],
  tasksShort: ["Tasks", "Việc", "タスク"],
  integrations: ["Integrations", "Tích hợp", "連携"],
  billing: ["Billing", "Gói & Thanh toán", "プランと請求"],
  settings: ["Settings", "Cài đặt", "設定"],
  approvals: ["Approvals", "Phê duyệt", "承認"],
  prs: ["Pull requests", "Pull request", "プルリクエスト"],
  audit: ["Audit log", "Nhật ký kiểm tra", "監査ログ"],
  collab: ["Docs", "Tài liệu", "ドキュメント"],
  packs: ["Starter packs", "Gói khởi tạo", "スターターパック"],
  marketplace: ["Marketplace", "Kho tiện ích", "マーケットプレイス"],
  advanced: ["Security & controls", "Bảo mật & kiểm soát", "セキュリティと制御"],
  replay: ["Replay", "Phát lại", "リプレイ"],
  paletteTitle: ["Command Palette", "Bảng lệnh", "コマンドパレット"],
  paletteSearch: ["Command palette search", "Tìm kiếm trong bảng lệnh", "コマンドパレット検索"],
  paletteResults: ["Command palette results", "Kết quả bảng lệnh", "コマンドパレット結果"],
  paletteSearching: [
    "Searching rooms, tasks, files, and agents…",
    "Đang tìm phòng, công việc, tệp và agent…",
    "ルーム、タスク、ファイル、エージェントを検索中…",
  ],
  paletteEmpty: [
    "No matching rooms, tasks, files, or actions.",
    "Không tìm thấy phòng, công việc, tệp hoặc thao tác phù hợp.",
    "一致するルーム、タスク、ファイル、アクションがありません。",
  ],
  navigate: ["Navigate", "Di chuyển", "移動"],
  open: ["Open", "Mở", "開く"],
  close: ["Close", "Đóng", "閉じる"],
  grpActions: ["Quick Actions", "Thao tác nhanh", "クイックアクション"],
  grpNav: ["Navigation", "Điều hướng", "ナビゲーション"],
  grpMarketing: ["Marketing", "Trang chủ", "サイト"],
  grpArtifacts: ["Files & Docs", "Tệp & Tài liệu", "ファイルとドキュメント"],
  grpKnowledge: ["Knowledge", "Tri thức", "ナレッジ"],
  newRoomAction: ["Create New Room", "Tạo phòng mới", "新しいルームを作成"],
  addAgent: ["Add agent", "Thêm agent", "エージェントを追加"],
  switchTheme: ["Switch Theme", "Đổi giao diện", "テーマを切り替え"],
  viewLanding: ["View Landing Page", "Xem trang giới thiệu", "トップページを見る"],
  newRoomTitle: ["Create a new room", "Tạo phòng mới", "新しいルームを作成"],
  newRoomSub: [
    "Scope agent conversations, tasks, and files to a dedicated room.",
    "Tập trung hội thoại agent, công việc và tệp trong một phòng riêng.",
    "エージェントの会話、タスク、ファイルを専用ルームで管理します。",
  ],
  roomNameLabel: ["Room name", "Tên phòng", "ルーム名"],
  roomPlaceholder: ["e.g. payments-worker", "vd. payments-worker", "例: payments-worker"],
  cancel: ["Cancel", "Hủy", "キャンセル"],
  creating: ["Creating…", "Đang tạo…", "作成中…"],
  createdPrefix: ["Created", "Đã tạo", "作成しました:"],
  createFailed: ["Could not create room", "Không thể tạo phòng", "ルームを作成できませんでした"],
  tryAgain: ["Please try again.", "Vui lòng thử lại.", "もう一度お試しください。"],
  wsSwitched: [
    "Switched workspace",
    "Đã chuyển không gian làm việc",
    "ワークスペースを切り替えました",
  ],
  wsFailed: [
    "Could not switch workspace",
    "Không thể chuyển không gian làm việc",
    "ワークスペースを切り替えられませんでした",
  ],
  signedOut: ["Signed out", "Đã đăng xuất", "ログアウトしました"],
} as const satisfies Record<string, Triplet>;

type CopyKey = keyof typeof T;

const PRIMARY_SPEC: ReadonlyArray<[string, CopyKey, NavIcon]> = [
  ["overview", "overview", LayoutDashboard],
  ["rooms", "rooms", ConvergenceRoomIcon],
  ["agents", "agents", OrchestratorNodeIcon],
  ["tasks", "tasks", LayoutList],
  ["integrations", "integrations", ProtocolMcpIcon],
];

const WORKSPACE_SPEC: ReadonlyArray<[string, CopyKey, NavIcon]> = [
  ["billing", "billing", FinOpsBreakerIcon],
  ["settings", "settings", Settings],
];

const ROUTE_TITLES: ReadonlyArray<[string, CopyKey]> = [
  ["/agents", "agents"],
  ["/tasks", "tasks"],
  ["/integrations", "integrations"],
  ["/billing", "billing"],
  ["/settings", "settings"],
  ["/approvals", "approvals"],
  ["/prs", "prs"],
  ["/audit", "audit"],
  ["/collab", "collab"],
  ["/packs", "packs"],
  ["/marketplace", "marketplace"],
  ["/v9-control", "advanced"],
  ["/replays", "replay"],
];

const ICON_BTN =
  "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]";
const MENU_ITEM =
  "flex items-center gap-2 rounded-xl px-2.5 py-2 text-[13px] text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]";
const KBD_CLS =
  "rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--k-text-muted)]";

function deriveUserInitials(displayName?: string | null): string {
  const parts = (displayName ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (
      `${Array.from(parts[0]!)[0] ?? ""}${Array.from(parts[parts.length - 1]!)[0] ?? ""}`.toUpperCase() ||
      "KM"
    );
  }
  return (
    Array.from(parts[0] ?? "")
      .slice(0, 2)
      .join("")
      .toUpperCase() || "KM"
  );
}

function nodeContains(container: HTMLElement | null, target: EventTarget | null): boolean {
  if (!container || !target) return false;
  if (container === target) return true;
  if (typeof container.contains === "function") return container.contains(target as Node);
  const children = (container as unknown as { children?: unknown[] }).children;
  return Array.isArray(children) && children.some((c) => nodeContains(c as HTMLElement, target));
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (n: string) => string | null;
    attributes?: Record<string, string>;
  } | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  const ce =
    typeof el.getAttribute === "function"
      ? el.getAttribute("contenteditable")
      : el.attributes?.contenteditable;
  if (ce === "" || ce === "true") return true;
  return ["INPUT", "TEXTAREA", "SELECT"].includes((el.tagName ?? "").toUpperCase());
}

function sanitizeSubtitle(subtitle?: string): string | undefined {
  return subtitle?.replace(/^Memory\s*·\s*/i, "").replace(/^KG\s+/i, "");
}

function paletteOptionId(group: string, id: string): string {
  return `palette-opt-${group}-${id}`.replace(/\s+/g, "-");
}

function mapAsyncGroup(grp: OmniHitGroup, msg: (k: CopyKey) => string): [string, NavIcon] {
  if (grp === "Tasks") return [msg("tasks"), LayoutList];
  if (grp === "Artifacts & Docs") return [msg("grpArtifacts"), FileText];
  if (grp === "Memory & KG") return [msg("grpKnowledge"), BookOpen];
  return [msg("agents"), OrchestratorNodeIcon];
}

export function ConsoleLayout({ children }: { children?: ReactNode }) {
  const { t, locale } = useI18n();
  const msg = useCallback((key: CopyKey) => T[key][LOCALE_IDX[locale]], [locale]);
  const { theme, toggleTheme } = useSafeTheme();
  const { pushToast } = useToast();
  const location = useLocation();
  const navigate = useNavigate();

  const [booting, setBooting] = useState(true);
  const [user, setUser] = useState<SessionUser | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [orgId, setOrgId] = useState("");
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [notifications, setNotifications] = useState<ConsoleNotification[]>([]);
  const [workspaceSwitching, setWorkspaceSwitching] = useState(false);

  const [collapsed, setCollapsed] = useState(false);
  const [roomsExpanded, setRoomsExpanded] = useState(true);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [asyncHits, setAsyncHits] = useState<
    Array<{ id: string; label: string; subtitle?: string; group: OmniHitGroup; to: string }>
  >([]);
  const [searchingAsync, setSearchingAsync] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [newRoomOpen, setNewRoomOpen] = useState(false);
  const [newRoomName, setNewRoomName] = useState("");
  const [creatingRoom, setCreatingRoom] = useState(false);

  const searchSeqRef = useRef(0);
  const roomsRequestSeqRef = useRef(0);
  const workspaceSwitchSeqRef = useRef(0);
  const wsMenuRef = useRef<HTMLDivElement>(null);
  const wsTriggerRef = useRef<HTMLButtonElement>(null);
  const notifRef = useRef<HTMLDivElement>(null);
  const notifTriggerRef = useRef<HTMLButtonElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const userTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileMenuTriggerRef = useRef<HTMLButtonElement>(null);

  const toggleMenu = useCallback(
    (menu: Exclude<OpenMenu, null>) => setOpenMenu((prev) => (prev === menu ? null : menu)),
    [],
  );

  useEffect(() => {
    if (isW6PwaPushEnabled()) void registerKumiroServiceWorker();
  }, []);

  const syncSession = useCallback(async () => {
    const s = await getSession();
    if (!s) {
      const next = encodeURIComponent(location.pathname + location.search);
      void navigate(`${CONSOLE_URL}/login?next=${next}`, { replace: true });
      return;
    }
    setUser(s.user);
    setWorkspaces(s.workspaces);
    setOrgId(s.activeWorkspaceId);
    setBooting(false);
  }, [location.pathname, location.search, navigate]);

  useEffect(() => {
    void syncSession();
    const unsubSession = subscribeSession(() => void syncSession());
    const unsubUnauth = onUnauthorized(() => {
      const next = encodeURIComponent(location.pathname + location.search);
      void navigate(`${CONSOLE_URL}/login?reason=expired&next=${next}`, { replace: true });
    });
    return () => {
      unsubSession();
      unsubUnauth();
    };
  }, [location.pathname, location.search, navigate, syncSession]);

  const refreshRooms = useCallback(async () => {
    if (!orgId || workspaceSwitching) return;
    const requestSeq = ++roomsRequestSeqRef.current;
    const requestedOrgId = orgId;
    try {
      const [roomRes, notifRes] = await Promise.all([
        listRooms(requestedOrgId),
        listNotifications(requestedOrgId),
      ]);
      if (
        requestSeq !== roomsRequestSeqRef.current ||
        requestedOrgId !== orgId ||
        workspaceSwitching
      )
        return;
      setRooms(
        Array.isArray(roomRes.items)
          ? [...roomRes.items].sort((a, b) => b.created_at.localeCompare(a.created_at))
          : [],
      );
      setNotifications(Array.isArray(notifRes) ? notifRes : []);
    } catch {
      if (
        requestSeq === roomsRequestSeqRef.current &&
        requestedOrgId === orgId &&
        !workspaceSwitching
      ) {
        setRooms([]);
        setNotifications([]);
      }
    }
  }, [orgId, workspaceSwitching]);

  useEffect(() => {
    if (orgId && !workspaceSwitching) void refreshRooms();
  }, [orgId, refreshRooms, workspaceSwitching]);

  useEffect(() => {
    setMobileMenuOpen(false);
    setOpenMenu(null);
  }, [location.pathname]);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onResize = () => {
      if (typeof window.innerWidth === "number" && window.innerWidth >= 768)
        setMobileMenuOpen(false);
    };
    window.addEventListener?.("resize", onResize);
    return () => window.removeEventListener?.("resize", onResize);
  }, [mobileMenuOpen]);

  // Dismiss open popover on outside click or Escape (restoring focus to trigger).
  useEffect(() => {
    if (!openMenu) return;
    const refs: Record<Exclude<OpenMenu, null>, RefObject<HTMLDivElement | null>> = {
      ws: wsMenuRef,
      notif: notifRef,
      user: userMenuRef,
    };
    const triggers: Record<Exclude<OpenMenu, null>, RefObject<HTMLButtonElement | null>> = {
      ws: wsTriggerRef,
      notif: notifTriggerRef,
      user: userTriggerRef,
    };
    const onOutside = (e: Event) => {
      if (!nodeContains(refs[openMenu].current, e.target)) setOpenMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      const trigger = triggers[openMenu].current;
      setOpenMenu(null);
      trigger?.focus?.();
    };
    document.addEventListener?.("pointerdown", onOutside);
    document.addEventListener?.("mousedown", onOutside);
    window.addEventListener?.("keydown", onKey);
    return () => {
      document.removeEventListener?.("pointerdown", onOutside);
      document.removeEventListener?.("mousedown", onOutside);
      window.removeEventListener?.("keydown", onKey);
    };
  }, [openMenu]);

  useEffect(() => {
    if (!mobileMenuOpen || paletteOpen || shortcutsOpen || newRoomOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setMobileMenuOpen(false);
      mobileMenuTriggerRef.current?.focus?.();
    };
    window.addEventListener?.("keydown", onKey);
    return () => window.removeEventListener?.("keydown", onKey);
  }, [mobileMenuOpen, newRoomOpen, paletteOpen, shortcutsOpen]);

  // Global keyboard shortcuts: Cmd/Ctrl+K and ?.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpenMenu(null);
        setPaletteOpen((v) => !v);
      } else if (
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !isEditableTarget(e.target) &&
        e.key === "?"
      ) {
        e.preventDefault();
        setOpenMenu(null);
        setShortcutsOpen((v) => !v);
      }
    };
    window.addEventListener?.("keydown", onKey);
    return () => window.removeEventListener?.("keydown", onKey);
  }, []);

  const switchWorkspace = useCallback(
    (workspaceId: string) => {
      setOpenMenu(null);
      setMobileMenuOpen(false);
      if (!workspaceId || workspaceId === orgId) return;
      const previousOrgId = orgId;
      const switchSeq = ++workspaceSwitchSeqRef.current;
      ++roomsRequestSeqRef.current;
      setRooms([]);
      setNotifications([]);
      setWorkspaceSwitching(true);
      setOrgId(workspaceId);
      void switchWorkspaceSession(workspaceId)
        .then(({ workspaceId: nextOrgId }) => {
          if (switchSeq !== workspaceSwitchSeqRef.current) return;
          setOrgId(nextOrgId);
          setWorkspaceSwitching(false);
          pushToast({ tone: "success", title: msg("wsSwitched") });
          void navigate(`${CONSOLE_URL}/overview`);
        })
        .catch((err: unknown) => {
          if (switchSeq !== workspaceSwitchSeqRef.current) return;
          setRooms([]);
          setNotifications([]);
          setOrgId(previousOrgId);
          setWorkspaceSwitching(false);
          pushToast({
            tone: "error",
            title: msg("wsFailed"),
            description: err instanceof Error ? err.message : msg("tryAgain"),
          });
        });
    },
    [msg, navigate, orgId, pushToast],
  );

  const openNewRoomModal = useCallback(() => {
    setOpenMenu(null);
    setMobileMenuOpen(false);
    setNewRoomOpen(true);
  }, []);

  const handleCreateRoom = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !newRoomName.trim() || creatingRoom) return;
    setCreatingRoom(true);
    try {
      const created = await createRoom(orgId, newRoomName.trim());
      setNewRoomName("");
      setNewRoomOpen(false);
      await refreshRooms();
      pushToast({ tone: "success", title: `${msg("createdPrefix")} #${created.name}` });
      void navigate(`${CONSOLE_URL}/rooms/${created.id}`);
    } catch (err: unknown) {
      pushToast({
        tone: "error",
        title: msg("createFailed"),
        description: err instanceof Error ? err.message : msg("tryAgain"),
      });
    } finally {
      setCreatingRoom(false);
    }
  };

  const handleSignOut = async () => {
    setOpenMenu(null);
    setMobileMenuOpen(false);
    await logout();
    pushToast({ tone: "info", title: msg("signedOut") });
    void navigate(`${CONSOLE_URL}/login`, { replace: true });
  };

  const activeWorkspace = useMemo(
    () =>
      workspaces.find((w) => w.id === orgId) ??
      workspaces[0] ?? {
        id: orgId,
        name: msg("workspace"),
        slug: "workspace",
        status: "active",
        role: "owner" as const,
      },
    [msg, orgId, workspaces],
  );

  const unreadCount = notifications.filter((n) => !n.read).length;
  const userInitials = useMemo(() => deriveUserInitials(user?.display_name), [user?.display_name]);
  const activeRoomIdFromPath = useMemo(
    () => /\/rooms\/([^/?#]+)/.exec(location.pathname)?.[1] || rooms[0]?.id || "",
    [location.pathname, rooms],
  );

  useEffect(() => {
    const q = paletteQuery.trim();
    if (!paletteOpen || !orgId || q.length < 2) {
      setAsyncHits([]);
      setSearchingAsync(false);
      return;
    }
    const seq = ++searchSeqRef.current;
    setSearchingAsync(true);
    const timer = window.setTimeout(() => {
      void import("./OmniBarSearch")
        .then((mod) =>
          mod.searchConsoleAcrossRooms({ orgId, activeRoomId: activeRoomIdFromPath, query: q }),
        )
        .then((hits) => {
          if (seq !== searchSeqRef.current) return;
          setAsyncHits(
            hits.map(({ id, label, subtitle, group, to }) => ({ id, label, subtitle, group, to })),
          );
          setSearchingAsync(false);
        })
        .catch(() => {
          if (seq !== searchSeqRef.current) return;
          setAsyncHits([]);
          setSearchingAsync(false);
        });
    }, 180);
    return () => window.clearTimeout(timer);
  }, [activeRoomIdFromPath, orgId, paletteOpen, paletteQuery]);

  const toNav = useCallback(
    (spec: ReadonlyArray<[string, CopyKey, NavIcon]>): NavItem[] =>
      spec.map(([id, key, icon]) => ({
        id,
        label: T[key][LOCALE_IDX[locale]],
        to: `${CONSOLE_URL}/${id}`,
        matchPrefix: `${CONSOLE_URL}/${id}`,
        icon,
      })),
    [locale],
  );

  const primaryNavItems = useMemo(() => toNav(PRIMARY_SPEC), [toNav]);
  const workspaceNavItems = useMemo(() => toNav(WORKSPACE_SPEC), [toNav]);
  const coreNavItems = useMemo(
    () => [...primaryNavItems, ...workspaceNavItems],
    [primaryNavItems, workspaceNavItems],
  );

  const mobileBottomHubs = useMemo(() => {
    const pick = (k: CopyKey) => T[k][LOCALE_IDX[locale]];
    return [
      {
        id: "overview",
        label: pick("overview"),
        to: `${CONSOLE_URL}/overview`,
        matchPrefixes: [`${CONSOLE_URL}/overview`, `${CONSOLE_URL}/approvals`],
        icon: LayoutDashboard as NavIcon,
      },
      {
        id: "rooms",
        label: pick("rooms"),
        to: `${CONSOLE_URL}/rooms`,
        matchPrefixes: [`${CONSOLE_URL}/rooms`, `${CONSOLE_URL}/collab`, `${CONSOLE_URL}/replays`],
        icon: ConvergenceRoomIcon as NavIcon,
      },
      {
        id: "agents",
        label: pick("agents"),
        to: `${CONSOLE_URL}/agents`,
        matchPrefixes: [`${CONSOLE_URL}/agents`, `${CONSOLE_URL}/integrations`],
        icon: OrchestratorNodeIcon as NavIcon,
      },
      {
        id: "tasks",
        label: pick("tasksShort"),
        to: `${CONSOLE_URL}/tasks`,
        matchPrefixes: [`${CONSOLE_URL}/tasks`, `${CONSOLE_URL}/prs`],
        icon: LayoutList as NavIcon,
      },
      {
        id: "settings",
        label: pick("settings"),
        to: `${CONSOLE_URL}/settings`,
        matchPrefixes: [
          `${CONSOLE_URL}/settings`,
          `${CONSOLE_URL}/billing`,
          `${CONSOLE_URL}/audit`,
          `${CONSOLE_URL}/v9-control`,
        ],
        icon: Settings as NavIcon,
      },
    ];
  }, [locale]);

  const paletteItems = useMemo((): PaletteItem[] => {
    const base: PaletteItem[] = [
      ...rooms.map((r) => ({
        id: r.id,
        label: `#${r.name}`,
        keywords: [r.name, (r as RoomSummary & { slug?: string }).slug, r.id]
          .filter(Boolean)
          .join(" "),
        group: msg("rooms"),
        to: `${CONSOLE_URL}/rooms/${r.id}`,
        icon: ConvergenceRoomIcon as NavIcon,
      })),
      {
        id: "new-room",
        label: msg("newRoomAction"),
        keywords: "new room create channel",
        group: msg("grpActions"),
        to: "",
        icon: Plus,
        action: () => setNewRoomOpen(true),
      },
      {
        id: "add-agent",
        label: msg("addAgent"),
        keywords: "add connect agent employee mcp",
        group: msg("grpActions"),
        to: `${CONSOLE_URL}/agents?connect=1`,
        icon: UserPlus,
      },
      {
        id: "toggle-theme",
        label: `${msg("switchTheme")} (${theme === "dark" ? t.console.themeLight : t.console.themeDark})`,
        keywords: "switch theme toggle dark light appearance mode",
        group: msg("grpActions"),
        to: "",
        shortcut: "Alt+Shift+T",
        icon: theme === "dark" ? Sun : Moon,
        action: () => toggleTheme(),
      },
      ...coreNavItems.map((n) => ({
        id: n.id,
        label: n.label,
        keywords: n.matchPrefix,
        group: msg("grpNav"),
        to: n.to,
        icon: n.icon,
      })),
      {
        id: "landing",
        label: msg("viewLanding"),
        keywords: "marketing home landing",
        group: msg("grpMarketing"),
        to: "",
        icon: ExternalLink,
        action: () => window.location.assign(BRAND_URLS.SITE_URL || "/"),
      },
    ];
    const q = paletteQuery.trim().toLowerCase();
    const local = q
      ? base.filter((b) =>
          [b.label, b.group, b.subtitle, b.keywords].some((s) => s?.toLowerCase().includes(q)),
        )
      : base;
    const remote: PaletteItem[] = q
      ? asyncHits.map((hit) => {
          const [group, icon] = mapAsyncGroup(hit.group, msg);
          return {
            id: hit.id,
            label: hit.label,
            subtitle: sanitizeSubtitle(hit.subtitle),
            group,
            to: hit.to,
            icon,
          };
        })
      : [];
    return [...local, ...remote];
  }, [
    asyncHits,
    coreNavItems,
    msg,
    paletteQuery,
    rooms,
    t.console.themeDark,
    t.console.themeLight,
    theme,
    toggleTheme,
  ]);

  const activatePaletteItem = useCallback(
    (item?: PaletteItem) => {
      if (!item) return;
      setPaletteOpen(false);
      setPaletteQuery("");
      setPaletteIndex(0);
      if (item.action) item.action();
      else if (item.to) void navigate(item.to);
    },
    [navigate],
  );

  const mobilePageTitle = useMemo(() => {
    const roomId = /\/rooms\/([^/?#]+)/.exec(location.pathname)?.[1];
    if (roomId) {
      const found = rooms.find((r) => r.id === roomId);
      return found ? `#${found.name}` : msg("rooms");
    }
    if (location.pathname.startsWith(`${CONSOLE_URL}/rooms`))
      return rooms[0] ? `#${rooms[0].name}` : msg("rooms");
    const match = ROUTE_TITLES.find(([suffix]) =>
      location.pathname.startsWith(`${CONSOLE_URL}${suffix}`),
    );
    return msg(match ? match[1] : "overview");
  }, [location.pathname, msg, rooms]);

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
            openNewRoomModal,
          }
        : null,
    [
      activeWorkspace,
      openNewRoomModal,
      orgId,
      refreshRooms,
      rooms,
      switchWorkspace,
      user,
      workspaces,
    ],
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

  const renderAccountLinks = () => {
    const close = () => {
      setOpenMenu(null);
      setMobileMenuOpen(false);
    };
    return (
      <div className="space-y-0.5">
        <Link to={`${CONSOLE_URL}/settings`} onClick={close} className={MENU_ITEM}>
          <User className="h-4 w-4 shrink-0" aria-hidden="true" />
          {msg("profile")}
        </Link>
        <Link to={`${CONSOLE_URL}/settings#w1-totp-heading`} onClick={close} className={MENU_ITEM}>
          <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
          {msg("twoFactor")}
        </Link>
        <div className="flex items-center justify-between px-2.5 py-1.5">
          <span className="text-[12px] text-[var(--k-text-muted)]">{msg("language")}</span>
          <LanguageSwitcher compact />
        </div>
      </div>
    );
  };

  const renderNavLink = (item: NavItem, isNarrow: boolean) => {
    const Icon = item.icon;
    const active = location.pathname === item.to || location.pathname.startsWith(item.matchPrefix);
    const link = (
      <Link
        key={item.id}
        to={item.to}
        data-nav-item="core"
        data-testid={`nav-item-${item.id}`}
        aria-current={active ? "page" : undefined}
        title={isNarrow ? item.label : undefined}
        aria-label={isNarrow ? item.label : undefined}
        className={`group relative flex min-h-[38px] flex-1 items-center gap-2.5 rounded-[10px] text-[13px] font-medium transition-colors md:min-h-[34px] ${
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
    if (item.id !== "rooms" || isNarrow) return link;
    return (
      <div key={item.id}>
        <div className="flex items-center gap-0.5">
          {link}
          <button
            type="button"
            aria-label={msg("toggleRooms")}
            aria-expanded={roomsExpanded}
            onClick={() => setRoomsExpanded((v) => !v)}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
          >
            {roomsExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            aria-label={msg("createRoom")}
            onClick={openNewRoomModal}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--k-text-muted)] hover:bg-[var(--k-surface)] hover:text-[var(--k-accent)]"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
        {roomsExpanded && (
          <div
            data-testid="sidebar-rooms-list"
            className="mt-1 ml-3 space-y-0.5 border-l border-[var(--k-border)] pl-2.5"
          >
            {rooms.length === 0 ? (
              <div className="px-2 py-1 text-[11.5px] text-[var(--k-text-muted)]">
                {msg("noRooms")}
              </div>
            ) : (
              rooms.map((r) => {
                const roomActive = location.pathname === `${CONSOLE_URL}/rooms/${r.id}`;
                const dot =
                  r.status === "paused"
                    ? "bg-[var(--k-warning)]"
                    : roomActive
                      ? "bg-[var(--k-accent)]"
                      : "bg-[var(--k-success)]";
                return (
                  <Link
                    key={r.id}
                    to={`${CONSOLE_URL}/rooms/${r.id}`}
                    data-testid="sidebar-room-link"
                    className={`flex items-center gap-2 rounded-lg px-2 py-1 font-mono text-[12px] transition-colors ${
                      roomActive
                        ? "bg-[var(--k-accent-soft)] font-medium text-[var(--k-accent)]"
                        : "text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`}
                    />
                    <span className="truncate">#{r.name}</span>
                  </Link>
                );
              })
            )}
          </div>
        )}
      </div>
    );
  };

  const renderSidebar = (inDrawer: boolean) => {
    const isNarrow = !inDrawer && collapsed;
    return (
      <div className="flex h-full flex-col">
        <div className="flex h-14 items-center justify-between border-b border-[var(--k-border)] px-3">
          <Link
            to={CONSOLE_URL}
            aria-label={msg("home")}
            className={`flex items-center gap-2 overflow-hidden ${isNarrow ? "mx-auto" : ""}`}
          >
            {isNarrow ? <KumiroLogoMark size={26} /> : <KumiroWordmark size={24} />}
          </Link>
          {!inDrawer && (
            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              aria-label={msg("toggleSidebar")}
              className="inline-flex rounded-lg p-1.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
            >
              {collapsed ? (
                <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
              ) : (
                <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          )}
        </div>

        {inDrawer && (
          <div className="border-b border-[var(--k-border)] p-3">
            <label className="block font-mono text-[10px] font-semibold tracking-[0.08em] text-[var(--k-text-muted)] uppercase">
              {msg("workspace")}
              <select
                aria-label={msg("switchWs")}
                value={orgId}
                onChange={(e) => switchWorkspace(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-2 font-sans text-[16px] font-medium text-[var(--k-text)] normal-case outline-none focus:border-[var(--k-accent)] md:text-[14px]"
              >
                {(workspaces.length ? workspaces : [activeWorkspace]).map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}

        <nav
          aria-label={msg(inDrawer ? "drawerNav" : "primaryNav")}
          className="flex-1 space-y-5 overflow-y-auto px-2.5 py-3"
        >
          <div data-testid="nav-group-primary" className="space-y-0.5">
            {primaryNavItems.map((item) => renderNavLink(item, isNarrow))}
          </div>
          <div
            data-testid="nav-group-workspace"
            className={isNarrow ? "space-y-0.5 border-t border-[var(--k-border)] pt-3" : ""}
          >
            {!isNarrow && (
              <div className="mb-1.5 px-2.5 font-mono text-[10px] font-semibold tracking-[0.08em] text-[var(--k-text-muted)] uppercase">
                {msg("workspace")}
              </div>
            )}
            <div className="space-y-0.5">
              {workspaceNavItems.map((item) => renderNavLink(item, isNarrow))}
            </div>
          </div>
        </nav>

        <div className="space-y-2 border-t border-[var(--k-border)] p-2.5">
          {inDrawer && (
            <>
              <div className="pb-1">{renderAccountLinks()}</div>
              <ThemeToggle variant="row" />
            </>
          )}
          <button
            type="button"
            onClick={() => {
              setMobileMenuOpen(false);
              setShortcutsOpen(true);
            }}
            aria-label={isNarrow ? msg("shortcuts") : undefined}
            title={isNarrow ? msg("shortcuts") : undefined}
            className={`flex w-full items-center rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] text-[12px] font-medium text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)] ${
              isNarrow ? "h-9 justify-center px-0" : "justify-between px-3 py-2"
            }`}
          >
            <span className="flex items-center gap-2">
              <Keyboard className="h-3.5 w-3.5 text-[var(--k-accent)]" aria-hidden="true" />
              {!isNarrow && <span>{msg("shortcuts")}</span>}
            </span>
            {!isNarrow && <kbd className={KBD_CLS}>?</kbd>}
          </button>
          {inDrawer && (
            <button
              type="button"
              onClick={() => void handleSignOut()}
              className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-[13px] font-medium text-[var(--k-danger)] hover:bg-[var(--k-danger-soft)]"
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              {t.console.signOut}
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <ConsoleContext.Provider value={ctxValue}>
      <div
        translate="no"
        className="notranslate v8-console flex min-h-screen overflow-x-clip bg-[var(--k-bg)] text-[var(--k-text)]"
      >
        <aside
          className={`hidden shrink-0 border-r border-[var(--k-border)] bg-[var(--k-bg-rail)] transition-[width] duration-150 md:sticky md:top-0 md:block md:h-screen ${collapsed ? "w-[64px]" : "w-[240px]"}`}
        >
          {renderSidebar(false)}
        </aside>

        {mobileMenuOpen && (
          <div className="fixed inset-0 z-[70] flex md:hidden">
            <div
              className="fixed inset-0 bg-[var(--k-backdrop)] backdrop-blur-xs"
              onClick={() => setMobileMenuOpen(false)}
              aria-hidden="true"
            />
            <div className="relative z-10 w-[272px] max-w-[85vw] border-r border-[var(--k-border)] bg-[var(--k-bg-rail)] shadow-[var(--k-shadow-modal)]">
              <button
                type="button"
                aria-label={msg("closeSidebar")}
                onClick={() => setMobileMenuOpen(false)}
                className="absolute top-2 right-2 z-20 inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
              {renderSidebar(true)}
            </div>
          </div>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-40 flex h-14 min-w-0 items-center justify-between gap-2 border-b border-[var(--k-border)] bg-[var(--k-header-bg)] px-3 backdrop-blur-md md:gap-4 md:px-4">
            <div className="flex min-w-0 flex-1 items-center gap-2 md:flex-none">
              <button
                ref={mobileMenuTriggerRef}
                type="button"
                aria-label={msg("openMenu")}
                aria-expanded={mobileMenuOpen}
                onClick={() => {
                  setOpenMenu(null);
                  setMobileMenuOpen(true);
                }}
                className={`${ICON_BTN} text-[var(--k-text)] md:hidden`}
              >
                <Menu className="h-4 w-4" aria-hidden="true" />
              </button>
              <span
                data-testid="mobile-topbar-title"
                className="min-w-[140px] flex-1 truncate text-[14px] font-semibold text-[var(--k-text)] md:hidden"
              >
                {mobilePageTitle}
              </span>
              <div ref={wsMenuRef} className="relative hidden min-w-0 md:block">
                <button
                  ref={wsTriggerRef}
                  type="button"
                  data-testid="workspace-switcher-trigger"
                  aria-haspopup="menu"
                  aria-expanded={openMenu === "ws"}
                  onClick={() => toggleMenu("ws")}
                  className="inline-flex h-9 max-w-[240px] items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 text-[12.5px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-accent-border)]"
                >
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full bg-[var(--k-accent)]"
                  />
                  <span className="truncate">{activeWorkspace.name}</span>
                  <ChevronDown
                    className="h-3.5 w-3.5 shrink-0 text-[var(--k-text-muted)]"
                    aria-hidden="true"
                  />
                </button>
                {openMenu === "ws" && (
                  <div
                    role="menu"
                    data-testid="workspace-switcher-menu"
                    className="absolute top-11 left-0 z-50 w-64 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-2 shadow-[var(--k-shadow-float)]"
                  >
                    <div
                      role="presentation"
                      className="px-2.5 py-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase"
                    >
                      {msg("workspaces")}
                    </div>
                    {workspaces.map((ws) => (
                      <button
                        key={ws.id}
                        role="menuitem"
                        type="button"
                        onClick={() => switchWorkspace(ws.id)}
                        className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left text-[13px] ${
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

            <button
              type="button"
              onClick={() => {
                setOpenMenu(null);
                setPaletteOpen(true);
              }}
              className="hidden h-9 max-w-md flex-1 items-center justify-between rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 text-[12.5px] text-[var(--k-text-muted)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text-secondary)] md:flex"
            >
              <span className="flex items-center gap-2 truncate">
                <Search
                  className="h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]"
                  aria-hidden="true"
                />
                <span className="truncate">{t.console.searchPlaceholder}</span>
              </span>
              <kbd className={KBD_CLS}>⌘K</kbd>
            </button>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                aria-label={msg("openPalette")}
                onClick={() => {
                  setOpenMenu(null);
                  setPaletteOpen(true);
                }}
                className={`${ICON_BTN} md:hidden`}
              >
                <Search className="h-4 w-4" aria-hidden="true" />
              </button>

              <div ref={notifRef} className="relative">
                <button
                  ref={notifTriggerRef}
                  type="button"
                  data-testid="notifications-trigger"
                  aria-label={msg("notifications")}
                  aria-haspopup="true"
                  aria-expanded={openMenu === "notif"}
                  onClick={() => toggleMenu("notif")}
                  className={`relative ${ICON_BTN}`}
                >
                  <Bell className="h-4 w-4" aria-hidden="true" />
                  {unreadCount > 0 && (
                    <span
                      aria-hidden="true"
                      className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-[var(--k-accent)] ring-2 ring-[var(--k-surface)]"
                    />
                  )}
                </button>
                {openMenu === "notif" && (
                  <div
                    role="region"
                    aria-label={msg("notifications")}
                    data-testid="notifications-popover"
                    className="absolute top-11 right-0 z-50 w-80 max-w-[calc(100vw-1.5rem)] rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-float)]"
                  >
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-[13px] font-semibold text-[var(--k-text)]">
                        {msg("notifications")}
                      </span>
                      {unreadCount > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            void markAllNotificationsRead(orgId)
                              .then(() => refreshRooms())
                              .catch(() => {
                                pushToast({
                                  tone: "error",
                                  title: msg("notifications"),
                                  description: msg("tryAgain"),
                                });
                              })
                          }
                          className="font-mono text-[11px] text-[var(--k-accent)] hover:underline"
                        >
                          {msg("markAllRead")}
                        </button>
                      )}
                    </div>
                    {notifications.length === 0 ? (
                      <div className="py-6 text-center text-[12.5px] text-[var(--k-text-muted)]">
                        {msg("allClear")}
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {notifications.map((n) => (
                          <Link
                            key={n.id}
                            to={n.href}
                            onClick={() => setOpenMenu(null)}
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

              {!mobileMenuOpen && (
                <div className="hidden md:flex">
                  <ThemeToggle compact />
                </div>
              )}

              <div ref={userMenuRef} className="relative hidden md:block">
                <button
                  ref={userTriggerRef}
                  type="button"
                  data-testid="user-menu-trigger"
                  aria-haspopup="true"
                  aria-expanded={openMenu === "user"}
                  onClick={() => toggleMenu("user")}
                  className="inline-flex h-9 items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 text-[12.5px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-accent-border)]"
                >
                  <span className="sr-only">{msg("accountMenuFor")} </span>
                  <span
                    aria-hidden="true"
                    className="flex h-6 w-6 items-center justify-center rounded-lg border border-[var(--k-violet-border)]/40 bg-[var(--k-violet-soft)] font-mono text-[11px] font-semibold text-[var(--k-violet)]"
                  >
                    {userInitials}
                  </span>
                  <span className="max-w-[110px] truncate">{user?.display_name ?? ""}</span>
                </button>
                {openMenu === "user" && (
                  <div
                    role="group"
                    aria-label={`${msg("accountMenuFor")} ${user?.display_name ?? ""}`.trim()}
                    data-testid="user-menu-popover"
                    className="absolute top-11 right-0 z-50 w-64 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-float)]"
                  >
                    <div className="border-b border-[var(--k-border)] pb-2.5">
                      <div className="truncate text-[13px] font-semibold text-[var(--k-text)]">
                        {user?.display_name}
                      </div>
                      <div className="truncate font-mono text-[11.5px] text-[var(--k-text-muted)]">
                        {activeWorkspace.name}
                      </div>
                    </div>
                    <div className="my-2">
                      {renderAccountLinks()}
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenu(null);
                          setShortcutsOpen(true);
                        }}
                        className={`w-full justify-between ${MENU_ITEM}`}
                      >
                        <span className="flex items-center gap-2">
                          <Keyboard className="h-4 w-4" aria-hidden="true" />
                          {msg("shortcuts")}
                        </span>
                        <kbd className={KBD_CLS}>?</kbd>
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleSignOut()}
                      className="flex w-full items-center gap-2 rounded-xl border-t border-[var(--k-border)] px-2.5 pt-2.5 pb-1.5 text-[13px] font-medium text-[var(--k-danger)] hover:bg-[var(--k-danger-soft)]"
                    >
                      <LogOut className="h-4 w-4" aria-hidden="true" />
                      {t.console.signOut}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </header>

          <main className="v8-console min-w-0 flex-1 pb-[calc(56px+env(safe-area-inset-bottom))] md:pb-0">
            <PageTransition>{children ?? <Outlet />}</PageTransition>
          </main>
        </div>

        <nav
          aria-label={msg("bottomNav")}
          data-testid="mobile-bottom-nav"
          className="fixed inset-x-0 bottom-0 z-40 flex h-[calc(56px+env(safe-area-inset-bottom))] items-stretch border-t border-[var(--k-border)] bg-[var(--k-surface-glass)] pb-[env(safe-area-inset-bottom)] backdrop-blur-md md:hidden"
        >
          {mobileBottomHubs.map((hub) => {
            const Icon = hub.icon;
            const active = hub.matchPrefixes.some((prefix) => location.pathname.startsWith(prefix));
            return (
              <Link
                key={hub.id}
                to={hub.to}
                aria-current={active ? "page" : undefined}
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

      <Modal
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        title={msg("paletteTitle")}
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
                ? paletteOptionId(paletteItems[paletteIndex].group, paletteItems[paletteIndex].id)
                : undefined
            }
            autoFocus
            aria-label={msg("paletteSearch")}
            value={paletteQuery}
            onChange={(e) => {
              setPaletteQuery(e.target.value);
              setPaletteIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setPaletteIndex((i) => (paletteItems.length ? (i + 1) % paletteItems.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setPaletteIndex((i) =>
                  paletteItems.length ? (i - 1 + paletteItems.length) % paletteItems.length : 0,
                );
              } else if (e.key === "Enter") {
                e.preventDefault();
                activatePaletteItem(paletteItems[paletteIndex] ?? paletteItems[0]);
              }
            }}
            placeholder={t.console.searchPlaceholder}
            className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 pr-3.5 pl-10 text-[16px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)] md:text-[14px]"
          />
        </div>
        <div
          id="command-palette-listbox"
          role="listbox"
          aria-label={msg("paletteResults")}
          className="mt-3 max-h-80 space-y-1 overflow-y-auto pr-0.5"
        >
          {searchingAsync && (
            <div
              role="status"
              className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12px] text-[var(--k-text-muted)]"
            >
              {msg("paletteSearching")}
            </div>
          )}
          {paletteItems.length === 0 && !searchingAsync ? (
            <div className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-6 text-center text-[13px] text-[var(--k-text-muted)]">
              {msg("paletteEmpty")}
            </div>
          ) : (
            paletteItems.map((item, idx) => {
              const selected = idx === paletteIndex;
              const ItemIcon = item.icon;
              return (
                <Fragment key={`${item.group}-${item.id}`}>
                  {item.group !== paletteItems[idx - 1]?.group && (
                    <div
                      role="presentation"
                      className={`px-2.5 pb-1 font-mono text-[10px] font-semibold tracking-[0.08em] text-[var(--k-text-muted)] uppercase ${idx === 0 ? "pt-0.5" : "mt-1 border-t border-[var(--k-border-subtle)] pt-2"}`}
                    >
                      {item.group}
                    </div>
                  )}
                  <button
                    id={paletteOptionId(item.group, item.id)}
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
                        className={`h-4 w-4 shrink-0 ${selected ? "text-[var(--k-accent)]" : "text-[var(--k-text-muted)]"}`}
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
                        <kbd className="rounded-md border border-[var(--k-border)] bg-[var(--k-surface)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--k-text-secondary)]">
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
              <kbd className={KBD_CLS}>↑↓</kbd>
              {msg("navigate")}
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className={KBD_CLS}>↵</kbd>
              {msg("open")}
            </span>
          </div>
          <span className="inline-flex items-center gap-1">
            <kbd className={KBD_CLS}>Esc</kbd>
            {msg("close")}
          </span>
        </div>
      </Modal>

      <Modal
        open={newRoomOpen}
        onClose={() => setNewRoomOpen(false)}
        title={msg("newRoomTitle")}
        subtitle={msg("newRoomSub")}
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
              aria-label={msg("roomNameLabel")}
              value={newRoomName}
              onChange={(e) => setNewRoomName(e.target.value)}
              placeholder={msg("roomPlaceholder")}
              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 pr-3.5 pl-10 font-mono text-[16px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)] md:text-[14px]"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setNewRoomOpen(false)}
              className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
            >
              {msg("cancel")}
            </button>
            <button
              type="submit"
              disabled={creatingRoom}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{msg(creatingRoom ? "creating" : "createRoom")}</span>
            </button>
          </div>
        </form>
      </Modal>

      <KeyboardShortcutsModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        title={t.console.shortcutsTitle}
      />
      <UpgradeRequiredModal />
    </ConsoleContext.Provider>
  );
}
