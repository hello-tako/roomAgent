import {
  AtSign,
  CornerDownLeft,
  ListTodo,
  StickyNote,
  Terminal,
  User,
  Users,
  type LucideIcon,
} from "lucide-react";
import { AgentBadgeAvatar, AGENT_BRANDS, resolveAgentBrandId } from "../shared/agent-logos";
import { Badge } from "../shared/ui";

export interface StructuredSlashCommand {
  id: string;
  trigger: string;
  syntax: string;
  insertText: string;
  description: string;
  category: "structured" | "room";
  icon: LucideIcon;
}

export const STRUCTURED_SLASH_COMMANDS: readonly StructuredSlashCommand[] = [
  {
    id: "task",
    trigger: "/task",
    syntax: "/task <title>",
    insertText: "/task ",
    description: "Create a task in this room",
    category: "room",
    icon: ListTodo,
  },
  {
    id: "note",
    trigger: "/note",
    syntax: "/note <text>",
    insertText: "/note ",
    description: "Save a durable note to room memory",
    category: "room",
    icon: StickyNote,
  },
];

export interface RoomMentionCandidate {
  id: string;
  displayName: string;
  role: string;
  presence: string;
  avatarStatus: "online" | "working" | "idle" | "tripped";
  inRoom: boolean;
  kind?: "agent" | "human" | "broadcast";
  notifyCount?: number;
}

export function filterStructuredSlashCommands(query: string): StructuredSlashCommand[] {
  const clean = query.trim().toLowerCase();
  if (!clean || clean === "/") {
    return [...STRUCTURED_SLASH_COMMANDS];
  }
  const stripped = clean.replace(/^\//, "");
  return STRUCTURED_SLASH_COMMANDS.filter(
    (item) =>
      item.trigger.toLowerCase().startsWith(clean) ||
      item.id.toLowerCase().includes(stripped) ||
      item.description.toLowerCase().includes(stripped),
  );
}

export function deriveAgentRoleLabel(displayName: string, explicitRole?: string | null): string {
  if (explicitRole && explicitRole.trim()) return explicitRole.trim();
  const brandId = resolveAgentBrandId(displayName);
  const vendor = AGENT_BRANDS[brandId].vendor;
  const lower = displayName.toLowerCase();
  if (lower.includes("review")) return `${vendor} · Reviewer`;
  if (lower.includes("build") || lower.includes("codex")) return `${vendor} · Builder`;
  if (lower.includes("claude")) return `${vendor} · Coding Lead`;
  if (lower.includes("gemini")) return `${vendor} · Architect`;
  if (lower.includes("cursor")) return `${vendor} · IDE Agent`;
  return `${vendor} · Room Agent`;
}

export function SlashCommandPopover({
  items,
  activeIndex,
  heading = "Actions",
  onHighlight,
  onSelect,
  onClose,
}: {
  items: readonly StructuredSlashCommand[];
  activeIndex: number;
  heading?: string;
  onHighlight: (index: number) => void;
  onSelect: (item: StructuredSlashCommand) => void;
  onClose: () => void;
}) {
  if (items.length === 0) return null;

  return (
    <div
      data-testid="slash-command-popover"
      className="mb-2 overflow-hidden rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] shadow-[var(--k-shadow-float)]"
    >
      <div className="flex items-center justify-between border-b border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-3 py-2">
        <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-secondary)] uppercase">
          <Terminal className="h-3.5 w-3.5 text-[var(--k-accent)]" />
          {heading}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md px-1.5 py-0.5 font-mono text-[10px] text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
        >
          Esc
        </button>
      </div>

      <div
        id="room-slash-listbox"
        role="listbox"
        aria-label={heading}
        className="max-h-56 space-y-0.5 overflow-y-auto p-1.5"
      >
        {items.map((item, index) => {
          const Icon = item.icon;
          const active = index === activeIndex;
          const argHint = item.syntax.startsWith(item.trigger)
            ? item.syntax.slice(item.trigger.length).trim()
            : item.syntax;
          return (
            <button
              key={item.id}
              id={`slash-opt-${item.id}`}
              type="button"
              role="option"
              aria-selected={active}
              onMouseEnter={() => onHighlight(index)}
              onClick={() => onSelect(item)}
              className={`flex w-full items-center justify-between gap-3 rounded-xl border px-2.5 py-2 text-left transition-colors ${
                active
                  ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)]"
                  : "border-transparent hover:bg-[var(--k-hover)]"
              }`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span
                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
                    active
                      ? "border-[var(--k-accent-border)] bg-[var(--k-surface)] text-[var(--k-accent)]"
                      : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <code
                      translate="no"
                      className="notranslate font-mono text-[12px] font-semibold text-[var(--k-accent)]"
                    >
                      {item.trigger}
                    </code>
                    {argHint && (
                      <code
                        translate="no"
                        className="notranslate truncate font-mono text-[10.5px] text-[var(--k-text-muted)]"
                      >
                        {argHint}
                      </code>
                    )}
                  </div>
                  <div className="truncate text-[11.5px] text-[var(--k-text-secondary)]">
                    {item.description}
                  </div>
                </div>
              </div>
              {active && (
                <span className="hidden shrink-0 items-center gap-1 rounded-md border border-[var(--k-accent-border)] bg-[var(--k-surface)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--k-accent)] sm:inline-flex">
                  <CornerDownLeft className="h-2.5 w-2.5" />
                  Tab / Enter
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function AgentMentionPopover({
  items,
  activeIndex,
  heading = "Mentions",
  onHighlight,
  onSelect,
  onClose,
}: {
  items: readonly RoomMentionCandidate[];
  activeIndex: number;
  heading?: string;
  onHighlight: (index: number) => void;
  onSelect: (candidate: RoomMentionCandidate) => void;
  onClose: () => void;
}) {
  if (items.length === 0) return null;

  return (
    <div
      data-testid="agent-mention-popover"
      className="mb-2 overflow-hidden rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] shadow-[var(--k-shadow-float)]"
    >
      <div className="flex items-center justify-between border-b border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-3 py-2">
        <span className="inline-flex items-center gap-1.5 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-secondary)] uppercase">
          <AtSign className="h-3.5 w-3.5 text-[var(--k-accent)]" />
          {heading}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md px-1.5 py-0.5 font-mono text-[10px] text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
        >
          Esc
        </button>
      </div>

      <div
        id="room-mention-listbox"
        role="listbox"
        aria-label={heading}
        className="max-h-56 space-y-0.5 overflow-y-auto p-1.5"
      >
        {items.map((candidate, index) => {
          const active = index === activeIndex;
          const kind = candidate.kind ?? "agent";
          const brandId = resolveAgentBrandId(candidate.displayName);
          const handle = candidate.displayName.replace(/^@/, "").replace(/\s+/g, "-");

          return (
            <button
              key={candidate.id}
              id={`mention-opt-${candidate.id}`}
              type="button"
              role="option"
              aria-selected={active}
              onMouseEnter={() => onHighlight(index)}
              onClick={() => onSelect(candidate)}
              className={`flex w-full items-center justify-between gap-2.5 rounded-xl border px-2.5 py-2 text-left transition-colors ${
                active
                  ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)]"
                  : "border-transparent hover:bg-[var(--k-hover)]"
              }`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                {kind === "broadcast" ? (
                  <span className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                    <Users className="h-3.5 w-3.5" />
                  </span>
                ) : kind === "human" ? (
                  <span className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]">
                    <User className="h-3.5 w-3.5" />
                  </span>
                ) : (
                  <AgentBadgeAvatar brandId={brandId} size={26} status={candidate.avatarStatus} />
                )}
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[12.5px] font-semibold text-[var(--k-text)]">
                      {candidate.displayName}
                    </span>
                    <code
                      translate="no"
                      className="notranslate font-mono text-[10.5px] text-[var(--k-accent)]"
                    >
                      @{handle}
                    </code>
                  </div>
                  <div className="truncate text-[11px] text-[var(--k-text-muted)]">
                    {candidate.role}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <Badge
                  tone={
                    kind === "broadcast"
                      ? "accent"
                      : kind === "human"
                        ? "neutral"
                        : candidate.avatarStatus === "online"
                          ? "success"
                          : candidate.avatarStatus === "working"
                            ? "warning"
                            : candidate.avatarStatus === "tripped"
                              ? "danger"
                              : "neutral"
                  }
                >
                  {candidate.presence}
                </Badge>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
