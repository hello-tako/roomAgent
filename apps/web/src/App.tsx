import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CreditCard,
  Cpu,
  Hash,
  Kanban,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  PanelRight,
  Plus,
  Rocket,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  UserPlus,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import {
  NavLink,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from "react-router-dom";
import {
  ApiError,
  createRoom,
  fetchMe,
  listEmployees,
  listLeases,
  listRooms,
  type EmployeeSummary,
} from "./api";
import { AgentFleetDeck } from "./components/AgentFleetDeck";
import { CommandPalette } from "./components/CommandPalette";
import { JoinCodeModal } from "./components/JoinCodeModal";
import { RoomTimeline } from "./components/RoomTimeline";
import { TaskBoard } from "./components/TaskBoard";
import { AgentAvatar, BrandMark } from "./components/ui/Primitives";
import { resolveAgentBrand, type AgentBrandId } from "./lib/agent-brands";
import { useTheme } from "./lib/theme";
import { useToast } from "./lib/toast";
import { AuthPages, OAuthCallback } from "./pages/AuthPages";
import {
  clearHuman,
  getHuman,
  humanExpired,
  setUnauthorizedHandler,
  subscribe,
  type HumanSession,
} from "./session";

const AdminConsolePage = lazy(() =>
  import("./pages/AdminConsolePage").then((m) => ({ default: m.AdminConsolePage })),
);
const SettingsPage = lazy(() =>
  import("./pages/SettingsPage").then((m) => ({ default: m.SettingsPage })),
);
const BillingPage = lazy(() =>
  import("./pages/BillingPage").then((m) => ({ default: m.BillingPage })),
);
const OnboardingWizardPage = lazy(() =>
  import("./pages/OnboardingWizardPage").then((m) => ({ default: m.OnboardingWizardPage })),
);

function useHumanSession(): HumanSession | null {
  const [session, setSession] = useState<HumanSession | null>(() => getHuman());
  useEffect(() => subscribe(() => setSession(getHuman())), []);
  return session && !humanExpired(session) ? session : null;
}

function PageFallback() {
  return (
    <div className="flex flex-1 items-center justify-center p-8">
      <div className="w-full max-w-md space-y-3">
        <div className="skeleton h-6 w-48" />
        <div className="skeleton h-28 w-full" />
      </div>
    </div>
  );
}

export function App() {
  const session = useHumanSession();
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState(false);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setSessionExpiredNotice(true);
    });
    return () => setUnauthorizedHandler(() => undefined);
  }, []);

  if (!session) {
    return (
      <Routes>
        <Route
          path="/auth/callback"
          element={<OAuthCallback onSignedIn={() => setSessionExpiredNotice(false)} />}
        />
        <Route
          path="/login"
          element={
            <AuthPages
              view="login"
              sessionExpired={sessionExpiredNotice}
              onSignedIn={() => setSessionExpiredNotice(false)}
            />
          }
        />
        <Route
          path="/signup"
          element={
            <AuthPages
              view="signup"
              sessionExpired={sessionExpiredNotice}
              onSignedIn={() => setSessionExpiredNotice(false)}
            />
          }
        />
        <Route
          path="/forgot-password"
          element={
            <AuthPages
              view="forgot-password"
              sessionExpired={sessionExpiredNotice}
              onSignedIn={() => setSessionExpiredNotice(false)}
            />
          }
        />
        <Route
          path="*"
          element={
            <AuthPages
              view="login"
              sessionExpired={sessionExpiredNotice}
              onSignedIn={() => setSessionExpiredNotice(false)}
            />
          }
        />
      </Routes>
    );
  }

  return <ConsoleShell session={session} />;
}

function ConsoleShell({ session }: { session: HumanSession }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { theme, toggleTheme } = useTheme();
  const { pushToast } = useToast();

  const [newRoomName, setNewRoomName] = useState("");
  const [joinOpen, setJoinOpen] = useState(false);
  const [joinInitialPreset, setJoinInitialPreset] = useState<AgentBrandId>("claude");
  const [joinInitialEmployeeId, setJoinInitialEmployeeId] = useState<string | undefined>(undefined);
  const [fleetDeckOpen, setFleetDeckOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [showRightPanel, setShowRightPanel] = useState(true);
  const [activeTab, setActiveTab] = useState<"timeline" | "tasks">("timeline");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [createTaskOpen, setCreateTaskOpen] = useState(false);
  const newRoomInputRef = useRef<HTMLInputElement | null>(null);

  const meQuery = useQuery({
    queryKey: ["me", session.orgId],
    queryFn: () => fetchMe(session.orgId),
  });

  const roomsQuery = useQuery({
    queryKey: ["rooms", session.orgId],
    queryFn: () => listRooms(session.orgId),
  });

  const employeesQuery = useQuery({
    queryKey: ["employees", session.orgId],
    queryFn: () => listEmployees(session.orgId),
    refetchInterval: 10_000,
  });

  const activeRoomMatch = location.pathname.match(/^\/rooms\/([^/]+)/);
  const currentRoomId = activeRoomMatch?.[1] ?? null;
  const leaseRoom = meQuery.data?.owner ? undefined : (currentRoomId ?? undefined);
  const orgLeasesQuery = useQuery({
    queryKey: ["leases", session.orgId, leaseRoom ?? "org"],
    enabled: Boolean(
      meQuery.data && (meQuery.data.owner || leaseRoom || location.pathname === "/admin"),
    ),
    retry: false,
    queryFn: () => listLeases(session.orgId, leaseRoom),
    refetchInterval: 10_000,
  });

  const createRoomMutation = useMutation({
    mutationFn: (name: string) => createRoom(session.orgId, name, null),
    onSuccess: (created) => {
      setNewRoomName("");
      setMobileNavOpen(false);
      pushToast({ tone: "success", title: `Created #${created.name}` });
      void queryClient.invalidateQueries({ queryKey: ["rooms", session.orgId] });
      void navigate(`/rooms/${created.id}`);
    },
    onError: (err) => {
      pushToast({
        tone: "error",
        title: "Could not create room",
        description: err instanceof Error ? err.message : "Request failed.",
      });
    },
  });

  const rooms = roomsQuery.data?.items ?? [];
  const employees = employeesQuery.data?.items ?? [];
  const orgName = meQuery.data?.organization.name ?? "Kumiro";
  const userDisplayName = meQuery.data?.display_name ?? session.displayName;
  const permissions = meQuery.data?.permissions ?? [];
  const isOwner = meQuery.data?.owner ?? false;

  const leaseCountByEmployee = useMemo(() => {
    const map = new Map<string, number>();
    for (const lease of orgLeasesQuery.data?.leases ?? []) {
      if (lease.status.toLowerCase() !== "released") {
        map.set(lease.employee_id, (map.get(lease.employee_id) ?? 0) + lease.paths.length);
      }
    }
    return map;
  }, [orgLeasesQuery.data?.leases]);

  const currentRoomName = rooms.find((r) => r.id === currentRoomId)?.name;
  const isRoomRoute = Boolean(currentRoomId);

  function openJoinWithPreset(preset: AgentBrandId = "claude", empId?: string) {
    setJoinInitialPreset(preset);
    setJoinInitialEmployeeId(empId);
    setJoinOpen(true);
  }

  const sidebarContent = (
    <div className="flex h-full flex-col">
      {/* Brand + Org header */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <BrandMark size={28} />
          <div className="min-w-0">
            <div className="truncate text-[14.5px] font-semibold tracking-tight text-[var(--text-primary)]">
              Kumiro
            </div>
            <div className="truncate text-[11.5px] text-[var(--text-muted)]">{orgName}</div>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setMobileNavOpen(false)}
          aria-label="Close sidebar"
          className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] lg:hidden"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Rooms, SaaS Management, & Agents scrollable nav */}
      <div className="flex-1 space-y-5 overflow-y-auto px-3 py-4">
        {/* Rooms list */}
        <div>
          <div className="mb-1.5 flex items-center justify-between px-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
            <span>Rooms ({rooms.length})</span>
          </div>

          {roomsQuery.isLoading ? (
            <div className="space-y-1.5 px-1">
              <div className="skeleton h-8 w-full" />
              <div className="skeleton h-8 w-full" />
            </div>
          ) : (
            <ul className="m-0 list-none space-y-0.5 p-0">
              {rooms.map((room) => (
                <li key={room.id}>
                  <NavLink
                    to={`/rooms/${room.id}`}
                    onClick={() => {
                      setSelectedTaskId(null);
                      setMobileNavOpen(false);
                    }}
                    className={({ isActive }) =>
                      `flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[14px] no-underline transition-colors ${
                        isActive
                          ? "bg-[var(--accent-soft)] font-semibold text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--accent-border)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`
                    }
                  >
                    <Hash className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                    <span className="truncate">{room.name}</span>
                  </NavLink>
                </li>
              ))}
            </ul>
          )}

          {/* Create room inline form */}
          <form
            className="mt-2.5 flex items-center gap-1.5 px-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (newRoomName.trim()) {
                createRoomMutation.mutate(newRoomName.trim());
              }
            }}
          >
            <input
              ref={newRoomInputRef}
              type="text"
              placeholder="New room name"
              value={newRoomName}
              onChange={(e) => setNewRoomName(e.target.value)}
              aria-label="New room name"
              className="min-w-0 flex-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)]"
            />
            <button
              type="submit"
              aria-label="Create room"
              disabled={createRoomMutation.isPending || !newRoomName.trim()}
              className="inline-flex h-8 shrink-0 items-center justify-center rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </form>
        </div>

        {/* Workspace & SaaS Management Links */}
        <div>
          <div className="mb-1.5 px-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
            Workspace
          </div>
          <ul className="m-0 list-none space-y-0.5 p-0">
            <li>
              <NavLink
                to="/admin"
                data-testid="nav-admin"
                onClick={() => setMobileNavOpen(false)}
                className={({ isActive }) =>
                  `flex items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] no-underline transition-colors ${
                    isActive
                      ? "bg-[var(--bg-active)] font-semibold text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`
                }
              >
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                <span>Admin Center</span>
              </NavLink>
            </li>
            <li>
              <NavLink
                to="/settings"
                data-testid="nav-settings"
                onClick={() => setMobileNavOpen(false)}
                className={({ isActive }) =>
                  `flex items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] no-underline transition-colors ${
                    isActive
                      ? "bg-[var(--bg-active)] font-semibold text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`
                }
              >
                <Settings className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />
                <span>Console Settings</span>
              </NavLink>
            </li>
            <li>
              <NavLink
                to="/billing"
                data-testid="nav-billing"
                onClick={() => setMobileNavOpen(false)}
                className={({ isActive }) =>
                  `flex items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] no-underline transition-colors ${
                    isActive
                      ? "bg-[var(--bg-active)] font-semibold text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`
                }
              >
                <CreditCard className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />
                <span>Billing</span>
              </NavLink>
            </li>
            <li>
              <NavLink
                to="/onboarding"
                data-testid="nav-onboarding"
                onClick={() => setMobileNavOpen(false)}
                className={({ isActive }) =>
                  `flex items-center gap-2 rounded-md px-2.5 py-1.5 text-[13px] no-underline transition-colors ${
                    isActive
                      ? "bg-[var(--bg-active)] font-semibold text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`
                }
              >
                <Rocket className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />
                <span>Onboarding Guide</span>
              </NavLink>
            </li>
          </ul>
        </div>

        {/* Agents online list with canonical logos & runtime badges */}
        <div>
          <div className="mb-2 flex items-center justify-between px-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
            <span>
              Agents online ({employees.filter((e) => e.online).length}/{employees.length})
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setFleetDeckOpen(true)}
                title="Open Agent Fleet & Runtime Matrix"
                className="rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)] hover:bg-[var(--accent-soft)]"
              >
                Fleet
              </button>
              <button
                type="button"
                onClick={() => openJoinWithPreset("claude")}
                aria-label="Invite agent"
                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="space-y-1">
            {[...employees]
              .sort((a, b) => Number(b.online) - Number(a.online))
              .map((emp) => {
                const leasesCount = leaseCountByEmployee.get(emp.id) ?? 0;
                const brand = resolveAgentBrand(emp.display_name, emp.id);
                return (
                  <div
                    key={emp.id}
                    onClick={() => setFleetDeckOpen(true)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") setFleetDeckOpen(true);
                    }}
                    className="group flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <AgentAvatar
                      employeeId={emp.id}
                      name={emp.display_name}
                      size="md"
                      showOnlineRing={emp.online}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
                        {emp.display_name}
                      </div>
                      <div className="truncate text-[11.5px] text-[var(--text-muted)]">
                        {brand.shortName}
                      </div>
                    </div>
                    <span className="shrink-0 text-[11.5px] text-[var(--text-muted)] tabular-nums">
                      {leasesCount} {leasesCount === 1 ? "lease" : "leases"}
                    </span>
                  </div>
                );
              })}
          </div>
        </div>
      </div>

      {/* Bottom Invite & Fleet Actions */}
      <div className="space-y-2 border-t border-[var(--border-subtle)] p-3">
        <button
          type="button"
          onClick={() => setFleetDeckOpen(true)}
          data-testid="open-fleet-deck"
          className="flex w-full items-center justify-between rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>Agent Fleet &amp; Runtimes</span>
          </span>
          <span className="font-mono text-[10.5px] text-[var(--text-muted)]">10</span>
        </button>

        <button
          type="button"
          onClick={() => openJoinWithPreset("claude")}
          style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
          className="flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-[13px] font-semibold hover:opacity-90"
        >
          <UserPlus className="h-4 w-4" />
          Generate join code
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Desktop Left Sidebar */}
      <aside className="hidden w-[264px] shrink-0 border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] lg:block">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer Sidebar (<1024px) */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/60"
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-[274px] max-w-[85vw] border-r border-[var(--border-default)] bg-[var(--bg-sidebar)]">
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main workspace column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Global Topbar (D2) */}
        <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation sidebar"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] lg:hidden"
            >
              <Menu className="h-4 w-4" />
            </button>

            {isRoomRoute ? (
              <div className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab("timeline");
                    setSelectedTaskId(null);
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[12.5px] font-medium transition-colors ${
                    activeTab === "timeline"
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  <span>Room</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("tasks")}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[12.5px] font-medium transition-colors ${
                    activeTab === "tasks"
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Kanban className="h-3.5 w-3.5" />
                  <span>Tasks &amp; Approvals</span>
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
                {location.pathname.startsWith("/admin")
                  ? "Admin Control Center"
                  : location.pathname.startsWith("/settings")
                    ? "Console Settings"
                    : location.pathname.startsWith("/billing")
                      ? "Billing"
                      : "Workspace Onboarding"}
              </div>
            )}
          </div>

          {/* Center Cmd+K Search Trigger */}
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            data-testid="cmd-k-trigger"
            aria-label="Open command palette (Cmd+K)"
            className="hidden max-w-sm flex-1 items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12.5px] text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] md:flex"
          >
            <span className="flex items-center gap-2 truncate">
              <Search className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">Search rooms, admin, settings, or runtimes…</span>
            </span>
            <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px]">
              ⌘K
            </kbd>
          </button>

          {/* Right Controls: Agent Fleet Deck, Theme Toggle, Context Panel Toggle, User Menu */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open command palette"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-default)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:hidden"
            >
              <Search className="h-4 w-4" />
            </button>

            <button
              type="button"
              onClick={() => setFleetDeckOpen(true)}
              aria-label="Open Agent Fleet Deck"
              title="Agent Fleet & Runtime Matrix"
              className="hidden h-8 items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2.5 text-[12px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] sm:inline-flex"
            >
              <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
              <span>Fleet</span>
            </button>

            <button
              type="button"
              onClick={toggleTheme}
              data-testid="theme-toggle"
              aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>

            {isRoomRoute && (
              <button
                type="button"
                onClick={() => setShowRightPanel((prev) => !prev)}
                aria-label={showRightPanel ? "Hide context panel" : "Show context panel"}
                className={`inline-flex h-8 w-8 items-center justify-center rounded-md border transition-colors ${
                  showRightPanel
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-default)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                <PanelRight className="h-4 w-4" />
              </button>
            )}

            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  aria-label={`Account menu for ${userDisplayName}`}
                  className="inline-flex items-center gap-2 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] py-1 pr-2.5 pl-1.5 text-[12.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <AgentAvatar
                    employeeId={meQuery.data?.user_id ?? "human"}
                    name={userDisplayName}
                    size="xs"
                    isHuman
                  />
                  <span className="hidden max-w-[110px] truncate sm:inline">{userDisplayName}</span>
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={6}
                  style={{ boxShadow: "var(--shadow-dropdown)" }}
                  className="z-50 min-w-[205px] rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 text-[13px]"
                >
                  <div className="px-2.5 py-1.5 text-[11.5px] text-[var(--text-muted)]">
                    Signed in as{" "}
                    <strong className="text-[var(--text-primary)]">{userDisplayName}</strong>
                  </div>
                  <DropdownMenu.Separator className="my-1 h-px bg-[var(--border-subtle)]" />
                  <DropdownMenu.Item
                    onSelect={() => void navigate("/admin")}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[var(--text-secondary)] outline-none hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <ShieldCheck className="h-3.5 w-3.5 text-[var(--accent)]" />
                    Admin Center
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={() => void navigate("/settings")}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[var(--text-secondary)] outline-none hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Settings className="h-3.5 w-3.5" />
                    Console Settings
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={() => void navigate("/onboarding")}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[var(--text-secondary)] outline-none hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <Rocket className="h-3.5 w-3.5" />
                    Onboarding Guide
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator className="my-1 h-px bg-[var(--border-subtle)]" />
                  <DropdownMenu.Item
                    onSelect={() => {
                      clearHuman();
                      void navigate("/login");
                    }}
                    className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-[var(--status-danger-fg)] outline-none hover:bg-[var(--status-danger-bg)]"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    Sign out
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </header>

        {/* Active Route View */}
        <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <Suspense fallback={<PageFallback />}>
            <Routes>
              <Route
                path="/"
                element={
                  rooms[0] ? (
                    <Navigate to={`/rooms/${rooms[0].id}`} replace />
                  ) : (
                    <div className="flex flex-1 items-center justify-center p-6 text-[13.5px] text-[var(--text-muted)]">
                      Create or select a room from the sidebar to begin.
                    </div>
                  )
                }
              />
              <Route
                path="/rooms/:roomId"
                element={
                  <RoomWorkspace
                    orgId={session.orgId}
                    employees={employees}
                    canApproveArtifacts={isOwner || permissions.includes("artifact.approve")}
                    currentUserId={meQuery.data?.user_id}
                    tab={activeTab}
                    showRightPanel={showRightPanel}
                    onToggleRightPanel={() => setShowRightPanel((prev) => !prev)}
                    selectedTaskId={selectedTaskId}
                    onSelectTask={(taskId) => {
                      setSelectedTaskId(taskId);
                      if (taskId) setActiveTab("tasks");
                    }}
                    createTaskOpen={createTaskOpen}
                    onCreateTaskOpenChange={setCreateTaskOpen}
                    onOpenJoin={() => openJoinWithPreset("claude")}
                  />
                }
              />
              <Route
                path="/admin"
                element={
                  <AdminConsolePage
                    orgId={session.orgId}
                    me={meQuery.data}
                    rooms={rooms}
                    employees={employees}
                    leaseStatus={
                      orgLeasesQuery.isError
                        ? orgLeasesQuery.error instanceof ApiError &&
                          orgLeasesQuery.error.status === 403
                          ? "forbidden"
                          : "error"
                        : orgLeasesQuery.isPending
                          ? "loading"
                          : "ready"
                    }
                    leases={orgLeasesQuery.data?.leases ?? []}
                    onOpenJoinWithPreset={(preset, empId) => openJoinWithPreset(preset, empId)}
                  />
                }
              />
              <Route
                path="/settings"
                element={
                  <SettingsPage
                    orgId={session.orgId}
                    me={meQuery.data}
                    sessionExpiresAt={session.expiresAt}
                    onOpenFleetDeck={() => setFleetDeckOpen(true)}
                  />
                }
              />
              <Route
                path="/billing"
                element={<BillingPage orgId={session.orgId} isOwner={isOwner} />}
              />
              <Route
                path="/onboarding"
                element={
                  <OnboardingWizardPage
                    orgId={session.orgId}
                    me={meQuery.data}
                    rooms={rooms}
                    employees={employees}
                    onOpenJoinWithPreset={(preset, empId) => openJoinWithPreset(preset, empId)}
                  />
                }
              />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </main>
      </div>

      {/* Invite Agent Modal (D6) */}
      {joinOpen && (
        <JoinCodeModal
          orgId={session.orgId}
          roomId={currentRoomId}
          roomName={currentRoomName}
          employees={employees}
          initialPreset={joinInitialPreset}
          initialEmployeeId={joinInitialEmployeeId}
          onClose={() => setJoinOpen(false)}
          onMemberAdded={() => {
            void queryClient.invalidateQueries({ queryKey: ["room", session.orgId] });
            void queryClient.invalidateQueries({ queryKey: ["employees", session.orgId] });
          }}
        />
      )}

      {/* Agent Fleet & Runtime Architecture Deck */}
      <AgentFleetDeck
        open={fleetDeckOpen}
        onOpenChange={setFleetDeckOpen}
        orgId={session.orgId}
        employees={employees}
        leases={orgLeasesQuery.data?.leases ?? []}
        onInviteWithPreset={(preset, empId) => openJoinWithPreset(preset, empId)}
      />

      {/* Command Palette (Cmd+K) */}
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        rooms={rooms}
        permissions={permissions}
        isOwner={isOwner}
        onSelectRoom={(roomId) => {
          setSelectedTaskId(null);
          void navigate(`/rooms/${roomId}`);
        }}
        onCreateTask={() => {
          setActiveTab("tasks");
          setSelectedTaskId(null);
          setCreateTaskOpen(true);
        }}
        onInviteAgent={() => openJoinWithPreset("claude")}
        onOpenFleetDeck={() => setFleetDeckOpen(true)}
        onCreateRoom={() => {
          setMobileNavOpen(true);
          window.setTimeout(() => newRoomInputRef.current?.focus(), 50);
        }}
        onOpenAdmin={() => void navigate("/admin")}
        onOpenSettings={() => void navigate("/settings")}
        onOpenOnboarding={() => void navigate("/onboarding")}
      />
    </div>
  );
}

function RoomWorkspace({
  orgId,
  employees,
  canApproveArtifacts,
  currentUserId,
  tab,
  showRightPanel,
  onToggleRightPanel,
  selectedTaskId,
  onSelectTask,
  createTaskOpen,
  onCreateTaskOpenChange,
  onOpenJoin,
}: {
  orgId: string;
  employees: EmployeeSummary[];
  canApproveArtifacts: boolean;
  currentUserId?: string | null;
  tab: "timeline" | "tasks";
  showRightPanel: boolean;
  onToggleRightPanel: () => void;
  selectedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
  createTaskOpen: boolean;
  onCreateTaskOpenChange: (open: boolean) => void;
  onOpenJoin: () => void;
}) {
  const { roomId } = useParams();
  if (!roomId) return null;

  if (tab === "timeline") {
    return (
      <RoomTimeline
        orgId={orgId}
        roomId={roomId}
        showRightPanel={showRightPanel}
        onOpenJoin={onOpenJoin}
        onSelectTask={(taskId) => onSelectTask(taskId)}
      />
    );
  }

  return (
    <TaskBoard
      orgId={orgId}
      roomId={roomId}
      employees={employees}
      canApproveArtifacts={canApproveArtifacts}
      currentUserId={currentUserId}
      showRightPanel={showRightPanel}
      onToggleRightPanel={onToggleRightPanel}
      selectedTaskId={selectedTaskId}
      onSelectTask={onSelectTask}
      createDialogOpen={createTaskOpen}
      onCreateDialogOpenChange={onCreateTaskOpenChange}
    />
  );
}
