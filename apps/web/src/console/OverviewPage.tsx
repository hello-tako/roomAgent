import { ArrowUpRight, Plus, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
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
import { AgentBadgeAvatar, resolveAgentBrandId } from "../shared/agent-logos";
import { CONSOLE_URL } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import {
  ConvergenceRoomIcon,
  DeterministicLeaseIcon,
  OrchestratorNodeIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { Badge } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

const COPY = {
  en: {
    title: "Mission control",
    subtitle: "Your rooms, agents and work in one place.",
    online: "Online agents",
    running: "Running tasks",
    approval: "Awaiting approval",
    rooms: "Rooms",
    agents: "Agent presence",
    tasks: "Recent tasks",
    all: "View all",
    create: "New room",
    refresh: "Refresh",
    loading: "Loading workspace…",
    error: "Could not load workspace overview.",
    noRooms: "Create your first room to start collaborating.",
    noAgents: "No agents registered yet.",
    noTasks: "No tasks yet.",
    offline: "Offline",
    onlineStatus: "Online",
    sampled: "Counts reflect the first 50 records returned by each endpoint.",
  },
  vi: {
    title: "Trung tâm điều hành",
    subtitle: "Theo dõi phòng, agent và công việc tại một nơi.",
    online: "Agent trực tuyến",
    running: "Đang thực hiện",
    approval: "Chờ phê duyệt",
    rooms: "Phòng làm việc",
    agents: "Trạng thái agent",
    tasks: "Tác vụ gần đây",
    all: "Xem tất cả",
    create: "Tạo phòng",
    refresh: "Làm mới",
    loading: "Đang tải workspace…",
    error: "Không thể tải tổng quan workspace.",
    noRooms: "Tạo phòng đầu tiên để bắt đầu cộng tác.",
    noAgents: "Chưa có agent nào.",
    noTasks: "Chưa có tác vụ nào.",
    offline: "Ngoại tuyến",
    onlineStatus: "Trực tuyến",
    sampled: "Số liệu phản ánh tối đa 50 bản ghi đầu tiên từ mỗi API.",
  },
  ja: {
    title: "ミッションコントロール",
    subtitle: "ルーム、エージェント、タスクをひとつの画面で管理。",
    online: "オンラインのエージェント",
    running: "実行中のタスク",
    approval: "承認待ち",
    rooms: "ルーム",
    agents: "エージェントの状態",
    tasks: "最近のタスク",
    all: "すべて表示",
    create: "ルームを作成",
    refresh: "更新",
    loading: "ワークスペースを読み込み中…",
    error: "概要を読み込めませんでした。",
    noRooms: "最初のルームを作成して共同作業を始めましょう。",
    noAgents: "登録済みのエージェントはありません。",
    noTasks: "タスクはありません。",
    offline: "オフライン",
    onlineStatus: "オンライン",
    sampled: "各APIが返す最初の50件を集計しています。",
  },
} as const;

type Snapshot = {
  orgId: string;
  rooms: RoomSummary[];
  agents: EmployeeSummary[];
  tasks: TaskListItem[];
  partial: boolean;
};

export function OverviewPage() {
  const { orgId, activeWorkspace, openNewRoomModal } = useConsole();
  const { locale } = useI18n();
  const copy = COPY[locale];
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [failure, setFailure] = useState<{ orgId: string; message: string } | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!orgId) return;
    let current = true;
    void Promise.all([listRooms(orgId), listEmployees(orgId), listTasks(orgId)])
      .then(([rooms, agents, tasks]) => {
        if (!current) return;
        setSnapshot({
          orgId,
          rooms: rooms.items,
          agents: agents.items,
          tasks: tasks.items,
          partial: Boolean(rooms.next_cursor || agents.next_cursor || tasks.next_cursor),
        });
        setFailure(null);
      })
      .catch((error: unknown) => {
        if (current) setFailure({ orgId, message: errorText(error, copy.error) });
      });
    return () => {
      current = false;
    };
  }, [orgId, revision, copy.error]);

  const data = snapshot?.orgId === orgId ? snapshot : null;
  const error = failure?.orgId === orgId ? failure.message : null;
  const metrics = [
    {
      label: copy.online,
      value: data?.agents.filter((agent) => agent.online).length,
      icon: OrchestratorNodeIcon,
      href: "agents",
      tone: "accent" as const,
    },
    {
      label: copy.running,
      value: data?.tasks.filter((task) => task.state === "IN_PROGRESS").length,
      icon: ConvergenceRoomIcon,
      href: "tasks",
      tone: "violet" as const,
    },
    {
      label: copy.approval,
      value: data?.tasks.filter((task) => task.state === "AWAITING_APPROVAL").length,
      icon: ZeroTrustHitlIcon,
      href: "approvals",
      tone: "warning" as const,
    },
  ];
  const recent = [...(data?.tasks ?? [])]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 6);

  const panel =
    "min-w-0 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5";
  const linkStyle =
    "inline-flex items-center gap-1 text-[12px] font-medium text-[var(--k-accent)] hover:underline";
  const rowStyle =
    "flex min-w-0 items-center gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/75 p-3 transition-colors hover:border-[var(--k-accent-border)] hover:bg-[var(--k-surface)]";

  return (
    <main className="mx-auto w-full max-w-[1440px] space-y-5 p-4 sm:p-6">
      <section className="k-mesh-bg relative overflow-hidden rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] sm:p-7">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-accent-border)]/40 bg-[var(--k-accent-soft)] px-2.5 py-0.5 font-mono text-[11px] font-semibold tracking-wider text-[var(--k-accent)] uppercase">
              <ConvergenceRoomIcon size={13} />
              <span className="truncate">{activeWorkspace.name}</span>
            </div>
            <h1 className="mt-2.5 text-3xl font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-4xl">
              {copy.title}
            </h1>
            <p className="mt-1.5 text-sm leading-relaxed text-[var(--k-text-secondary)]">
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
              className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 text-sm font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)]"
            >
              <RefreshCw className="h-4 w-4" />
              {copy.refresh}
            </button>
            <button
              type="button"
              onClick={openNewRoomModal}
              className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 text-sm font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
            >
              <Plus className="h-4 w-4" />
              {copy.create}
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
      ) : null}

      <section className="grid gap-3.5 sm:grid-cols-3">
        {metrics.map(({ label, value, icon: Icon, href, tone }) => (
          <Link
            key={href}
            to={`${CONSOLE_URL}/${href}`}
            className={`${panel} group transition-all hover:border-[var(--k-accent-border)]`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-[var(--k-text-secondary)]">{label}</span>
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-accent)] transition-colors group-hover:border-[var(--k-accent-border)] group-hover:bg-[var(--k-accent-soft)]">
                <Icon size={18} />
              </span>
            </div>
            <div className="mt-3.5 flex items-baseline justify-between gap-2">
              <p className="font-mono text-3xl font-semibold tracking-tight text-[var(--k-text)] tabular-nums">
                {value ?? "—"}
              </p>
              <Badge tone={tone}>Live</Badge>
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
              <h2 className="font-semibold text-[var(--k-text)]">{copy.rooms}</h2>
            </div>
            <Link to={`${CONSOLE_URL}/rooms`} className={linkStyle}>
              {copy.all} <ArrowUpRight className="h-3.5 w-3.5" />
            </Link>
          </div>
          <div className="space-y-2">
            {data?.rooms.slice(0, 6).map((room) => (
              <Link key={room.id} to={`${CONSOLE_URL}/rooms/${room.id}`} className={rowStyle}>
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--k-accent-border)]/40 bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                  <ConvergenceRoomIcon size={16} />
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-[13px] font-semibold text-[var(--k-text)]">
                  #{room.name}
                </span>
                <Badge tone={room.status === "active" ? "success" : "warning"}>{room.status}</Badge>
              </Link>
            ))}
            {data?.rooms.length === 0 && (
              <p className="py-5 text-sm text-[var(--k-text-muted)]">{copy.noRooms}</p>
            )}
          </div>
        </div>

        <div className={panel}>
          <div className="mb-4 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <OrchestratorNodeIcon size={18} className="text-[var(--k-violet)]" />
              <h2 className="font-semibold text-[var(--k-text)]">{copy.agents}</h2>
            </div>
            <Link to={`${CONSOLE_URL}/agents`} className={linkStyle}>
              {copy.all} <ArrowUpRight className="h-3.5 w-3.5" />
            </Link>
          </div>
          <div className="space-y-2">
            {data?.agents.slice(0, 6).map((agent) => (
              <div key={agent.id} className={rowStyle}>
                <AgentBadgeAvatar
                  brandId={resolveAgentBrandId(agent.display_name)}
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
                  {agent.online ? copy.onlineStatus : copy.offline}
                </span>
              </div>
            ))}
            {data?.agents.length === 0 && (
              <p className="py-5 text-sm text-[var(--k-text-muted)]">{copy.noAgents}</p>
            )}
          </div>
        </div>

        <div className={panel}>
          <div className="mb-4 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <DeterministicLeaseIcon size={18} className="text-[var(--k-cyan-text)]" />
              <h2 className="font-semibold text-[var(--k-text)]">{copy.tasks}</h2>
            </div>
            <Link to={`${CONSOLE_URL}/tasks`} className={linkStyle}>
              {copy.all} <ArrowUpRight className="h-3.5 w-3.5" />
            </Link>
          </div>
          <div className="space-y-2">
            {recent.map((task) => (
              <div key={task.id} className={rowStyle}>
                <DeterministicLeaseIcon size={16} className="shrink-0 text-[var(--k-text-muted)]" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-[var(--k-text)]">{task.title}</p>
                  <p className="mt-0.5 font-mono text-[11px] text-[var(--k-text-muted)]">
                    {task.state.replaceAll("_", " ")}
                  </p>
                </div>
              </div>
            ))}
            {data?.tasks.length === 0 && (
              <p className="py-5 text-sm text-[var(--k-text-muted)]">{copy.noTasks}</p>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}
