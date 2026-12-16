import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitPullRequest,
  PauseCircle,
  PlayCircle,
  Sparkles,
  User,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { RoomEvent } from "../api/kumiro";
import { AgentBadgeAvatar, resolveAgentBrandId } from "../shared/agent-logos";
import { CONSOLE_URL } from "../shared/constants";
import {
  DeterministicLeaseIcon,
  GlassBoxThoughtIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { Badge } from "../shared/ui";
import { DiffCodeView, RoomMarkdown } from "./RoomMarkdown";

function eventTone(
  type: string,
): "neutral" | "accent" | "violet" | "cyan" | "success" | "warning" | "danger" {
  if (type.includes("failed") || type.includes("pause") || type.includes("emergency")) {
    return "danger";
  }
  if (type.includes("approval") || type.includes("hitl") || type.includes("gate")) {
    return "warning";
  }
  if (type.includes("ci.passed") || type.includes("merged") || type.includes("completed")) {
    return "success";
  }
  if (type.includes("lease")) return "accent";
  if (type.includes("activity") || type.includes("tool") || type.includes("thought")) return "cyan";
  if (type.includes("task")) return "violet";
  return "neutral";
}

function formatClock(iso: string): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function extractDiffText(payload: Record<string, unknown>): string | null {
  if (typeof payload.diff === "string" && payload.diff.trim()) return payload.diff;
  if (typeof payload.patch === "string" && payload.patch.trim()) return payload.patch;
  return null;
}

function hasTracePayload(type: string, payload: Record<string, unknown>): boolean {
  if (
    type.startsWith("agent.activity") ||
    type.includes("tool.") ||
    type.includes("thought") ||
    type.includes("trace")
  ) {
    return true;
  }
  return Boolean(
    payload.tool_name ||
    payload.tool ||
    payload.thought ||
    payload.reasoning ||
    payload.trace ||
    payload.steps ||
    payload.arguments ||
    payload.tool_result,
  );
}

function isHitlEvent(type: string, payload: Record<string, unknown>): boolean {
  if (type.includes("approval") || type.includes("hitl") || type.includes("gate")) {
    return true;
  }
  return Boolean(payload.requires_approval || payload.approval_id || payload.hitl_gate);
}

interface RoomEventCardProps {
  event: RoomEvent;
  operatorMode?: boolean;
  onInspectTasks?: () => void;
  onInspectLeases?: () => void;
}

function SeqStamp({
  seq,
  clock,
  operatorMode,
}: {
  seq: number;
  clock: string;
  operatorMode?: boolean;
}) {
  if (operatorMode) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-[var(--k-text-secondary)]">
        <span className="rounded-md border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-semibold text-[var(--k-text)]">
          #{seq}
        </span>
        {clock && <span className="text-[var(--k-text-muted)]">{clock}</span>}
      </span>
    );
  }
  return (
    <span className="shrink-0 font-mono text-[10.5px] text-[var(--k-text-muted)]">
      #{seq}
      {clock ? ` · ${clock}` : ""}
    </span>
  );
}

export function RoomEventCard({
  event,
  operatorMode = false,
  onInspectTasks,
  onInspectLeases,
}: RoomEventCardProps) {
  const payload = event.payload ?? {};
  const clock = formatClock(event.created_at);
  const [traceOpen, setTraceOpen] = useState(operatorMode);

  const displayName = event.actor_name ?? (event.actor_id || event.actor_type);
  const brandId = resolveAgentBrandId(displayName);
  const diffText = extractDiffText(payload);

  // Governance / Room Control Banner Card
  if (
    event.type === "room.paused" ||
    event.type === "room.resumed" ||
    event.type.includes("emergency")
  ) {
    const isPaused = event.type.includes("paused") || event.type.includes("emergency");
    return (
      <div
        className={`group flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-[12.5px] shadow-[var(--k-shadow-xs)] ${
          isPaused
            ? "border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] text-[var(--k-text)]"
            : "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-text)]"
        }`}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 break-words">
          {isPaused ? (
            <PauseCircle className="h-4 w-4 shrink-0 text-[var(--k-danger)]" />
          ) : (
            <PlayCircle className="h-4 w-4 shrink-0 text-[var(--k-success)]" />
          )}
          <span className="font-semibold">
            {isPaused ? "Room paused by operator" : "Room resumed"}
          </span>
          {event.body && (
            <span className="min-w-0 break-words text-[var(--k-text-secondary)]">
              · {event.body}
            </span>
          )}
        </div>
        <SeqStamp seq={event.seq} clock={clock} operatorMode={operatorMode} />
      </div>
    );
  }

  // Prominent Zero-Trust HITL Approval Gate Card
  if (isHitlEvent(event.type, payload)) {
    const gateTitle =
      typeof payload.title === "string"
        ? payload.title
        : typeof payload.action === "string"
          ? payload.action
          : (event.body ?? "Human approval required before execution continues");
    const gateStatus =
      typeof payload.status === "string" ? payload.status.toUpperCase() : "AWAITING APPROVAL";
    const approved = gateStatus === "APPROVED" || event.type.includes("approved");
    const rejected = gateStatus === "REJECTED" || event.type.includes("rejected");
    return (
      <div
        className={`group min-w-0 overflow-hidden rounded-2xl border px-4 py-3.5 shadow-[var(--k-shadow-card)] ${
          approved
            ? "border-[var(--k-success-border)] bg-[var(--k-surface)]"
            : rejected
              ? "border-[var(--k-danger-border)] bg-[var(--k-surface)]"
              : "border-[var(--k-warning-border)] bg-[var(--k-surface)]"
        }`}
      >
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <span
              className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border ${
                approved
                  ? "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]"
                  : rejected
                    ? "border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] text-[var(--k-danger)]"
                    : "border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] text-[var(--k-warning)]"
              }`}
            >
              <ZeroTrustHitlIcon size={18} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-semibold text-[var(--k-text)]">
                  HITL Governance Gate
                </span>
                <Badge tone={approved ? "success" : rejected ? "danger" : "warning"}>
                  {gateStatus}
                </Badge>
                {operatorMode && <Badge tone="neutral">{event.type}</Badge>}
              </div>
              <p className="mt-1 break-words text-[13px] leading-relaxed text-[var(--k-text-secondary)]">
                {gateTitle}
              </p>
              {!approved && !rejected && (
                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                  <Link
                    to={`${CONSOLE_URL}/approvals`}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)]"
                  >
                    Review in Approvals →
                  </Link>
                  {onInspectTasks && (
                    <button
                      type="button"
                      onClick={onInspectTasks}
                      className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent-border)]"
                    >
                      Inspect Task
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
          <SeqStamp seq={event.seq} clock={clock} operatorMode={operatorMode} />
        </div>
      </div>
    );
  }

  // Collapsible Glass-Box Thought / Tool-Call Trace Card
  if (hasTracePayload(event.type, payload)) {
    const toolName =
      typeof payload.tool_name === "string"
        ? payload.tool_name
        : typeof payload.tool === "string"
          ? payload.tool
          : event.type;
    const summaryText =
      typeof payload.summary === "string"
        ? payload.summary
        : typeof payload.thought === "string"
          ? payload.thought
          : (event.body ?? `Executed ${toolName}`);
    const durationMs = typeof payload.duration_ms === "number" ? `${payload.duration_ms}ms` : null;
    const traceStatus = typeof payload.status === "string" ? payload.status.toUpperCase() : "TRACE";
    const traceJson = JSON.stringify(payload, null, 2);

    return (
      <div className="group min-w-0 overflow-hidden rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-cyan-border)]">
        <div className="px-3.5 py-2.5">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <AgentBadgeAvatar brandId={brandId} size={26} />
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <GlassBoxThoughtIcon size={15} className="text-[var(--k-cyan-text)]" />
                <span className="truncate text-[12.5px] font-semibold text-[var(--k-text)]">
                  {displayName}
                </span>
                <Badge tone="cyan">{toolName}</Badge>
                {durationMs && (
                  <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                    {durationMs}
                  </span>
                )}
                {operatorMode && <Badge tone="neutral">{traceStatus}</Badge>}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                aria-expanded={traceOpen}
                onClick={() => setTraceOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1 font-mono text-[11px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
              >
                {traceOpen ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                {traceOpen ? "Hide trace" : "Trace"}
              </button>
              <SeqStamp seq={event.seq} clock={clock} operatorMode={operatorMode} />
            </div>
          </div>
          <p className="mt-1.5 line-clamp-2 text-[12px] leading-relaxed text-[var(--k-text-secondary)] sm:pl-9">
            {summaryText}
          </p>
        </div>

        {traceOpen && (
          <div className="space-y-2.5 border-t border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)]/70 px-3.5 py-3">
            {event.body && <RoomMarkdown text={event.body} />}
            {diffText && (
              <div className="overflow-hidden rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] py-1.5">
                <DiffCodeView content={diffText} />
              </div>
            )}
            <pre
              tabIndex={0}
              aria-label="Tool trace payload"
              translate="no"
              className="notranslate max-h-56 overflow-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-2.5 font-mono text-[11.5px] leading-5 text-[var(--k-text-secondary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
            >
              <code translate="no" className="notranslate">
                {traceJson}
              </code>
            </pre>
          </div>
        )}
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
      <div className="group min-w-0 overflow-hidden rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3.5 py-2.5 shadow-[var(--k-shadow-xs)]">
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
                className="font-mono text-[11px] font-medium text-[var(--k-accent)] hover:underline"
              >
                Inspect →
              </button>
            )}
            <SeqStamp seq={event.seq} clock={clock} operatorMode={operatorMode} />
          </div>
        </div>
      </div>
    );
  }

  // Deterministic Path Lease Card with LEASED path chips
  if (event.type.startsWith("lease.")) {
    const patterns = Array.isArray(payload.path_patterns)
      ? payload.path_patterns.filter((p): p is string => typeof p === "string")
      : Array.isArray(payload.paths)
        ? payload.paths.filter((p): p is string => typeof p === "string")
        : [];
    const released = event.type.includes("release") || event.type.includes("expired");
    return (
      <div className="group min-w-0 overflow-hidden rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3.5 py-2.5 shadow-[var(--k-shadow-xs)]">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <DeterministicLeaseIcon
              size={16}
              className={released ? "text-[var(--k-text-muted)]" : "text-[var(--k-accent)]"}
            />
            <Badge tone={released ? "neutral" : "accent"}>{released ? "RELEASED" : "LEASED"}</Badge>
            {patterns.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {patterns.map((pattern) => (
                  <code
                    key={pattern}
                    translate="no"
                    className="notranslate break-words rounded-md border border-[var(--k-accent-border)]/40 bg-[var(--k-accent-soft)] px-2 py-0.5 font-mono text-[11.5px] font-medium text-[var(--k-accent)]"
                  >
                    {pattern}
                  </code>
                ))}
              </div>
            ) : (
              <span className="min-w-0 break-all font-mono text-[12px] text-[var(--k-text)]">
                {event.body ?? "File lease updated"}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {onInspectLeases && (
              <button
                type="button"
                onClick={onInspectLeases}
                className="font-mono text-[11px] font-medium text-[var(--k-accent)] hover:underline"
              >
                Leases →
              </button>
            )}
            <SeqStamp seq={event.seq} clock={clock} operatorMode={operatorMode} />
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
      <div className="group min-w-0 overflow-hidden rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3.5 py-2.5 shadow-[var(--k-shadow-xs)]">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            {event.type.includes("passed") || event.type.includes("merged") ? (
              <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--k-success)]" />
            ) : (
              <GitPullRequest className="h-4 w-4 shrink-0 text-[var(--k-accent)]" />
            )}
            <Badge tone={eventTone(event.type)}>{event.type}</Badge>
            <span className="min-w-0 break-words text-[13px] font-medium text-[var(--k-text)]">
              {event.body ??
                (typeof payload.filename === "string" ? payload.filename : "Evidence recorded")}
            </span>
          </div>
          <SeqStamp seq={event.seq} clock={clock} operatorMode={operatorMode} />
        </div>
        {diffText && (
          <div className="mt-2.5 overflow-hidden rounded-xl border border-[var(--k-border)] bg-[var(--k-surface-warm)] py-1.5">
            <DiffCodeView content={diffText} />
          </div>
        )}
      </div>
    );
  }

  // Standard Human / Agent Chat Message Card
  const isHuman = event.actor_type === "human";
  const isAgent = event.actor_type === "agent";

  return (
    <div
      className={`group rounded-2xl border px-4 py-3.5 transition-colors ${
        isHuman
          ? "border-[var(--k-accent-border)]/45 bg-[var(--k-surface-warm)] shadow-[var(--k-shadow-xs)]"
          : "border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-border-strong)]/50"
      }`}
    >
      <div className="flex items-start gap-3">
        {isHuman ? (
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-accent-border)]/50 bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <User className="h-4 w-4" />
          </div>
        ) : (
          <div className="mt-0.5 shrink-0">
            <AgentBadgeAvatar brandId={brandId} size={32} />
          </div>
        )}

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 break-words text-[13.5px] font-semibold text-[var(--k-text)]">
                {displayName}
              </span>
              <Badge tone={isHuman ? "accent" : isAgent ? "violet" : "neutral"}>
                {isHuman ? "Human" : isAgent ? "Agent" : event.type}
              </Badge>
              {operatorMode && event.type !== "room.message" && (
                <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                  {event.type}
                </span>
              )}
            </div>
            <SeqStamp seq={event.seq} clock={clock} operatorMode={operatorMode} />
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

          {diffText && (
            <div className="mt-2.5 overflow-hidden rounded-xl border border-[var(--k-border)] bg-[var(--k-surface-warm)] py-1.5">
              <DiffCodeView content={diffText} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
