import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Hash,
  Kanban,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  PanelRight,
  Plus,
  Search,
  Sun,
  UserPlus,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { NavLink, Navigate, Route, Routes, useNavigate, useParams } from "react-router-dom";
import {
  bootstrapLocalFixture,
  createHumanSession,
  createRoom,
  fetchMe,
  listAccessOrganizations,
  listEmployees,
  listLeases,
  listRooms,
  type EmployeeSummary,
} from "./api";
import { CommandPalette } from "./components/CommandPalette";
import { JoinCodeModal } from "./components/JoinCodeModal";
import { RoomTimeline } from "./components/RoomTimeline";
import { TaskBoard } from "./components/TaskBoard";
import { AgentAvatar, BrandMark, ErrorBanner } from "./components/ui/Primitives";
import { useTheme } from "./lib/theme";
import { useToast } from "./lib/toast";
import {
  clearHuman,
  getHuman,
  humanExpired,
  setHuman,
  setUnauthorizedHandler,
  subscribe,
  type HumanSession,
} from "./session";

const LOCAL_FIXTURE = import.meta.env.VITE_LOCAL_FIXTURE === "true";

function useHumanSession(): HumanSession | null {
  const [session, setSession] = useState<HumanSession | null>(() => getHuman());
  useEffect(() => subscribe(() => setSession(getHuman())), []);
  return session && !humanExpired(session) ? session : null;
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
      <AuthGate
        sessionExpired={sessionExpiredNotice}
        onSignedIn={() => setSessionExpiredNotice(false)}
      />
    );
  }

  return <ConsoleShell session={session} />;
}

function AuthGate({
  sessionExpired,
  onSignedIn,
}: {
  sessionExpired: boolean;
  onSignedIn: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [orgs, setOrgs] = useState<Array<{ id: string; name: string; status: string }>>([]);

  useEffect(() => {
    if (LOCAL_FIXTURE && !sessionExpired) {
      let active = true;
      setBusy(true);
      bootstrapLocalFixture()
        .then((res) => {
          if (!active) return;
          setHuman({
            orgId: res.organization.id,
            token: res.human.token,
            expiresAt: res.human.expires_at,
            displayName: res.human.display_name,
          });
          onSignedIn();
        })
        .catch((err: unknown) => {
          if (!active) return;
          setError(err instanceof Error ? err.message : "Local fixture bootstrap failed.");
        })
        .finally(() => {
          if (active) setBusy(false);
        });
      return () => {
        active = false;
      };
    }

    if (!LOCAL_FIXTURE) {
      listAccessOrganizations()
        .then((res) => setOrgs(res.organizations))
        .catch((err: unknown) => {
          setError(err instanceof Error ? err.message : "Could not load Cloudflare Access orgs.");
        });
    }
    return undefined;
  }, [sessionExpired, onSignedIn]);

  async function signInLocal() {
    setBusy(true);
    setError(null);
    try {
      const res = await bootstrapLocalFixture();
      setHuman({
        orgId: res.organization.id,
        token: res.human.token,
        expiresAt: res.human.expires_at,
        displayName: res.human.display_name,
      });
      onSignedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Local fixture bootstrap failed.");
    } finally {
      setBusy(false);
    }
  }

  async function signInAccess(orgId: string) {
    setBusy(true);
    setError(null);
    try {
      const created = await createHumanSession(orgId);
      setHuman({
        orgId,
        token: created.token,
        expiresAt: created.expires_at,
        displayName: "Operator",
      });
      const me = await fetchMe(orgId);
      setHuman({
        orgId,
        token: created.token,
        expiresAt: created.expires_at,
        displayName: me.display_name,
      });
      onSignedIn();
    } catch (err) {
      clearHuman();
      setError(err instanceof Error ? err.message : "Sign-in failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] px-4 py-10">
      <div className="w-full max-w-md rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-7 shadow-xl">
        <div className="flex items-center gap-3">
          <BrandMark size={32} />
          <div>
            <h1 className="m-0 text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
              roomAgent Console
            </h1>
            <p className="m-0 text-[12.5px] text-[var(--text-muted)]">
              {LOCAL_FIXTURE
                ? "Local fixture mode · bearer stays in memory only"
                : "Sign in with your Cloudflare Access organization"}
            </p>
          </div>
        </div>

        <div className="mt-5 space-y-3">
          {sessionExpired && (
            <ErrorBanner message="Your session expired (401 / NO_JWT). Sign in again to continue." />
          )}
          {error && <ErrorBanner message={error} />}

          {LOCAL_FIXTURE ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void signInLocal()}
              style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
              className="w-full rounded-lg px-4 py-2.5 text-[13.5px] font-semibold hover:opacity-90 disabled:opacity-50"
            >
              {busy ? "Bootstrapping local demo…" : "Enter local demo"}
            </button>
          ) : (
            <div className="space-y-2">
              {orgs.length === 0 ? (
                <div className="rounded-lg border border-dashed border-[var(--border-default)] p-4 text-center text-[12.5px] text-[var(--text-muted)]">
                  No organizations available for this Cloudflare Access identity.
                </div>
              ) : (
                orgs.map((org) => (
                  <button
                    key={org.id}
                    type="button"
                    disabled={busy}
                    onClick={() => void signInAccess(org.id)}
                    style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                    className="w-full rounded-lg px-4 py-2.5 text-[13.5px] font-semibold hover:opacity-90 disabled:opacity-50"
                  >
                    Sign in to {org.name}
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ConsoleShell({ session }: { session: HumanSession }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { theme, toggleTheme } = useTheme();
  const { pushToast } = useToast();

  const [newRoomName, setNewRoomName] = useState("");
  const [joinOpen, setJoinOpen] = useState(false);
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

  const orgLeasesQuery = useQuery({
    queryKey: ["leases", session.orgId, "org"],
    queryFn: () => listLeases(session.orgId),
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
  const orgName = meQuery.data?.organization.name ?? "roomAgent";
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

  const activeRoomMatch = window.location.pathname.match(/^\/rooms\/([^/]+)/);
  const currentRoomId = activeRoomMatch?.[1] ?? null;
  const currentRoomName = rooms.find((r) => r.id === currentRoomId)?.name;

  const sidebarContent = (
    <div className="flex h-full flex-col">
      {/* Brand + Org header */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <BrandMark size={26} />
          <div className="min-w-0">
            <div className="truncate text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
              roomAgent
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

      {/* Rooms & Agents scrollable nav */}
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
                      `flex items-center gap-2 rounded-md px-2.5 py-1.5 text-[13.5px] no-underline transition-colors ${
                        isActive
                          ? "bg-[var(--bg-active)] font-semibold text-[var(--text-primary)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`
                    }
                  >
                    <Hash className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />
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

        {/* Agents online list matching Mockup #2 */}
        <div>
          <div className="mb-2 flex items-center justify-between px-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
            <span>Agents ({employees.length})</span>
            <button
              type="button"
              onClick={() => setJoinOpen(true)}
              aria-label="Invite agent"
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="space-y-1">
            {employees.map((emp) => {
              const leasesCount = leaseCountByEmployee.get(emp.id) ?? 0;
              return (
                <div
                  key={emp.id}
                  className="flex items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-[var(--bg-hover)]"
                >
                  <AgentAvatar employeeId={emp.id} name={emp.display_name} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{
                          backgroundColor: emp.online
                            ? "var(--status-success)"
                            : "var(--status-idle)",
                        }}
                      />
                      <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                        {emp.display_name}
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      {leasesCount} {leasesCount === 1 ? "lease" : "leases"}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Bottom Invite CTA */}
      <div className="border-t border-[var(--border-subtle)] p-3">
        <button
          type="button"
          onClick={() => setJoinOpen(true)}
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
      <aside className="hidden w-[250px] shrink-0 border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] lg:block">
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
          <aside className="relative z-10 w-[270px] max-w-[85vw] border-r border-[var(--border-default)] bg-[var(--bg-sidebar)]">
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
              <span className="truncate">Search rooms, tasks, or actions…</span>
            </span>
            <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px]">
              ⌘K
            </kbd>
          </button>

          {/* Right Controls: Theme Toggle, Context Panel Toggle, User Menu */}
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
              onClick={toggleTheme}
              data-testid="theme-toggle"
              aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>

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
                  className="z-50 min-w-[180px] rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 text-[13px]"
                >
                  <div className="px-2.5 py-1.5 text-[11.5px] text-[var(--text-muted)]">
                    Signed in as{" "}
                    <strong className="text-[var(--text-primary)]">{userDisplayName}</strong>
                  </div>
                  <DropdownMenu.Separator className="my-1 h-px bg-[var(--border-subtle)]" />
                  <DropdownMenu.Item
                    onSelect={() => clearHuman()}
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
                  onOpenJoin={() => setJoinOpen(true)}
                />
              }
            />
          </Routes>
        </main>
      </div>

      {/* Invite Agent Modal (D6) */}
      {joinOpen && (
        <JoinCodeModal
          orgId={session.orgId}
          roomId={currentRoomId}
          roomName={currentRoomName}
          employees={employees}
          onClose={() => setJoinOpen(false)}
          onMemberAdded={() => {
            void queryClient.invalidateQueries({ queryKey: ["room", session.orgId] });
            void queryClient.invalidateQueries({ queryKey: ["employees", session.orgId] });
          }}
        />
      )}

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
        onInviteAgent={() => setJoinOpen(true)}
        onCreateRoom={() => {
          setMobileNavOpen(true);
          window.setTimeout(() => newRoomInputRef.current?.focus(), 50);
        }}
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
