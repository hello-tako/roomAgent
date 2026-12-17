import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitPullRequest,
  PauseCircle,
  PlayCircle,
  Send,
  Sparkles,
  User,
} from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { requestJson, type RoomEvent } from "../api/kumiro";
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

export interface ElicitationChoiceOption {
  id: string;
  label: string;
  description?: string;
}

export interface ElicitationAnswerState {
  status: "pending" | "answered" | "expired";
  selectedOptionId?: string | null;
  selectedOptionLabel?: string | null;
  responseText?: string | null;
}

function parseElicitationOptions(payload: Record<string, unknown>): ElicitationChoiceOption[] {
  let raw: unknown = payload.options;
  if (!Array.isArray(raw) && typeof payload.options_json === "string") {
    try {
      raw = JSON.parse(payload.options_json);
    } catch {
      raw = [];
    }
  }
  if (!Array.isArray(raw)) return [];
  const out: ElicitationChoiceOption[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as ElicitationChoiceOption).id === "string" &&
      typeof (item as ElicitationChoiceOption).label === "string"
    ) {
      const candidate = item as ElicitationChoiceOption;
      out.push({
        id: candidate.id,
        label: candidate.label,
        ...(typeof candidate.description === "string" && candidate.description.trim()
          ? { description: candidate.description }
          : {}),
      });
    }
  }
  return out;
}

export interface RoomEventCardProps {
  event: RoomEvent;
  orgId?: string;
  operatorMode?: boolean;
  onInspectTasks?: () => void;
  onInspectLeases?: () => void;
  elicitationAnswer?: ElicitationAnswerState;
  onRespondElicitation?: (input: {
    elicitationId: string;
    selectedOptionId?: string;
    responseText?: string;
  }) => Promise<void> | void;
  actions?: ReactNode;
  footer?: ReactNode;
  className?: string;
}

function shortShaDigest(event: RoomEvent): string | undefined {
  const payload = event.payload ?? {};
  for (const key of ["digest", "sha256", "entry_hash", "payload_digest"] as const) {
    const raw = payload[key];
    if (typeof raw === "string" && raw.trim().length > 0) {
      const clean = raw.trim().replace(/^sha256:/i, "");
      return `sha256:${clean.slice(0, 8)}`;
    }
  }
  return undefined;
}

function SeqStamp({
  seq,
  clock,
  digest,
  operatorMode,
}: {
  seq: number;
  clock: string;
  digest?: string;
  operatorMode?: boolean;
}) {
  if (seq <= 0) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] text-[var(--k-cyan-text)]">
        <span className="rounded-md border border-[var(--k-cyan-border)] bg-[var(--k-cyan-soft)] px-1.5 py-0.5 font-semibold">
          LIVE
        </span>
        {clock && <span className="text-[var(--k-text-muted)]">{clock}</span>}
      </span>
    );
  }
  if (operatorMode) {
    return (
      <span
        data-testid="operator-seq-stamp"
        className="inline-flex shrink-0 flex-wrap items-center gap-1.5 font-mono text-[11px] text-[var(--k-text-secondary)]"
      >
        <span
          translate="no"
          className="notranslate rounded-md border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-semibold text-[var(--k-text)]"
        >
          seq #{seq}
        </span>
        {digest && (
          <code
            translate="no"
            className="notranslate rounded-md border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--k-text-muted)]"
          >
            {digest}
          </code>
        )}
        {clock && <span className="text-[var(--k-text-muted)]">{clock}</span>}
      </span>
    );
  }
  return clock ? (
    <span className="shrink-0 font-mono text-[10.5px] text-[var(--k-text-muted)]">{clock}</span>
  ) : null;
}

export function RoomEventCard({
  event,
  orgId,
  operatorMode = false,
  onInspectTasks,
  onInspectLeases,
  elicitationAnswer,
  onRespondElicitation,
  actions,
  footer,
  className = "",
}: RoomEventCardProps) {
  const payload = event.payload ?? {};
  const clock = formatClock(event.created_at);
  const digest = shortShaDigest(event);
  const [traceOpen, setTraceOpen] = useState(operatorMode);
  useEffect(() => {
    setTraceOpen(operatorMode);
  }, [operatorMode]);
  const [localAnswer, setLocalAnswer] = useState<ElicitationAnswerState | null>(null);
  const [submittingChoice, setSubmittingChoice] = useState<string | null>(null);
  const [freeTextReply, setFreeTextReply] = useState("");
  const [elicitationError, setElicitationError] = useState<string | null>(null);

  const displayName = event.actor_name ?? (event.actor_id || event.actor_type);
  const brandId = resolveAgentBrandId(displayName);
  const diffText = extractDiffText(payload);

  // Interactive 1-Tap Human Elicitation Choice Card
  if (event.type === "agent.elicitation.requested") {
    const elicitationId = typeof payload.elicitation_id === "string" ? payload.elicitation_id : "";
    const question =
      typeof payload.question === "string"
        ? payload.question
        : (event.body ?? "Agent requested human input");
    const options = parseElicitationOptions(payload);
    const allowFreeText = payload.allow_free_text !== false && payload.allow_free_text !== 0;
    const expiresAt = typeof payload.expires_at === "string" ? payload.expires_at : null;
    const isPastExpiry = expiresAt ? Date.parse(expiresAt) <= Date.now() : false;
    const resolvedAnswer = localAnswer ?? elicitationAnswer;
    const isAnswered = resolvedAnswer?.status === "answered";
    const isExpired = !isAnswered && (resolvedAnswer?.status === "expired" || isPastExpiry);
    const chosenOptionId = resolvedAnswer?.selectedOptionId ?? null;
    const chosenOption = options.find((o) => o.id === chosenOptionId);
    const chosenLabel =
      resolvedAnswer?.selectedOptionLabel ??
      chosenOption?.label ??
      resolvedAnswer?.responseText ??
      chosenOptionId ??
      "Submitted";

    const submitElicitationChoice = async (input: {
      selectedOptionId?: string;
      responseText?: string;
    }) => {
      if (!elicitationId || isAnswered || isExpired || submittingChoice !== null) return;
      const busyKey = input.selectedOptionId ?? "__text__";
      setSubmittingChoice(busyKey);
      setElicitationError(null);
      try {
        if (onRespondElicitation) {
          await onRespondElicitation({
            elicitationId,
            ...(input.selectedOptionId ? { selectedOptionId: input.selectedOptionId } : {}),
            ...(input.responseText ? { responseText: input.responseText } : {}),
          });
        } else if (orgId && event.room_id) {
          await requestJson(
            `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(event.room_id)}/elicitations/${encodeURIComponent(elicitationId)}/respond`,
            {
              method: "POST",
              body: {
                ...(input.selectedOptionId ? { selected_option_id: input.selectedOptionId } : {}),
                ...(input.responseText ? { response_text: input.responseText } : {}),
              },
            },
          );
        } else {
          throw new Error("Missing room context for elicitation response.");
        }
        const matchedOpt = options.find((o) => o.id === input.selectedOptionId);
        setLocalAnswer({
          status: "answered",
          selectedOptionId: input.selectedOptionId ?? null,
          selectedOptionLabel: matchedOpt?.label ?? null,
          responseText: input.responseText ?? null,
        });
        setFreeTextReply("");
      } catch (err) {
        setElicitationError(err instanceof Error ? err.message : "Could not submit choice.");
      } finally {
        setSubmittingChoice(null);
      }
    };

    const handleFreeTextSubmit = (e: FormEvent) => {
      e.preventDefault();
      const trimmed = freeTextReply.trim();
      if (!trimmed) return;
      void submitElicitationChoice({ responseText: trimmed });
    };

    return (
      <div
        className={`group min-w-0 overflow-hidden rounded-2xl border px-4 py-3.5 shadow-[var(--k-shadow-card)] ${
          isAnswered
            ? "border-[var(--k-success-border)] bg-[var(--k-surface)]"
            : isExpired
              ? "border-[var(--k-border)] bg-[var(--k-surface)]"
              : "border-[var(--k-accent-border)] bg-[var(--k-surface)]"
        }`}
      >
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <div className="mt-0.5 shrink-0">
              <AgentBadgeAvatar brandId={brandId} size={30} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-semibold text-[var(--k-text)]">
                  {displayName}
                </span>
                {isAnswered ? (
                  <Badge tone="success">Answered: {chosenLabel}</Badge>
                ) : isExpired ? (
                  <Badge tone="neutral">EXPIRED</Badge>
                ) : (
                  <Badge tone="accent">1-Tap Input Requested</Badge>
                )}
                {operatorMode && elicitationId && (
                  <code
                    translate="no"
                    className="notranslate rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--k-text-muted)]"
                  >
                    {elicitationId}
                  </code>
                )}
              </div>

              <p className="mt-1.5 break-words text-[13.5px] font-medium leading-relaxed text-[var(--k-text)]">
                {question}
              </p>

              {options.length > 0 && (
                <div
                  role="group"
                  aria-label="1-tap human choice chips"
                  className="mt-2.5 flex flex-wrap items-center gap-2"
                >
                  {options.map((opt) => {
                    const isSelected = isAnswered && chosenOptionId === opt.id;
                    const isChipDisabled =
                      isAnswered || isExpired || submittingChoice !== null || !elicitationId;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={isChipDisabled}
                        aria-pressed={isSelected}
                        title={opt.description ?? opt.label}
                        onClick={() => void submitElicitationChoice({ selectedOptionId: opt.id })}
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-left text-[12.5px] font-semibold shadow-[var(--k-shadow-xs)] transition-colors ${
                          isSelected
                            ? "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]"
                            : isAnswered || isExpired
                              ? "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)] opacity-65"
                              : "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] hover:bg-[var(--k-accent)] hover:text-[var(--k-accent-fg)]"
                        } disabled:cursor-not-allowed`}
                      >
                        {isSelected && <Check className="h-3.5 w-3.5 shrink-0" />}
                        <span>{opt.label}</span>
                        {operatorMode && (
                          <code
                            translate="no"
                            className="notranslate font-mono text-[10px] opacity-75"
                          >
                            ({opt.id})
                          </code>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {allowFreeText && !isAnswered && !isExpired && elicitationId && (
                <form onSubmit={handleFreeTextSubmit} className="mt-2.5 flex items-center gap-2">
                  <input
                    type="text"
                    value={freeTextReply}
                    onChange={(e) => setFreeTextReply(e.target.value)}
                    disabled={submittingChoice !== null}
                    maxLength={2000}
                    aria-label="Custom elicitation response"
                    placeholder="Or type a custom response…"
                    className="min-w-0 flex-1 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                  />
                  <button
                    type="submit"
                    disabled={submittingChoice !== null || !freeTextReply.trim()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[12px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)] disabled:opacity-45"
                  >
                    <Send className="h-3 w-3" />
                    Reply
                  </button>
                </form>
              )}

              {isAnswered && resolvedAnswer?.responseText && (
                <p className="mt-2 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-3 py-1.5 text-[12px] text-[var(--k-text)]">
                  Response: {resolvedAnswer.responseText}
                </p>
              )}

              {elicitationError && (
                <p role="alert" className="mt-2 text-[12px] font-medium text-[var(--k-danger)]">
                  {elicitationError}
                </p>
              )}
            </div>
          </div>
          <SeqStamp seq={event.seq} clock={clock} digest={digest} operatorMode={operatorMode} />
        </div>
      </div>
    );
  }

  // Durable Human Elicitation Response Confirmation Card
  if (event.type === "agent.elicitation.responded") {
    const selectedLabel =
      typeof payload.selected_option_label === "string" && payload.selected_option_label
        ? payload.selected_option_label
        : typeof payload.selected_option_id === "string" && payload.selected_option_id
          ? payload.selected_option_id
          : null;
    const responseText =
      typeof payload.response_text === "string" && payload.response_text
        ? payload.response_text
        : null;
    const elicitationId =
      typeof payload.elicitation_id === "string" ? payload.elicitation_id : null;
    return (
      <div className="group min-w-0 overflow-hidden rounded-xl border border-[var(--k-success-border)] bg-[var(--k-surface)] px-3.5 py-2.5 shadow-[var(--k-shadow-xs)]">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--k-success)]" />
            <span className="text-[12.5px] font-semibold text-[var(--k-text)]">
              Human answered elicitation
            </span>
            {selectedLabel && <Badge tone="success">{selectedLabel}</Badge>}
            {responseText && (
              <span className="min-w-0 break-words text-[12.5px] text-[var(--k-text-secondary)]">
                · {responseText}
              </span>
            )}
            {operatorMode && elicitationId && (
              <code
                translate="no"
                className="notranslate font-mono text-[10.5px] text-[var(--k-text-muted)]"
              >
                {elicitationId}
              </code>
            )}
          </div>
          <SeqStamp seq={event.seq} clock={clock} digest={digest} operatorMode={operatorMode} />
        </div>
      </div>
    );
  }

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
        <SeqStamp seq={event.seq} clock={clock} digest={digest} operatorMode={operatorMode} />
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
                {operatorMode && (
                  <Badge tone="neutral">
                    <span translate="no" className="notranslate">
                      {event.type}
                    </span>
                  </Badge>
                )}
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
          <SeqStamp seq={event.seq} clock={clock} digest={digest} operatorMode={operatorMode} />
        </div>
      </div>
    );
  }

  // Collapsible Glass-Box Thought / Tool-Call Trace Card
  if (hasTracePayload(event.type, payload)) {
    const isThought = event.type === "agent.activity.thought" || payload.kind === "thought";
    const toolName =
      typeof payload.tool_name === "string" && payload.tool_name
        ? payload.tool_name
        : typeof payload.tool === "string" && payload.tool
          ? payload.tool
          : isThought
            ? "thought"
            : event.type;
    const activityId =
      typeof payload.activity_id === "string" && payload.activity_id ? payload.activity_id : null;
    const taskId = typeof payload.task_id === "string" && payload.task_id ? payload.task_id : null;
    const summaryText =
      typeof payload.summary === "string"
        ? payload.summary
        : typeof payload.thought === "string"
          ? payload.thought
          : (event.body ?? `Executed ${toolName}`);
    const durationMs = typeof payload.duration_ms === "number" ? `${payload.duration_ms}ms` : null;
    const rawStatus = typeof payload.status === "string" ? payload.status.toLowerCase() : "trace";
    const traceStatus = rawStatus.toUpperCase();
    const statusTone: "cyan" | "success" | "danger" | "neutral" =
      rawStatus === "completed"
        ? "success"
        : rawStatus === "failed"
          ? "danger"
          : rawStatus === "running"
            ? "cyan"
            : "neutral";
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
                <Badge tone="cyan">
                  <span translate="no" className="notranslate">
                    {toolName}
                  </span>
                </Badge>
                {rawStatus !== "trace" && <Badge tone={statusTone}>{traceStatus}</Badge>}
                {durationMs && (
                  <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                    {durationMs}
                  </span>
                )}
                {operatorMode && activityId && (
                  <code
                    translate="no"
                    className="notranslate rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--k-text-muted)]"
                  >
                    {activityId}
                  </code>
                )}
                {operatorMode && taskId && (
                  <code
                    translate="no"
                    className="notranslate rounded border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--k-text-muted)]"
                  >
                    {taskId}
                  </code>
                )}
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
              <SeqStamp seq={event.seq} clock={clock} digest={digest} operatorMode={operatorMode} />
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
            <Badge tone={eventTone(event.type)}>
              <span translate="no" className="notranslate">
                {event.type}
              </span>
            </Badge>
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
            <SeqStamp seq={event.seq} clock={clock} digest={digest} operatorMode={operatorMode} />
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
              operatorMode ? (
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
                  {typeof payload.ttl_seconds === "number" && (
                    <code
                      translate="no"
                      className="notranslate rounded-md border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--k-text-muted)]"
                    >
                      ttl:{payload.ttl_seconds}s
                    </code>
                  )}
                </div>
              ) : (
                <span className="min-w-0 break-words text-[12.5px] text-[var(--k-text-secondary)]">
                  {patterns.length === 1
                    ? `${displayName} locked 1 path`
                    : `${displayName} locked ${patterns.length} paths`}
                </span>
              )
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
            <SeqStamp seq={event.seq} clock={clock} digest={digest} operatorMode={operatorMode} />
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
            <Badge tone={eventTone(event.type)}>
              <span translate="no" className="notranslate">
                {event.type}
              </span>
            </Badge>
            <span className="min-w-0 break-words text-[13px] font-medium text-[var(--k-text)]">
              {event.body ??
                (typeof payload.filename === "string" ? payload.filename : "Evidence recorded")}
            </span>
          </div>
          <SeqStamp seq={event.seq} clock={clock} digest={digest} operatorMode={operatorMode} />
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
      } ${className}`}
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
                {isHuman ? (
                  "Human"
                ) : isAgent ? (
                  "Agent"
                ) : (
                  <span translate="no" className="notranslate">
                    {event.type}
                  </span>
                )}
              </Badge>
              {operatorMode &&
                event.type !== "room.message" &&
                event.type !== "message.created" && (
                  <span
                    translate="no"
                    className="notranslate font-mono text-[10.5px] text-[var(--k-text-muted)]"
                  >
                    {event.type}
                  </span>
                )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {actions}
              <SeqStamp seq={event.seq} clock={clock} digest={digest} operatorMode={operatorMode} />
            </div>
          </div>

          <div className="mt-1.5 min-w-0 break-words">
            {event.body ? (
              <RoomMarkdown text={event.body} />
            ) : (
              <div
                translate="no"
                className="notranslate break-words font-mono text-[11.5px] text-[var(--k-text-muted)]"
              >
                {event.type}
              </div>
            )}
          </div>

          {diffText && (
            <div className="mt-2.5 overflow-hidden rounded-xl border border-[var(--k-border)] bg-[var(--k-surface-warm)] py-1.5">
              <DiffCodeView content={diffText} />
            </div>
          )}

          {footer}
        </div>
      </div>
    </div>
  );
}
