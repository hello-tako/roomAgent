import {
  Bot,
  CheckCircle2,
  GitPullRequest,
  Lock,
  PauseCircle,
  PlayCircle,
  Sparkles,
  User,
} from "lucide-react";
import type { RoomEvent } from "../api/kumiro";
import { Badge } from "../shared/ui";
import { RoomMarkdown } from "./RoomMarkdown";

function eventTone(
  type: string,
): "neutral" | "accent" | "violet" | "success" | "warning" | "danger" {
  if (type.includes("failed") || type.includes("pause") || type.includes("emergency")) {
    return "danger";
  }
  if (type.includes("ci.passed") || type.includes("merged") || type.includes("completed")) {
    return "success";
  }
  if (type.includes("lease")) return "accent";
  if (type.includes("task")) return "violet";
  return "neutral";
}

function formatClock(iso: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

interface RoomEventCardProps {
  event: RoomEvent;
  onInspectTasks?: () => void;
  onInspectLeases?: () => void;
}

export function RoomEventCard({ event, onInspectTasks, onInspectLeases }: RoomEventCardProps) {
  const payload = event.payload ?? {};
  const clock = formatClock(event.created_at);

  // Governance / Room Control Banner Card
  if (
    event.type === "room.paused" ||
    event.type === "room.resumed" ||
    event.type.includes("emergency")
  ) {
    const isPaused = event.type.includes("paused") || event.type.includes("emergency");
    return (
      <div
        className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-[12.5px] ${
          isPaused
            ? "border-[var(--k-danger)]/40 bg-[var(--k-danger)]/10 text-[var(--k-text)]"
            : "border-[var(--k-success)]/40 bg-[var(--k-success)]/10 text-[var(--k-text)]"
        }`}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 break-words">
          {isPaused ? (
            <PauseCircle className="h-4 w-4 shrink-0 text-[var(--k-danger)]" />
          ) : (
            <PlayCircle className="h-4 w-4 shrink-0 text-[var(--k-success)]" />
          )}
          <span className="font-medium">
            {isPaused ? "Room paused by operator" : "Room resumed"}
          </span>
          {event.body && (
            <span className="min-w-0 break-words text-[var(--k-text-secondary)]">
              · {event.body}
            </span>
          )}
        </div>
        <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
          #{event.seq} {clock && `· ${clock}`}
        </span>
      </div>
    );
  }

  // Task Lifecycle Card
  if (event.type.startsWith("task.")) {
    const taskTitle =
      typeof payload.title === "string"
        ? payload.title
        : typeof payload.task_id === "string"
          ? payload.task_id
          : (event.body ?? "Task update");
    const state =
      typeof payload.state === "string" ? payload.state : event.type.replace("task.", "");
    return (
      <div className="min-w-0 overflow-hidden rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--k-violet)]" />
            <Badge tone={eventTone(event.type)}>{event.type}</Badge>
            <span className="min-w-0 break-words text-[13px] font-medium text-[var(--k-text)]">
              {taskTitle}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Badge tone="neutral">{state.toUpperCase()}</Badge>
            {onInspectTasks && (
              <button
                type="button"
                onClick={onInspectTasks}
                className="font-mono text-[11px] text-[var(--k-accent)] hover:underline"
              >
                Inspect →
              </button>
            )}
            <span className="font-mono text-[11px] text-[var(--k-text-muted)]">#{event.seq}</span>
          </div>
        </div>
      </div>
    );
  }

  // Lease Lock Card
  if (event.type.startsWith("lease.")) {
    const patterns = Array.isArray(payload.path_patterns)
      ? payload.path_patterns.filter((p): p is string => typeof p === "string")
      : [];
    return (
      <div className="min-w-0 overflow-hidden rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]" />
            <Badge tone="accent">{event.type}</Badge>
            <span className="min-w-0 break-all font-mono text-[12px] text-[var(--k-text)]">
              {patterns.length ? patterns.join(", ") : (event.body ?? "File lease updated")}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {onInspectLeases && (
              <button
                type="button"
                onClick={onInspectLeases}
                className="font-mono text-[11px] text-[var(--k-accent)] hover:underline"
              >
                Leases →
              </button>
            )}
            <span className="font-mono text-[11px] text-[var(--k-text-muted)]">#{event.seq}</span>
          </div>
        </div>
      </div>
    );
  }

  // PR / CI / Artifact Evidence Card
  if (
    event.type.startsWith("pr.") ||
    event.type.startsWith("ci.") ||
    event.type.startsWith("artifact.")
  ) {
    return (
      <div className="min-w-0 overflow-hidden rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            {event.type.includes("passed") || event.type.includes("merged") ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--k-success)]" />
            ) : (
              <GitPullRequest className="h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]" />
            )}
            <Badge tone={eventTone(event.type)}>{event.type}</Badge>
            <span className="min-w-0 break-words text-[13px] text-[var(--k-text)]">
              {event.body ??
                (typeof payload.filename === "string" ? payload.filename : "Evidence recorded")}
            </span>
          </div>
          <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
            #{event.seq} {clock && `· ${clock}`}
          </span>
        </div>
      </div>
    );
  }

  // Standard Human / Agent Chat Message Card
  const isHuman = event.actor_type === "human";
  const isAgent = event.actor_type === "agent";
  const displayName = event.actor_name ?? (event.actor_id || event.actor_type);

  return (
    <div
      className={`group rounded-2xl border px-4 py-3 transition-colors ${
        isHuman
          ? "border-[var(--k-accent)]/25 bg-[var(--k-bg-elevated)]"
          : "border-[var(--k-border)] bg-[var(--k-surface)]"
      }`}
    >
      <div className="flex items-start gap-3">
        <div
          className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
            isHuman
              ? "border-[var(--k-accent)]/40 bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
              : isAgent
                ? "border-[var(--k-violet)]/40 bg-[var(--k-violet)]/15 text-[var(--k-violet)]"
                : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)]"
          }`}
        >
          {isHuman ? <User className="h-3.5 w-3.5" /> : <Bot className="h-3.5 w-3.5" />}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 break-words text-[13px] font-semibold text-[var(--k-text)]">
                {displayName}
              </span>
              <Badge tone={isHuman ? "accent" : isAgent ? "violet" : "neutral"}>
                {isHuman ? "Human" : isAgent ? "Agent" : event.type}
              </Badge>
            </div>
            <span className="shrink-0 font-mono text-[11px] text-[var(--k-text-muted)]">
              #{event.seq}
              {clock ? ` · ${clock}` : ""}
            </span>
          </div>

          <div className="mt-1.5 min-w-0 break-words">
            {event.body ? (
              <RoomMarkdown text={event.body} />
            ) : (
              <div className="break-words font-mono text-[11.5px] text-[var(--k-text-muted)]">
                {event.type}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
