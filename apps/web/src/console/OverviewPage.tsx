import { ArrowUpRight, Plus, RefreshCw, UserPlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  errorText,
  listEmployees,
  listRooms,
  listTasks,
  type EmployeeSummary,
  type RoomSummary,
  type TaskListItem,
} from "../api/kumiro";
import type { EmployeeMetadata } from "../api/agents";
import { listApprovals } from "../api/w6";
import { AgentBadgeAvatar, resolveAgentBrandId, resolveCatalogIconId } from "../shared/agent-logos";
import { CONSOLE_URL } from "../shared/constants";
import { useI18n, type Locale } from "../shared/i18n";
import {
  ConvergenceRoomIcon,
  DeterministicLeaseIcon,
  OrchestratorNodeIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { Badge } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";
import { OVERVIEW_COPY as COPY } from "./overview-copy";

const TERMINAL_TASK_STATES = new Set([
  "approved",
  "completed",
  "cancelled",
  "failed",
  "expired",
  "done",
  "closed",
]);

type Snapshot = {
  orgId: string;
  rooms: RoomSummary[];
  agents: EmployeeSummary[];
  tasks: TaskListItem[];
  pendingApprovals: number;
  partial: boolean;
  partialWarning: boolean;
};

function isOpenTask(task: TaskListItem): boolean {
  return !TERMINAL_TASK_STATES.has(String(task.state ?? "").toLowerCase());
}

function formatTaskState(state: string, copy: (typeof COPY)[Locale]): string {
  const key = state.toUpperCase() as keyof (typeof COPY)[Locale]["states"];
  return copy.states[key] ?? state.replaceAll("_", " ").toLowerCase();
}

function formatRoomStatus(
  status: string,
  copy: (typeof COPY)[Locale],
): {
  label: string;
  tone: "success" | "warning" | "neutral";
} {
  const normalized = status.toLowerCase();
  if (normalized === "active") return { label: copy.roomActive, tone: "success" };
  if (normalized === "paused") return { label: copy.roomPaused, tone: "warning" };
  return { label: copy.roomArchived, tone: "neutral" };
}

export function OverviewPage() {
  const { orgId, user, activeWorkspace, openNewRoomModal } = useConsole();
  const { locale } = useI18n();
  const copy = COPY[locale];
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [failure, setFailure] = useState<{ orgId: string; message: string } | null>(null);
  const [revision, setRevision] = useState(0);
  const errorFallbackRef = useRef<string>(copy.error);

  useEffect(() => {
    errorFallbackRef.current = copy.error;
  }, [copy.error]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.title = copy.pageTitle;
    }
  }, [copy.pageTitle]);

  useEffect(() => {
    if (!orgId) return;
    let current = true;
    void Promise.allSettled([
      listRooms(orgId),
      listEmployees(orgId),
      listTasks(orgId),
      listApprovals(orgId),
    ]).then(([roomsRes, agentsRes, tasksRes, approvalsRes]) => {
      if (!current) return;
      const coreFailed =
        roomsRes.status === "rejected" &&
        agentsRes.status === "rejected" &&
        tasksRes.status === "rejected";
      if (coreFailed) {
        setFailure({ orgId, message: errorText(roomsRes.reason, errorFallbackRef.current) });
        return;
      }

      const rooms = roomsRes.status === "fulfilled" ? roomsRes.value.items : [];
      const agents = agentsRes.status === "fulfilled" ? agentsRes.value.items : [];
      const tasks = tasksRes.status === "fulfilled" ? tasksRes.value.items : [];
      const fallbackApprovals = tasks.filter((t) => t.state === "AWAITING_APPROVAL").length;
      const pendingApprovals =
        approvalsRes.status === "fulfilled" ? approvalsRes.value.pendingCount : fallbackApprovals;
      const partial = Boolean(
        (roomsRes.status === "fulfilled" && roomsRes.value.next_cursor) ||
        (agentsRes.status === "fulfilled" && agentsRes.value.next_cursor) ||
        (tasksRes.status === "fulfilled" && tasksRes.value.next_cursor),
      );
      const partialWarning =
        roomsRes.status === "rejected" ||
        agentsRes.status === "rejected" ||
        tasksRes.status === "rejected";

      setSnapshot({
        orgId,
        rooms,
        agents,
        tasks,
        pendingApprovals,
        partial,
        partialWarning,
      });
      setFailure(null);
    });
    return () => {
      current = false;
    };
  }, [orgId, revision]);

  const data = snapshot?.orgId === orgId ? snapshot : null;
  const error = failure?.orgId === orgId ? failure.message : null;

  const onlineAgentsCount = data?.agents.filter((agent) => agent.online).length;
  const openTasks = data ? data.tasks.filter(isOpenTask) : [];
  const sortedAgents = [...(data?.agents ?? [])]
    .sort(
      (a, b) => Number(b.online) - Number(a.online) || a.display_name.localeCompare(b.display_name),
    )
    .slice(0, 6);
  const recentRooms = [...(data?.rooms ?? [])]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 6);
  const priorityTasks = [...openTasks]
    .sort((a, b) => {
      const aApproval = Number(a.state === "AWAITING_APPROVAL");
      const bApproval = Number(b.state === "AWAITING_APPROVAL");
      if (aApproval !== bApproval) return bApproval - aApproval;
      return b.updated_at.localeCompare(a.updated_at);
    })
    .slice(0, 6);

  const firstName = user?.display_name?.trim().split(/\s+/)[0] ?? "";
  const heading = firstName
    ? locale === "ja"
      ? `${copy.greetingPrefix}${firstName}さん`
      : `${copy.greetingPrefix} ${firstName}`
    : copy.title;

  const metrics = [
    {
      id: "rooms",
      label: copy.roomsMetric,
      value: data?.rooms.length,
      icon: ConvergenceRoomIcon,
      href: recentRooms[0] ? `rooms/${recentRooms[0].id}` : "rooms",
      tone: "accent" as const,
      meta: null as string | null,
    },
    {
      id: "agents",
      label: copy.activeAgentsMetric,
      value: onlineAgentsCount,
      icon: OrchestratorNodeIcon,
      href: "agents",
      tone: "success" as const,
      meta: data ? `${data.agents.length} ${copy.ofTotal}` : null,
    },
    {
      id: "tasks",
      label: copy.openTasksMetric,
      value: data ? openTasks.length : undefined,
      icon: DeterministicLeaseIcon,
      href: "tasks",
      tone: "violet" as const,
      meta: null as string | null,
    },
    {
      id: "approvals",
      label: copy.pendingApprovalsMetric,
      value: data?.pendingApprovals,
      icon: ZeroTrustHitlIcon,
      href: "approvals",
      tone: "warning" as const,
      meta: null as string | null,
    },
  ];

  const panel =
    "min-w-0 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5";
  const linkStyle =
    "inline-flex items-center gap-1 text-[12px] font-medium text-[var(--k-accent)] hover:underline";
  const rowStyle =
    "flex min-w-0 items-center gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/75 p-3 transition-colors hover:border-[var(--k-accent-border)] hover:bg-[var(--k-surface)]";

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-5 p-4 sm:p-6">
      <section className="k-mesh-bg relative overflow-hidden rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-accent-border)]/40 bg-[var(--k-accent-soft)] px-2.5 py-0.5 font-mono text-[11px] font-semibold tracking-wider text-[var(--k-accent)] uppercase">
              <ConvergenceRoomIcon size={13} />
              <span className="truncate">{activeWorkspace.name}</span>
            </div>
            <h1 className="mt-2.5 text-2xl font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-3xl">
              {heading}
            </h1>
            <p className="mt-1 text-sm leading-relaxed text-[var(--k-text-secondary)]">
              {copy.subtitle}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setFailure(null);
                setSnapshot(null);
                setRevision((value) => value + 1);
              }}
              className="inline-flex min-h-10 items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 text-sm font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)]"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              {copy.refresh}
            </button>
            <Link
              to={`${CONSOLE_URL}/agents?connect=1`}
              className="inline-flex min-h-10 items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 text-sm font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)]"
            >
              <UserPlus className="h-4 w-4" aria-hidden="true" />
              {copy.addAgent}
            </Link>
            <button
              type="button"
              onClick={openNewRoomModal}
              className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 text-sm font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {copy.createRoom}
            </button>
          </div>
        </div>
      </section>

      {error ? (
        <p
          role="alert"
          className="rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-4 text-sm font-medium text-[var(--k-danger)]"
        >
          {error}
        </p>
      ) : !data ? (
        <p role="status" className="text-sm text-[var(--k-text-muted)]">
          {copy.loading}
        </p>
      ) : data.partialWarning ? (
        <p
          role="status"
          className="rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] px-4 py-2.5 text-xs font-medium text-[var(--k-warning)]"
        >
          {copy.partialError}
        </p>
      ) : null}

      <section className="grid grid-cols-2 gap-3.5 lg:grid-cols-4">
        {metrics.map(({ id, label, value, icon: Icon, href, tone, meta }) => (
          <Link
            key={id}
            to={`${CONSOLE_URL}/${href}`}
            data-testid={`overview-metric-${id}`}
            className={`${panel} group flex flex-col justify-between transition-all hover:border-[var(--k-accent-border)]`}
          >
            <div className="flex items-start justify-between gap-2">
              <span className="min-w-0 text-[13px] leading-snug font-medium text-[var(--k-text-secondary)] sm:text-sm">
                {label}
              </span>
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-accent)] transition-colors group-hover:border-[var(--k-accent-border)] group-hover:bg-[var(--k-accent-soft)]">
                <Icon size={18} />
              </span>
            </div>
            <div className="mt-3.5 flex items-baseline justify-between gap-2">
              <p className="font-mono text-3xl font-semibold tracking-tight text-[var(--k-text)] tabular-nums">
                {value ?? "—"}
              </p>
              <Badge tone={tone}>{meta ?? copy.live}</Badge>
            </div>
          </Link>
        ))}
      </section>
      {data?.partial && <p className="text-xs text-[var(--k-text-muted)]">{copy.sampled}</p>}

      <section className="grid gap-4 xl:grid-cols-[1fr_1fr_1.2fr]">
        <div className={panel}>
          <div className="mb-4 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ConvergenceRoomIcon size={18} className="text-[var(--k-accent)]" />
              <h2 className="font-semibold text-[var(--k-text)]">{copy.recentRooms}</h2>
            </div>
            <Link to={`${CONSOLE_URL}/rooms`} className={linkStyle}>
              {copy.all} <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
          <div className="space-y-2">
            {recentRooms.map((room) => {
              const status = formatRoomStatus(room.status, copy);
              return (
                <Link key={room.id} to={`${CONSOLE_URL}/rooms/${room.id}`} className={rowStyle}>
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--k-accent-border)]/40 bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                    <ConvergenceRoomIcon size={16} />
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px] font-semibold text-[var(--k-text)]">
                    #{room.name}
                  </span>
                  <Badge tone={status.tone}>{status.label}</Badge>
                </Link>
              );
            })}
            {data?.rooms.length === 0 && (
              <div className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 px-4 py-6 text-center">
                <p className="text-sm text-[var(--k-text-muted)]">{copy.noRooms}</p>
                <button
                  type="button"
                  onClick={openNewRoomModal}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[var(--k-accent)] px-3 py-1.5 text-xs font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)]"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  {copy.createRoom}
                </button>
              </div>
            )}
          </div>
        </div>

        <div className={panel}>
          <div className="mb-4 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <OrchestratorNodeIcon size={18} className="text-[var(--k-violet)]" />
              <h2 className="font-semibold text-[var(--k-text)]">{copy.agentsHeading}</h2>
            </div>
            <Link to={`${CONSOLE_URL}/agents`} className={linkStyle}>
              {copy.all} <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
          <div className="space-y-2">
            {sortedAgents.map((agent) => {
              const meta = agent as EmployeeSummary & EmployeeMetadata;
              const fromAvatar = meta.avatar_key ? resolveCatalogIconId(meta.avatar_key) : "mcp";
              const iconId =
                fromAvatar !== "mcp"
                  ? fromAvatar
                  : resolveCatalogIconId(agent.display_name, meta.template_id, meta.client_kind);
              return (
                <Link key={agent.id} to={`${CONSOLE_URL}/agents`} className={rowStyle}>
                  <AgentBadgeAvatar
                    brandId={resolveAgentBrandId(agent.display_name)}
                    iconId={iconId}
                    size={30}
                    status={agent.online ? "online" : "idle"}
                  />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--k-text)]">
                    {agent.display_name}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11.5px] text-[var(--k-text-secondary)]">
                    <span
                      aria-hidden="true"
                      className={`h-2 w-2 rounded-full ${agent.online ? "bg-[var(--k-success)]" : "bg-[var(--k-text-muted)]"}`}
                    />
                    {agent.online ? copy.online : copy.offline}
                  </span>
                </Link>
              );
            })}
            {data?.agents.length === 0 && (
              <div className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 px-4 py-6 text-center">
                <p className="text-sm text-[var(--k-text-muted)]">{copy.noAgents}</p>
                <Link
                  to={`${CONSOLE_URL}/agents?connect=1`}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--k-text)] hover:border-[var(--k-accent-border)]"
                >
                  <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
                  {copy.addAgent}
                </Link>
              </div>
            )}
          </div>
        </div>

        <div className={panel}>
          <div className="mb-4 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <DeterministicLeaseIcon size={18} className="text-[var(--k-cyan-text)]" />
              <h2 className="font-semibold text-[var(--k-text)]">{copy.tasksHeading}</h2>
            </div>
            <Link to={`${CONSOLE_URL}/tasks`} className={linkStyle}>
              {copy.all} <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
          {data && data.pendingApprovals > 0 && (
            <Link
              to={`${CONSOLE_URL}/approvals`}
              className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] px-3 py-2 text-xs font-medium text-[var(--k-warning)] transition-opacity hover:opacity-90"
            >
              <span className="flex items-center gap-1.5">
                <ZeroTrustHitlIcon size={14} />
                <span className="tabular-nums">
                  {data.pendingApprovals} {copy.pendingBadge}
                </span>
              </span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          )}
          <div className="space-y-2">
            {priorityTasks.map((task) => {
              const target =
                task.state === "AWAITING_APPROVAL"
                  ? `${CONSOLE_URL}/approvals`
                  : task.room_id
                    ? `${CONSOLE_URL}/rooms/${task.room_id}?stage=tasks`
                    : `${CONSOLE_URL}/tasks`;
              const isApproval = task.state === "AWAITING_APPROVAL";
              return (
                <Link key={task.id} to={target} className={rowStyle}>
                  <DeterministicLeaseIcon
                    size={16}
                    className="shrink-0 text-[var(--k-text-muted)]"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-[var(--k-text)]">
                      {task.title}
                    </p>
                    <p className="mt-0.5 text-[11.5px] text-[var(--k-text-muted)]">
                      {formatTaskState(task.state, copy)}
                    </p>
                  </div>
                  {isApproval && <Badge tone="warning">{copy.pendingApprovalsMetric}</Badge>}
                </Link>
              );
            })}
            {data && priorityTasks.length === 0 && (
              <p className="py-5 text-sm text-[var(--k-text-muted)]">{copy.noTasks}</p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
