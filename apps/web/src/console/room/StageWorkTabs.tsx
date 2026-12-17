import { ExternalLink, FileCode2, Maximize2, Plus, RefreshCw, User } from "lucide-react";
import { useMemo, useState } from "react";
import type { EmployeeSummary, LeaseItem, RoomDetailResponse, RoomEvent } from "../../api/kumiro";
import type { RichArtifactRecord } from "../../api/w3";
import {
  AgentBadgeAvatar,
  resolveAgentBrandId,
  resolveCatalogIconId,
} from "../../shared/agent-logos";
import { Badge, Modal } from "../../shared/ui";
import { DiffCodeView, isSafeHttpUrl } from "../RoomMarkdown";
import { LeaseCountdown } from "./LeaseCountdown";
import { taskStateTone } from "./RoomTaskDetailModal";
import { useRoomCopy } from "./room-i18n";
import {
  formatDateShort,
  isFountainName,
  resolveAvatarStatus,
  type PresenceInfo,
  type RoomBoardTask,
} from "./room-utils";

export function StageTasksTab({
  tasks,
  memberNames,
  onSelectTask,
  onNewTask,
}: {
  tasks: readonly RoomBoardTask[];
  memberNames: Map<string, string>;
  onSelectTask: (task: RoomBoardTask) => void;
  onNewTask: () => void;
}) {
  const { t } = useRoomCopy();
  const sorted = useMemo(
    () =>
      [...tasks].sort((a, b) => {
        const ra = typeof a.rank === "number" ? a.rank : Number.MAX_SAFE_INTEGER;
        const rb = typeof b.rank === "number" ? b.rank : Number.MAX_SAFE_INTEGER;
        return ra !== rb ? ra - rb : b.updated_at.localeCompare(a.updated_at);
      }),
    [tasks],
  );
  return (
    <div className="space-y-2.5" data-testid="stage-panel-tasks">
      <div className="flex items-center justify-between">
        <span className="text-[11.5px] font-semibold text-[var(--k-text-muted)]">
          {sorted.length}
        </span>
        <button
          type="button"
          data-testid="stage-new-task-btn"
          onClick={onNewTask}
          className="inline-flex items-center gap-1 rounded-lg bg-[var(--k-accent)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)]"
        >
          <Plus className="h-3 w-3" />
          {t("newTask")}
        </button>
      </div>
      {sorted.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)]/50 p-4 text-[12.5px] text-[var(--k-text-muted)]">
          {t("noTasks")}
        </div>
      ) : (
        sorted.map((task) => (
          <button
            key={task.id}
            type="button"
            data-testid={`stage-task-${task.id}`}
            onClick={() => onSelectTask(task)}
            className="block w-full rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 text-left shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)]"
          >
            <div className="flex items-start justify-between gap-2">
              <span className="min-w-0 flex-1 break-words text-[13px] font-semibold text-[var(--k-text)]">
                {task.title}
              </span>
              <Badge tone={taskStateTone(task.state)}>{task.state}</Badge>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--k-text-muted)]">
              <span className="truncate">
                {task.assignee_id
                  ? memberNames.get(task.assignee_id) || task.assignee_id
                  : t("unassigned")}
              </span>
              {task.due_at && (
                <span className="font-mono">
                  {t("duePrefix")} {formatDateShort(task.due_at)}
                </span>
              )}
            </div>
          </button>
        ))
      )}
    </div>
  );
}

export function StageMembersTab({
  detail,
  orgEmployees,
  presenceMap,
  currentUser,
  onSelectAgent,
  onAddAgent,
  onRefreshMembers,
}: {
  detail: RoomDetailResponse;
  orgEmployees: readonly EmployeeSummary[];
  presenceMap: Map<string, PresenceInfo>;
  currentUser: { id: string; displayName: string };
  onSelectAgent: (employeeId: string) => void;
  onAddAgent: () => void;
  onRefreshMembers: () => void;
}) {
  const { t } = useRoomCopy();
  const roster = useMemo(() => {
    const map = new Map<string, { id: string; name: string; inRoom: boolean }>();
    for (const m of detail.members)
      map.set(m.employee_id, { id: m.employee_id, name: m.display_name, inRoom: true });
    for (const e of orgEmployees)
      if (!map.has(e.id)) map.set(e.id, { id: e.id, name: e.display_name, inRoom: false });
    return [...map.values()];
  }, [detail.members, orgEmployees]);

  return (
    <div className="space-y-4" data-testid="stage-panel-members">
      <section className="space-y-1.5">
        <h3 className="m-0 text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
          {t("humansHeading")}
        </h3>
        <div className="flex items-center gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2">
          <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-accent-border)]/50 bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
            <User className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[12.5px] font-semibold text-[var(--k-text)]">
              {currentUser.displayName || t("youLabel")}
            </div>
            <div className="text-[10.5px] text-[var(--k-text-muted)]">{t("youLabel")}</div>
          </div>
        </div>
      </section>

      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="m-0 text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
            {t("agentsHeading")} ({detail.members.length})
          </h3>
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label={t("refresh")}
              onClick={onRefreshMembers}
              className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1 text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={onAddAgent}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--k-accent)] px-2 py-0.5 text-[11px] font-semibold text-[var(--k-accent-fg)]"
            >
              <Plus className="h-3 w-3" />
              {t("addAgent")}
            </button>
          </div>
        </div>
        {roster.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--k-border)] p-3 text-[12px] text-[var(--k-text-muted)]">
            {t("noAgentsInRoom")}
          </p>
        ) : (
          <div className="space-y-1.5">
            {roster.map((agent) => {
              const status = resolveAvatarStatus(presenceMap.get(agent.id));
              const label =
                status === "tripped"
                  ? t("presencePaused")
                  : status === "working"
                    ? t("presenceWorking")
                    : status === "online"
                      ? t("presenceOnline")
                      : t("presenceOffline");
              return (
                <button
                  key={agent.id}
                  type="button"
                  data-testid={`stage-agent-${agent.id}`}
                  onClick={() => onSelectAgent(agent.id)}
                  className="flex w-full items-center gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 text-left transition-colors hover:border-[var(--k-accent-border)]"
                >
                  <AgentBadgeAvatar
                    brandId={resolveAgentBrandId(agent.name)}
                    iconId={resolveCatalogIconId(agent.name)}
                    size={30}
                    status={status}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12.5px] font-semibold text-[var(--k-text)]">
                      {agent.name}
                    </div>
                    <div className="truncate text-[10.5px] text-[var(--k-text-muted)]">
                      {label} / {agent.inRoom ? t("inRoom") : t("workspaceLabel")}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

export function StageCodeTab({
  leases,
  artifacts,
  events,
}: {
  leases: readonly LeaseItem[];
  artifacts: readonly RichArtifactRecord[];
  events: readonly RoomEvent[];
}) {
  const { t } = useRoomCopy();
  const [diffModalOpen, setDiffModalOpen] = useState(false);

  const activeLeases = useMemo(
    () => leases.filter((l) => l.status === "active" || l.status === "ACTIVE" || !l.status),
    [leases],
  );

  const linkedPrs = useMemo(() => {
    const out: Array<{ label: string; url: string }> = [];
    const seen = new Set<string>();
    for (const art of artifacts) {
      if (art.linked_pr_url && isSafeHttpUrl(art.linked_pr_url) && !seen.has(art.linked_pr_url)) {
        seen.add(art.linked_pr_url);
        out.push({ label: art.title, url: art.linked_pr_url });
      }
    }
    for (const ev of events) {
      if (!ev.type.startsWith("pr.")) continue;
      const url =
        typeof ev.payload?.url === "string"
          ? ev.payload.url
          : typeof ev.payload?.pr_url === "string"
            ? ev.payload.pr_url
            : "";
      if (url && isSafeHttpUrl(url) && !seen.has(url)) {
        seen.add(url);
        out.push({ label: ev.body || url, url });
      }
    }
    return out;
  }, [artifacts, events]);

  const latestDiff = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (!ev?.payload) continue;
      const filename = typeof ev.payload.filename === "string" ? ev.payload.filename : "";
      if (isFountainName(filename)) continue;
      const diff =
        typeof ev.payload.diff === "string"
          ? ev.payload.diff
          : typeof ev.payload.patch === "string"
            ? ev.payload.patch
            : "";
      if (diff.trim()) return { title: filename || t("diffPreviewHeading"), content: diff };
    }
    for (const art of artifacts) {
      if (art.kind !== "code" || isFountainName(art.title)) continue;
      const diff =
        typeof art.content.diff === "string"
          ? art.content.diff
          : typeof art.content.code === "string"
            ? art.content.code
            : "";
      if (diff.trim()) return { title: art.title, content: diff };
    }
    return null;
  }, [artifacts, events, t]);

  return (
    <div className="space-y-4" data-testid="stage-panel-code">
      <section className="space-y-2">
        <h3 className="m-0 text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
          {t("activeLeasesHeading")}
        </h3>
        {activeLeases.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--k-border)] p-3 text-[12px] text-[var(--k-text-muted)]">
            {t("noLeases")}
          </p>
        ) : (
          activeLeases.map((lease) => (
            <div
              key={lease.lease_id}
              className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-2.5 shadow-[var(--k-shadow-xs)]"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-wrap gap-1">
                  {lease.paths.map((p) => (
                    <code
                      key={p}
                      className="break-all rounded border border-[var(--k-accent-border)]/40 bg-[var(--k-accent-soft)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--k-accent)]"
                    >
                      {p}
                    </code>
                  ))}
                </div>
                <LeaseCountdown expiresAt={lease.expires_at} expiredLabel={t("expired")} />
              </div>
              <div className="mt-1.5 text-[10.5px] text-[var(--k-text-muted)]">
                {t("holderLabel")}: {lease.employee_name || lease.employee_id}
              </div>
            </div>
          ))
        )}
      </section>

      <section className="space-y-2 border-t border-[var(--k-border-subtle)] pt-3">
        <h3 className="m-0 text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
          {t("linkedPrsHeading")}
        </h3>
        {linkedPrs.length === 0 ? (
          <p className="text-[12px] text-[var(--k-text-muted)]">{t("noLinkedPrs")}</p>
        ) : (
          <div className="space-y-1.5">
            {linkedPrs.map((pr) => (
              <a
                key={pr.url}
                href={pr.url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-between gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 text-[12px] font-medium text-[var(--k-accent)] hover:border-[var(--k-accent-border)]"
              >
                <span className="truncate">{pr.label}</span>
                <ExternalLink className="h-3 w-3 shrink-0" />
              </a>
            ))}
          </div>
        )}
      </section>

      <section className="space-y-2 border-t border-[var(--k-border-subtle)] pt-3">
        <div className="flex items-center justify-between">
          <h3 className="m-0 inline-flex items-center gap-1.5 text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
            <FileCode2 className="h-3.5 w-3.5" />
            {t("diffPreviewHeading")}
          </h3>
          {latestDiff && (
            <button
              type="button"
              onClick={() => setDiffModalOpen(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
            >
              <Maximize2 className="h-3 w-3" />
              {t("fullscreen")}
            </button>
          )}
        </div>
        {latestDiff ? (
          <div className="max-h-60 overflow-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-surface-warm)] py-1">
            <DiffCodeView content={latestDiff.content} />
          </div>
        ) : (
          <p className="text-[12px] text-[var(--k-text-muted)]">{t("noDiffPreview")}</p>
        )}
      </section>

      {latestDiff && (
        <Modal
          open={diffModalOpen}
          onClose={() => setDiffModalOpen(false)}
          title={latestDiff.title}
          maxWidth="max-w-4xl"
        >
          <div className="max-h-[70vh] overflow-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-surface-warm)] py-2">
            <DiffCodeView content={latestDiff.content} />
          </div>
        </Modal>
      )}
    </div>
  );
}
