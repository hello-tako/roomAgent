import * as Dialog from "@radix-ui/react-dialog";
import {
  Cpu,
  Hash,
  Moon,
  Plus,
  Rocket,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  UserPlus,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { RoomSummary } from "../api";
import { useTheme } from "../lib/theme";
import { can } from "../permissions";

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rooms: readonly RoomSummary[];
  permissions: readonly string[];
  isOwner: boolean;
  onSelectRoom: (roomId: string) => void;
  onCreateTask: () => void;
  onInviteAgent: () => void;
  onOpenFleetDeck: () => void;
  onCreateRoom: () => void;
  onOpenAdmin: () => void;
  onOpenSettings: () => void;
  onOpenOnboarding: () => void;
}

interface PaletteAction {
  id: string;
  label: string;
  section: string;
  keywords: string;
  icon: ReactNode;
  run: () => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  rooms,
  permissions,
  isOwner,
  onSelectRoom,
  onCreateTask,
  onInviteAgent,
  onOpenFleetDeck,
  onCreateRoom,
  onOpenAdmin,
  onOpenSettings,
  onOpenOnboarding,
}: CommandPaletteProps) {
  const { theme, toggleTheme } = useTheme();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);

  // Global Cmd+K / Ctrl+K shortcut
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onOpenChange(!open);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIndex(0);
    }
  }, [open]);

  const actions = useMemo<PaletteAction[]>(() => {
    const items: PaletteAction[] = [];

    const canCreateTask = isOwner || can(permissions, "task.create");
    const canInvite = isOwner || can(permissions, "agent.invite") || can(permissions, "room.read");
    const canCreateRoom =
      isOwner || can(permissions, "room.create") || can(permissions, "organization.policy.manage");

    if (canCreateTask) {
      items.push({
        id: "action-create-task",
        label: "Create new task",
        section: "Actions",
        keywords: "new task issue work todo",
        icon: <Plus className="h-4 w-4 text-[var(--accent)]" />,
        run: onCreateTask,
      });
    }

    if (canInvite) {
      items.push({
        id: "action-invite-agent",
        label: "Invite agent (Claude, Codex, Gemini, Muse, CUE, Dots, GrokBot)",
        section: "Actions",
        keywords: "invite join code claude codex gemini muse cue dots grokbot mcp",
        icon: <UserPlus className="h-4 w-4 text-[var(--accent)]" />,
        run: onInviteAgent,
      });
    }

    items.push({
      id: "action-fleet-deck",
      label: "Inspect Agent Fleet & Runtime Adapters",
      section: "Actions",
      keywords: "fleet agents logos runtimes muse cue dots grokbot claude codex gemini rbac",
      icon: <Cpu className="h-4 w-4 text-[var(--accent)]" />,
      run: onOpenFleetDeck,
    });

    if (canCreateRoom) {
      items.push({
        id: "action-create-room",
        label: "Create new room",
        section: "Actions",
        keywords: "new room channel workspace",
        icon: <Hash className="h-4 w-4 text-[var(--accent)]" />,
        run: onCreateRoom,
      });
    }

    items.push(
      {
        id: "nav-admin-center",
        label: "Open Admin Control Center (RBAC, Breakers, Audit, Billing)",
        section: "Workspace",
        keywords: "admin governance rbac audit billing quotas breakers members leases",
        icon: <ShieldCheck className="h-4 w-4 text-[var(--accent)]" />,
        run: onOpenAdmin,
      },
      {
        id: "nav-settings",
        label: "Open Console Settings",
        section: "Workspace",
        keywords: "settings preferences theme shortcuts github policy security session",
        icon: <Settings className="h-4 w-4 text-[var(--text-muted)]" />,
        run: onOpenSettings,
      },
      {
        id: "nav-onboarding",
        label: "Launch Workspace Onboarding Wizard",
        section: "Workspace",
        keywords: "onboarding setup wizard getting started",
        icon: <Rocket className="h-4 w-4 text-[var(--accent)]" />,
        run: onOpenOnboarding,
      },
    );

    items.push({
      id: "action-toggle-theme",
      label: `Switch to ${theme === "dark" ? "light" : "dark"} mode`,
      section: "Preferences",
      keywords: "theme dark light mode appearance",
      icon:
        theme === "dark" ? (
          <Sun className="h-4 w-4 text-[var(--text-muted)]" />
        ) : (
          <Moon className="h-4 w-4 text-[var(--text-muted)]" />
        ),
      run: toggleTheme,
    });

    for (const room of rooms) {
      items.push({
        id: `room-${room.id}`,
        label: `# ${room.name}`,
        section: "Rooms",
        keywords: `room jump switch ${room.name}`,
        icon: <Hash className="h-4 w-4 text-[var(--text-muted)]" />,
        run: () => onSelectRoom(room.id),
      });
    }

    return items;
  }, [
    rooms,
    permissions,
    isOwner,
    theme,
    toggleTheme,
    onCreateTask,
    onInviteAgent,
    onOpenFleetDeck,
    onCreateRoom,
    onOpenAdmin,
    onOpenSettings,
    onOpenOnboarding,
    onSelectRoom,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q) ||
        item.section.toLowerCase().includes(q),
    );
  }, [actions, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  function executeItem(item: PaletteAction) {
    onOpenChange(false);
    item.run();
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/65 backdrop-blur-[1px]" />
        <Dialog.Content
          aria-label="Command palette"
          data-testid="command-palette"
          style={{ boxShadow: "var(--shadow-modal)" }}
          className="fixed top-[18%] left-1/2 z-50 w-[min(92vw,560px)] -translate-x-1/2 overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]"
        >
          <Dialog.Title className="sr-only">Command palette</Dialog.Title>
          <Dialog.Description className="sr-only">
            Quickly jump to rooms or run workspace commands.
          </Dialog.Description>

          <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3">
            <Search className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
            <input
              type="text"
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSelectedIndex((prev) => (filtered.length ? (prev + 1) % filtered.length : 0));
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSelectedIndex((prev) =>
                    filtered.length ? (prev - 1 + filtered.length) % filtered.length : 0,
                  );
                } else if (e.key === "Enter" && filtered[selectedIndex]) {
                  e.preventDefault();
                  executeItem(filtered[selectedIndex]!);
                }
              }}
              placeholder="Jump to a room, inspect Agent Fleet, create a task, or invite…"
              aria-label="Search commands"
              className="w-full border-0 bg-transparent text-[14px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)] focus:outline-none"
              style={{ boxShadow: "none" }}
            />
            <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
              ESC
            </kbd>
          </div>

          <div className="max-h-80 overflow-y-auto p-2">
            {filtered.length === 0 ? (
              <div className="px-3 py-8 text-center text-[13px] text-[var(--text-muted)]">
                No matching rooms or commands.
              </div>
            ) : (
              filtered.map((item, idx) => {
                const active = idx === selectedIndex;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeItem(item)}
                    className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-[13px] transition-colors ${
                      active
                        ? "bg-[var(--accent-soft)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      {item.icon}
                      <span className="truncate font-medium">{item.label}</span>
                    </span>
                    <span className="shrink-0 text-[11px] text-[var(--text-subtle)]">
                      {item.section}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
