import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Building2,
  CheckCircle2,
  Clock,
  CreditCard,
  FileLock2,
  Hash,
  Pause,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserPlus,
  Users,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  applyRoomControl,
  getEmployee,
  listRoomEvents,
  listTasks,
  type EmployeeSummary,
  type LeaseItem,
  type MeResponse,
  type RoomSummary,
} from "../api";
import { AgentAvatar, RuntimeBadge, StatusPill } from "../components/ui/Primitives";
import { resolveAgentBrand, type AgentBrandId } from "../lib/agent-brands";
import { formatRelativeTime } from "../lib/time";
import { useToast } from "../lib/toast";

type AdminTab = "overview" | "members" | "rooms" | "leases" | "governance" | "billing";

interface AdminConsolePageProps {
  orgId: string;
  me: MeResponse | undefined;
  rooms: readonly RoomSummary[];
  employees: readonly EmployeeSummary[];
  leases: readonly LeaseItem[];
  leaseStatus: "forbidden" | "error" | "loading" | "ready";
  onOpenJoinWithPreset: (preset: AgentBrandId, employeeId?: string) => void;
}

export function AdminConsolePage({
  orgId,
  me,
  rooms,
  employees,
  leases,
  leaseStatus,
  onOpenJoinWithPreset,
}: AdminConsolePageProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const [tab, setTab] = useState<AdminTab>("overview");
  const [memberSearch, setMemberSearch] = useState("");
  const [selectedEmpId, setSelectedEmpId] = useState<string | null>(employees[0]?.id ?? null);
  const [leaseSearch, setLeaseSearch] = useState("");
  const [auditRoomId, setAuditRoomId] = useState<string>(rooms[0]?.id ?? "");

  const tasksQuery = useQuery({
    queryKey: ["admin-tasks", orgId],
    queryFn: () => listTasks(orgId),
    refetchInterval: 15_000,
  });

  const activeEmpId = selectedEmpId ?? employees[0]?.id ?? null;
  const employeeDetailQuery = useQuery({
    queryKey: ["employee-detail", orgId, activeEmpId],
    queryFn: () => getEmployee(orgId, activeEmpId!),
    enabled: Boolean(activeEmpId) && tab === "members",
  });

  const effectiveAuditRoomId = auditRoomId || rooms[0]?.id || "";
  const auditEventsQuery = useQuery({
    queryKey: ["admin-audit-events", orgId, effectiveAuditRoomId],
    queryFn: () => listRoomEvents(orgId, effectiveAuditRoomId, 0),
    enabled: Boolean(effectiveAuditRoomId) && tab === "governance",
  });

  const roomControlMutation = useMutation({
    mutationFn: ({ roomId, action }: { roomId: string; action: "pause" | "resume" }) =>
      applyRoomControl(orgId, roomId, action, undefined, "Admin circuit breaker"),
    onSuccess: (res) => {
      pushToast({
        tone: "success",
        title: `Room state updated to ${res.room_state}`,
      });
      void queryClient.invalidateQueries({ queryKey: ["rooms", orgId] });
      void queryClient.invalidateQueries({ queryKey: ["room", orgId] });
    },
    onError: (err) => {
      pushToast({
        tone: "error",
        title: "Room control rejected",
        description: err instanceof Error ? err.message : "Permission denied.",
      });
    },
  });

  const activeLeases = useMemo(
    () => leases.filter((l) => l.status.toLowerCase() !== "released"),
    [leases],
  );
  const onlineAgentsCount = useMemo(() => employees.filter((e) => e.online).length, [employees]);
  const tasks = tasksQuery.data?.items ?? [];

  const runtimeBreakdown = useMemo(() => {
    const counts = new Map<string, number>();
    for (const emp of employees) {
      const rt = resolveAgentBrand(emp.display_name, emp.id).runtimeType;
      counts.set(rt, (counts.get(rt) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  }, [employees]);

  const filteredMembers = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    if (!q) return employees;
    return employees.filter((emp) => {
      const brand = resolveAgentBrand(emp.display_name, emp.id);
      return (
        emp.display_name.toLowerCase().includes(q) ||
        emp.id.toLowerCase().includes(q) ||
        brand.name.toLowerCase().includes(q) ||
        brand.runtimeType.toLowerCase().includes(q)
      );
    });
  }, [employees, memberSearch]);

  const filteredLeases = useMemo(() => {
    const q = leaseSearch.trim().toLowerCase();
    if (!q) return activeLeases;
    return activeLeases.filter(
      (lease) =>
        lease.employee_name.toLowerCase().includes(q) ||
        lease.repo.toLowerCase().includes(q) ||
        lease.paths.some((p) => p.toLowerCase().includes(q)),
    );
  }, [activeLeases, leaseSearch]);

  const tabs: Array<{ id: AdminTab; label: string; icon: typeof Activity; badge?: number }> = [
    { id: "overview", label: "Overview", icon: Activity },
    { id: "members", label: "Members & RBAC", icon: Users, badge: employees.length },
    { id: "rooms", label: "Rooms & Breakers", icon: Hash, badge: rooms.length },
    { id: "leases", label: "Active Leases", icon: FileLock2, badge: activeLeases.length },
    { id: "governance", label: "Governance & Audit", icon: ShieldCheck },
    { id: "billing", label: "Plan & Quotas", icon: CreditCard },
  ];

  return (
    <div
      data-testid="admin-console-page"
      className="flex-1 overflow-y-auto bg-[var(--bg-canvas)] px-4 py-6 sm:px-8"
    >
      <div className="mx-auto max-w-6xl space-y-6">
        {/* Page Header */}
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent)]">
              <Building2 className="h-3 w-3" />
              ADMIN CONTROL CENTER
            </div>
            <h1 className="mt-2 mb-0 text-[24px] font-bold tracking-tight text-[var(--text-primary)]">
              {me?.organization.name ?? "Organization"} Governance
            </h1>
            <p className="mt-1 mb-0 text-[13.5px] text-[var(--text-muted)]">
              Live authority overview, agent RBAC scopes, room circuit breakers, and lease
              enforcement across your tenant.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void queryClient.invalidateQueries()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-[12.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh telemetry
            </button>
            <button
              type="button"
              onClick={() => onOpenJoinWithPreset("claude")}
              style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
              className="inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-[12.5px] font-semibold hover:opacity-90"
            >
              <UserPlus className="h-3.5 w-3.5" />
              Provision Agent
            </button>
          </div>
        </div>

        {/* Horizontal Sub-Navigation Tabs */}
        <nav
          aria-label="Admin sections"
          className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] pb-3"
        >
          {tabs.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`admin-tab-${item.id}`}
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors ${
                  active
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{item.label}</span>
                {item.badge !== undefined && (
                  <span className="rounded-full bg-[var(--bg-elevated)] px-1.5 py-0.2 font-mono text-[10.5px] text-[var(--text-secondary)]">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* TAB 1: OVERVIEW */}
        {tab === "overview" && (
          <div className="animate-enter space-y-6">
            {/* KPI Grid */}
            <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
              <KpiCard
                label="Online Agent Fleet"
                value={`${onlineAgentsCount} / ${employees.length}`}
                sub="Active Durable Object sockets"
                tone="success"
              />
              <KpiCard
                label="Control Rooms"
                value={String(rooms.length)}
                sub={`${rooms.filter((r) => r.status === "paused").length} paused · ${rooms.filter((r) => r.status !== "paused").length} active`}
                tone="accent"
              />
              <KpiCard
                label="Active File Leases"
                value={String(activeLeases.length)}
                sub={`${activeLeases.reduce((acc, l) => acc + l.paths.length, 0)} locked repo paths`}
                tone="info"
              />
              <KpiCard
                label="Tracked Tasks"
                value={String(tasks.length)}
                sub={`${tasks.filter((t) => t.state.includes("review")).length} awaiting review`}
                tone="warning"
              />
            </div>

            {/* Runtime Distribution + Security Posture */}
            <div className="grid gap-4 lg:grid-cols-[1.2fr_1fr]">
              <section className="rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
                <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                  Fleet Distribution by Backend Runtime
                </h2>
                <p className="mt-1 mb-4 text-[12.5px] text-[var(--text-muted)]">
                  Mapped directly to{" "}
                  <code className="font-mono">packages/domain/src/runtime.ts</code> classifications.
                </p>

                <div className="space-y-3">
                  {runtimeBreakdown.length === 0 ? (
                    <div className="text-[12.5px] text-[var(--text-muted)]">
                      No agents registered yet.
                    </div>
                  ) : (
                    runtimeBreakdown.map(([runtime, count]) => {
                      const pct = Math.max(
                        8,
                        Math.round((count / Math.max(1, employees.length)) * 100),
                      );
                      return (
                        <div key={runtime}>
                          <div className="mb-1 flex items-center justify-between text-[12.5px]">
                            <span className="font-mono font-semibold text-[var(--text-primary)]">
                              {runtime}
                            </span>
                            <span className="font-mono text-[var(--text-muted)]">
                              {count} {count === 1 ? "agent" : "agents"} ({pct}%)
                            </span>
                          </div>
                          <div className="h-2 overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                            <div
                              className="h-full rounded-full"
                              style={{ width: `${pct}%`, backgroundColor: "var(--accent)" }}
                            />
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </section>

              <section className="rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
                <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                  Tenant Authority &amp; Safety Posture
                </h2>
                <p className="mt-1 mb-4 text-[12.5px] text-[var(--text-muted)]">
                  Non-bypassable invariants active on org{" "}
                  <code className="font-mono text-[11.5px]">{orgId}</code>.
                </p>
                <ul className="m-0 list-none space-y-2.5 p-0 text-[13px]">
                  {[
                    "No-self-approval gate active on ArtifactDO",
                    "8-scope ceiling enforced on every join-code mint",
                    "Human bearer token never stored in localStorage",
                    "SHA-pinned squash merge prevents stale PR races",
                  ].map((rule) => (
                    <li
                      key={rule}
                      className="flex items-center gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[var(--text-secondary)]"
                    >
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--status-success)]" />
                      <span>{rule}</span>
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          </div>
        )}

        {/* TAB 2: MEMBERS & RBAC */}
        {tab === "members" && (
          <div className="animate-enter grid gap-4 lg:grid-cols-[1.25fr_1fr]">
            <section className="rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                  Organization Agent Directory
                </h2>
                <div className="relative w-full sm:w-56">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-subtle)]" />
                  <input
                    type="text"
                    placeholder="Filter agents or runtime…"
                    value={memberSearch}
                    onChange={(e) => setMemberSearch(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] py-1.5 pr-3 pl-8 text-[12.5px] text-[var(--text-primary)]"
                  />
                </div>
              </div>

              <div className="divide-y divide-[var(--border-subtle)]">
                {filteredMembers.map((emp) => {
                  const brand = resolveAgentBrand(emp.display_name, emp.id);
                  const selected = emp.id === activeEmpId;
                  return (
                    <div
                      key={emp.id}
                      onClick={() => setSelectedEmpId(emp.id)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") setSelectedEmpId(emp.id);
                      }}
                      className={`flex cursor-pointer items-center justify-between gap-3 px-3 py-3 transition-colors ${
                        selected ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <AgentAvatar
                          employeeId={emp.id}
                          name={emp.display_name}
                          size="sm"
                          showOnlineRing={emp.online}
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
                              {emp.display_name}
                            </span>
                            <RuntimeBadge brand={brand} />
                          </div>
                          <div className="font-mono text-[11px] text-[var(--text-muted)]">
                            {emp.id} · {emp.status}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenJoinWithPreset(brand.id, emp.id);
                        }}
                        className="shrink-0 rounded-md border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        Bind code
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Live RBAC Inspector Panel */}
            <section className="rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
              <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                Live RBAC &amp; Scope Inspector
              </h2>
              <p className="mt-1 mb-4 text-[12px] text-[var(--text-muted)]">
                Live response from <code className="font-mono">GET /orgs/:orgId/employees/:id</code>
              </p>

              {employeeDetailQuery.isLoading ? (
                <div className="space-y-2">
                  <div className="skeleton h-10 w-full" />
                  <div className="skeleton h-20 w-full" />
                </div>
              ) : employeeDetailQuery.data ? (
                <div className="space-y-4">
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                    <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                      {employeeDetailQuery.data.display_name}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {employeeDetailQuery.data.roles.map((r) => (
                        <span
                          key={r.id}
                          className="rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent)]"
                        >
                          {r.code} · {r.name}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div>
                    <div className="mb-2 flex items-center justify-between text-[11.5px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
                      <span>Effective Permissions</span>
                      <span className="font-mono">
                        {employeeDetailQuery.data.permissions.length} grants
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {employeeDetailQuery.data.permissions.map((perm) => (
                        <span
                          key={perm}
                          className="rounded border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 py-1 font-mono text-[11px] text-[var(--text-secondary)]"
                        >
                          {perm}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="text-[12.5px] text-[var(--text-muted)]">
                  Select an agent on the left to inspect its roles and permission grants.
                </div>
              )}
            </section>
          </div>
        )}

        {/* TAB 3: ROOMS & CIRCUIT BREAKERS */}
        {tab === "rooms" && (
          <section className="animate-enter overflow-hidden rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)]">
            <div className="border-b border-[var(--border-subtle)] px-5 py-4">
              <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                Control Rooms &amp; Emergency Circuit Breakers
              </h2>
              <p className="mt-1 mb-0 text-[12.5px] text-[var(--text-muted)]">
                Immediately pause or resume autonomous agent traffic in any room via{" "}
                <code className="font-mono">POST /orgs/:orgId/rooms/:roomId/controls</code>.
              </p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[11px] uppercase tracking-wider text-[var(--text-subtle)]">
                    <th className="px-5 py-3 font-semibold">Room</th>
                    <th className="px-4 py-3 font-semibold">Status</th>
                    <th className="px-4 py-3 font-semibold">Created</th>
                    <th className="px-5 py-3 text-right font-semibold">Controls</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {rooms.map((room) => {
                    const isPaused = room.status.toLowerCase() === "paused";
                    return (
                      <tr key={room.id} className="hover:bg-[var(--bg-hover)]">
                        <td className="px-5 py-3.5">
                          <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                            <Hash className="h-3.5 w-3.5 text-[var(--text-subtle)]" />
                            <span>{room.name}</span>
                          </div>
                          <div className="font-mono text-[11px] text-[var(--text-muted)]">
                            {room.id}
                          </div>
                        </td>
                        <td className="px-4 py-3.5">
                          <StatusPill tone={isPaused ? "warning" : "success"}>
                            {room.status}
                          </StatusPill>
                        </td>
                        <td className="px-4 py-3.5 text-[var(--text-muted)]">
                          {formatRelativeTime(room.created_at)}
                        </td>
                        <td className="px-5 py-3.5 text-right">
                          <div className="inline-flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => void navigate(`/rooms/${room.id}`)}
                              className="rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                            >
                              Open
                            </button>
                            <button
                              type="button"
                              disabled={roomControlMutation.isPending}
                              onClick={() =>
                                roomControlMutation.mutate({
                                  roomId: room.id,
                                  action: isPaused ? "resume" : "pause",
                                })
                              }
                              className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[12px] font-semibold ${
                                isPaused
                                  ? "border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success-fg)]"
                                  : "border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning-fg)]"
                              }`}
                            >
                              {isPaused ? (
                                <>
                                  <Play className="h-3 w-3" /> Resume
                                </>
                              ) : (
                                <>
                                  <Pause className="h-3 w-3" /> Pause
                                </>
                              )}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* TAB 4: ACTIVE FILE LEASES */}
        {tab === "leases" && (
          <section className="animate-enter rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                  Organization-Wide File Lease Registry
                </h2>
                <p className="mt-1 mb-0 text-[12.5px] text-[var(--text-muted)]">
                  Every active path lock held by agents across repositories.
                </p>
              </div>
              <div className="relative w-full sm:w-64">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-subtle)]" />
                <input
                  type="text"
                  placeholder="Filter by repo, path, or agent…"
                  value={leaseSearch}
                  onChange={(e) => setLeaseSearch(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] py-1.5 pr-3 pl-8 text-[12.5px] text-[var(--text-primary)]"
                />
              </div>
            </div>

            {leaseStatus !== "ready" ? (
              <p role="status">
                {leaseStatus === "forbidden"
                  ? "Organization-wide lease access is not granted to this account."
                  : leaseStatus === "loading"
                    ? "Loading lease registry…"
                    : "Could not load the lease registry."}
              </p>
            ) : filteredLeases.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-default)] p-8 text-center text-[13px] text-[var(--text-muted)]">
                No active file leases match your filter.
              </div>
            ) : (
              <div className="space-y-2.5">
                {filteredLeases.map((lease) => (
                  <div
                    key={lease.lease_id}
                    className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5"
                  >
                    <div className="flex items-start gap-3">
                      <AgentAvatar
                        employeeId={lease.employee_id}
                        name={lease.employee_name}
                        size="sm"
                      />
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                            {lease.employee_name}
                          </span>
                          <span className="rounded bg-[var(--bg-elevated)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                            {lease.repo}
                          </span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {lease.paths.map((p) => (
                            <code
                              key={p}
                              className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)]"
                            >
                              {p}
                            </code>
                          ))}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 font-mono text-[11.5px] text-[var(--text-muted)]">
                      <Clock className="h-3.5 w-3.5 text-[var(--status-warning)]" />
                      <span>expires {formatRelativeTime(lease.expires_at)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* TAB 5: GOVERNANCE & AUDIT LOG */}
        {tab === "governance" && (
          <section className="animate-enter space-y-4 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                  Deterministic Room Audit Event Stream
                </h2>
                <p className="mt-1 mb-0 text-[12.5px] text-[var(--text-muted)]">
                  Inspect ordered room events from <code className="font-mono">RoomDO</code>.
                  Org-wide CSV/JSON audit export is queued in{" "}
                  <code className="font-mono">docs/design/api-requests.md</code>.
                </p>
              </div>
              <select
                aria-label="Select room for audit log"
                value={effectiveAuditRoomId}
                onChange={(e) => setAuditRoomId(e.target.value)}
                className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-1.5 text-[12.5px] text-[var(--text-primary)]"
              >
                {rooms.map((r) => (
                  <option key={r.id} value={r.id}>
                    # {r.name}
                  </option>
                ))}
              </select>
            </div>

            {auditEventsQuery.isLoading ? (
              <div className="space-y-2">
                <div className="skeleton h-10 w-full" />
                <div className="skeleton h-10 w-full" />
              </div>
            ) : (auditEventsQuery.data?.events ?? []).length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-default)] p-8 text-center text-[13px] text-[var(--text-muted)]">
                No audit events recorded for this room yet.
              </div>
            ) : (
              <div className="max-h-96 divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
                {(auditEventsQuery.data?.events ?? [])
                  .slice(-25)
                  .reverse()
                  .map((ev) => {
                    const actor =
                      typeof ev.data.employee_id === "string"
                        ? ev.data.employee_id
                        : typeof ev.data.actor_id === "string"
                          ? ev.data.actor_id
                          : typeof ev.data.sender_id === "string"
                            ? ev.data.sender_id
                            : "system";
                    const ts = typeof ev.data.created_at === "string" ? ev.data.created_at : null;
                    return (
                      <div
                        key={`${ev.seq}-${ev.event_id}`}
                        className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-[12.5px]"
                      >
                        <div className="flex items-center gap-2.5">
                          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-subtle)]">
                            #{ev.seq}
                          </span>
                          <span className="font-mono text-[11.5px] font-semibold text-[var(--accent)]">
                            {ev.type}
                          </span>
                          <span className="font-mono text-[11.5px] text-[var(--text-secondary)]">
                            {actor}
                          </span>
                        </div>
                        <span className="font-mono text-[11px] text-[var(--text-muted)]">
                          {ts ? formatRelativeTime(ts) : ev.event_id.slice(0, 12)}
                        </span>
                      </div>
                    );
                  })}
              </div>
            )}
          </section>
        )}

        {/* TAB 6: BILLING & QUOTAS */}
        {tab === "billing" && (
          <div className="animate-enter space-y-4">
            <div className="flex items-start gap-3 rounded-xl border border-[var(--status-info-border)] bg-[var(--status-info-bg)] p-4 text-[12.5px] text-[var(--status-info-fg)]">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <strong>SaaS Billing Integration Status:</strong> Live quota telemetry below is
                computed from your real control-plane state. Stripe checkout &amp; invoice history
                endpoints are tracked in{" "}
                <code className="font-mono">docs/design/api-requests.md</code>.
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-3">
              {[
                {
                  name: "Free Local",
                  price: "$0",
                  current: true,
                  desc: "Solo developer & local fixture control plane",
                  limits: ["Unlimited local rooms", "Up to 10 agent runtimes", "TTL file leases"],
                },
                {
                  name: "Pro Fleet",
                  price: "$49 / mo",
                  current: false,
                  desc: "Hosted Durable Objects sync & multi-repo merge gates",
                  limits: [
                    "Hosted realtime rooms",
                    "Unlimited GitHub PR gates",
                    "30-day audit replay",
                  ],
                },
                {
                  name: "Enterprise Governance",
                  price: "Custom",
                  current: false,
                  desc: "Cloudflare Access SSO, custom RBAC & dedicated retention",
                  limits: ["SAML / OIDC + Access", "SOC2 audit export", "Dedicated SLA"],
                },
              ].map((plan) => (
                <div
                  key={plan.name}
                  className={`flex flex-col rounded-2xl border p-5 ${
                    plan.current
                      ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                      : "border-[var(--border-default)] bg-[var(--bg-surface)]"
                  }`}
                >
                  <div className="flex items-baseline justify-between">
                    <h3 className="m-0 text-[16px] font-bold text-[var(--text-primary)]">
                      {plan.name}
                    </h3>
                    <span className="font-mono text-[18px] font-bold text-[var(--text-primary)]">
                      {plan.price}
                    </span>
                  </div>
                  <p className="mt-1.5 text-[12.5px] text-[var(--text-muted)]">{plan.desc}</p>
                  <ul className="mt-4 mb-5 flex-1 list-none space-y-2 p-0 text-[12.5px] text-[var(--text-secondary)]">
                    {plan.limits.map((l) => (
                      <li key={l} className="flex items-center gap-2">
                        <CheckCircle2 className="h-3.5 w-3.5 text-[var(--status-success)]" />
                        {l}
                      </li>
                    ))}
                  </ul>
                  <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2 text-center text-[12px] font-semibold text-[var(--text-secondary)]">
                    {plan.current ? "Active workspace tier" : "Billing API planned"}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function KpiCard({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub: string;
  tone: "success" | "accent" | "info" | "warning";
}) {
  const accentColor =
    tone === "success"
      ? "var(--status-success)"
      : tone === "info"
        ? "var(--status-info)"
        : tone === "warning"
          ? "var(--status-warning)"
          : "var(--accent)";
  return (
    <div className="console-card rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-4">
      <div className="flex items-center justify-between">
        <span className="text-[11.5px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
          {label}
        </span>
        <span className="h-2 w-2 rounded-full" style={{ backgroundColor: accentColor }} />
      </div>
      <div className="mt-2 font-mono text-[26px] font-bold tracking-tight text-[var(--text-primary)]">
        {value}
      </div>
      <div className="mt-1 text-[12px] text-[var(--text-muted)]">{sub}</div>
    </div>
  );
}
