import {
  Archive,
  Download,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  Play,
  Plus,
  ShieldAlert,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { RoomDetailResponse } from "../../api/kumiro";
import {
  AgentBadgeAvatar,
  resolveAgentBrandId,
  resolveCatalogIconId,
} from "../../shared/agent-logos";
import { ConvergenceRoomIcon } from "../../shared/kumiro-icons";
import { Badge } from "../../shared/ui";
import type { RoomSocketStatus } from "../useRoomSocket";
import { useRoomCopy } from "./room-i18n";
import { resolveAvatarStatus, type PresenceInfo } from "./room-utils";

export type RoomConnectionStatus =
  RoomSocketStatus | "connected" | "polling" | "offline" | "error" | "closed";

export interface RoomHeaderProps {
  roomName: string;
  isPaused: boolean;
  pauseBusy: boolean;
  exportBusy: boolean;
  connectionStatus: RoomConnectionStatus;
  members: RoomDetailResponse["members"];
  presenceMap: Map<string, PresenceInfo>;
  stageOpen: boolean;
  onReconnect: () => void;
  onSelectAgent: (employeeId: string) => void;
  onOpenMembers: () => void;
  onAddAgent: () => void;
  onToggleDetails: () => void;
  onExport: (format: "json" | "markdown") => void;
  onRequestArchive: () => void;
  onRequestEmergencyStop: () => void;
  onResumeRoom: () => void;
}

export function resolveConnectionMeta(status: RoomConnectionStatus): {
  kind: "online" | "reconnecting" | "offline";
  dotClass: string;
} {
  if (status === "live" || status === "connected") {
    return { kind: "online", dotClass: "bg-[var(--k-success)]" };
  }
  if (status === "offline" || status === "error" || status === "closed") {
    return { kind: "offline", dotClass: "bg-[var(--k-danger)]" };
  }
  return { kind: "reconnecting", dotClass: "bg-[var(--k-warning)]" };
}

export function RoomHeader({
  roomName,
  isPaused,
  pauseBusy,
  exportBusy,
  connectionStatus,
  members,
  presenceMap,
  stageOpen,
  onReconnect,
  onSelectAgent,
  onOpenMembers,
  onAddAgent,
  onToggleDetails,
  onExport,
  onRequestArchive,
  onRequestEmergencyStop,
  onResumeRoom,
}: RoomHeaderProps) {
  const { t } = useRoomCopy();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (ev: Event) => {
      const target = ev.target as Node | null;
      if (target && menuWrapRef.current?.contains?.(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setMenuOpen(false);
      }
    };
    document.addEventListener?.("pointerdown", onPointerDown);
    document.addEventListener?.("mousedown", onPointerDown);
    window.addEventListener?.("keydown", onKeyDown);
    return () => {
      document.removeEventListener?.("pointerdown", onPointerDown);
      document.removeEventListener?.("mousedown", onPointerDown);
      window.removeEventListener?.("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const conn = resolveConnectionMeta(connectionStatus);
  const connLabel =
    conn.kind === "online"
      ? t("statusOnline")
      : conn.kind === "offline"
        ? t("statusOffline")
        : t("statusReconnecting");

  const visibleMembers = members.slice(0, 4);
  const overflowCount = Math.max(0, members.length - visibleMembers.length);

  return (
    <header className="flex min-h-[52px] min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-1.5 sm:px-4">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <ConvergenceRoomIcon size={17} className="shrink-0 text-[var(--k-accent)]" />
          <h1
            title={`#${roomName}`}
            className="min-w-0 truncate text-[14.5px] font-semibold tracking-[-0.015em] text-[var(--k-text)]"
          >
            #{roomName}
          </h1>
        </div>

        <button
          type="button"
          data-testid="room-connection-badge"
          data-connection-state={conn.kind}
          onClick={onReconnect}
          title={t("reconnectHint")}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-accent-border)]"
        >
          <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${conn.dotClass}`} />
          <span className="whitespace-nowrap">{connLabel}</span>
        </button>

        {isPaused && <Badge tone="danger">{t("paused")}</Badge>}

        <div className="flex shrink-0 items-center gap-1 sm:border-l sm:border-[var(--k-border)] sm:pl-2">
          {visibleMembers.length === 0 ? (
            <button
              type="button"
              onClick={onAddAgent}
              className="hidden items-center rounded-full border border-dashed border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--k-text-muted)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)] md:inline-flex"
            >
              {t("noAgents")}
            </button>
          ) : (
            <>
              <div className="hidden items-center -space-x-1 sm:flex">
                {visibleMembers.map((member) => {
                  const brandId = resolveAgentBrandId(member.display_name);
                  const iconId = resolveCatalogIconId(member.display_name);
                  const avatarStatus = resolveAvatarStatus(presenceMap.get(member.employee_id));
                  return (
                    <button
                      key={member.employee_id}
                      type="button"
                      onClick={() => onSelectAgent(member.employee_id)}
                      title={member.display_name}
                      aria-label={member.display_name}
                      className="rounded-[10px] ring-2 ring-[var(--k-surface)] transition-transform hover:z-10 hover:scale-105 focus-visible:z-10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
                    >
                      <AgentBadgeAvatar
                        brandId={brandId}
                        iconId={iconId}
                        size={24}
                        status={avatarStatus}
                      />
                    </button>
                  );
                })}
              </div>
              {overflowCount > 0 && (
                <button
                  type="button"
                  data-testid="header-members-overflow"
                  aria-label={`${t("viewAllMembers")} (+${overflowCount})`}
                  onClick={onOpenMembers}
                  className="inline-flex h-6 shrink-0 items-center justify-center rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 font-mono text-[11px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
                >
                  +{overflowCount}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-testid="header-add-agent-btn"
          aria-label={t("addAgent")}
          onClick={onAddAgent}
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-xl bg-[var(--k-accent)] px-2.5 text-[12px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)]"
        >
          <Plus className="h-3.5 w-3.5 shrink-0" />
          <span className="whitespace-nowrap">{t("addAgent")}</span>
        </button>

        <button
          type="button"
          data-testid="header-details-btn"
          aria-expanded={stageOpen}
          aria-label={stageOpen ? t("hideDetails") : t("showDetails")}
          onClick={onToggleDetails}
          className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl border px-2.5 text-[12px] font-medium transition-colors ${
            stageOpen
              ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
              : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
          }`}
        >
          {stageOpen ? (
            <PanelRightClose className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <PanelRightOpen className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="hidden whitespace-nowrap sm:inline">{t("details")}</span>
        </button>

        <div ref={menuWrapRef} className="relative">
          <button
            type="button"
            data-testid="header-overflow-btn"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={t("moreActions")}
            onClick={() => setMenuOpen((v) => !v)}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>

          {menuOpen && (
            <div
              role="menu"
              data-testid="header-overflow-menu"
              aria-label={t("moreActions")}
              className="absolute right-0 z-40 mt-1.5 w-56 overflow-hidden rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-1.5 shadow-[var(--k-shadow-float)]"
            >
              <button
                type="button"
                role="menuitem"
                disabled={exportBusy}
                onClick={() => {
                  setMenuOpen(false);
                  onExport("json");
                }}
                className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] font-medium text-[var(--k-text)] transition-colors hover:bg-[var(--k-hover)] disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5 text-[var(--k-text-muted)]" />
                {t("exportJson")}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={exportBusy}
                onClick={() => {
                  setMenuOpen(false);
                  onExport("markdown");
                }}
                className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] font-medium text-[var(--k-text)] transition-colors hover:bg-[var(--k-hover)] disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5 text-[var(--k-text-muted)]" />
                {t("exportMarkdown")}
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="menu-archive-room"
                onClick={() => {
                  setMenuOpen(false);
                  onRequestArchive();
                }}
                className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] font-medium text-[var(--k-text)] transition-colors hover:bg-[var(--k-hover)]"
              >
                <Archive className="h-3.5 w-3.5 text-[var(--k-text-muted)]" />
                {t("archiveRoom")}
              </button>
              <div className="my-1 border-t border-[var(--k-border-subtle)]" />
              {isPaused ? (
                <button
                  type="button"
                  role="menuitem"
                  disabled={pauseBusy}
                  data-testid="menu-resume-room"
                  onClick={() => {
                    setMenuOpen(false);
                    onResumeRoom();
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] font-semibold text-[var(--k-success)] transition-colors hover:bg-[var(--k-success-soft)] disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" />
                  {t("resumeRoom")}
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  disabled={pauseBusy}
                  data-testid="menu-emergency-stop"
                  onClick={() => {
                    setMenuOpen(false);
                    onRequestEmergencyStop();
                  }}
                  className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] font-semibold text-[var(--k-danger)] transition-colors hover:bg-[var(--k-danger-soft)] disabled:opacity-50"
                >
                  <ShieldAlert className="h-3.5 w-3.5" />
                  {t("emergencyStop")}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
