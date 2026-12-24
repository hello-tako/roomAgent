import { X } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { isFeatureDisabledError } from "../../api/errors";
import type { EmployeeSummary, LeaseItem, RoomDetailResponse, RoomEvent } from "../../api/kumiro";
import { listRichArtifacts, type RichArtifactRecord } from "../../api/w3";
import { StageDocsTab, StageMediaTab } from "./StageDocsTab";
import { StageAutonomyTab } from "./StageAutonomyTab";
import { StageCodeTab, StageMembersTab, StageTasksTab } from "./StageWorkTabs";
import { useRoomCopy } from "./room-i18n";
import {
  STAGE_MAX_WIDTH,
  STAGE_MIN_WIDTH,
  type NormalizedMemoryNote,
  type PresenceInfo,
  type RoomBoardTask,
  type StageTab,
  type ViewportTier,
} from "./room-utils";

export interface RoomRightStageProps {
  orgId: string;
  roomId: string;
  open: boolean;
  tier: ViewportTier;
  width: number;
  activeTab: StageTab;
  fourthTab: "code" | "media" | null;
  tasks: RoomBoardTask[];
  leases: LeaseItem[];
  events: RoomEvent[];
  memoryNotes: NormalizedMemoryNote[];
  memoryDisabled: boolean;
  detail: RoomDetailResponse;
  orgEmployees: EmployeeSummary[];
  presenceMap: Map<string, PresenceInfo>;
  memberNames: Map<string, string>;
  currentUser: { id: string; displayName: string };
  canManageAgentProfiles: boolean;
  canManageRoomConfig: boolean;
  artifactsVersion: number;
  onSelectTab: (tab: StageTab) => void;
  onClose: () => void;
  onStartResize: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onResizeKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  onSelectTask: (task: RoomBoardTask) => void;
  onNewTask: () => void;
  onAddNote: () => void;
  onSelectAgent: (employeeId: string) => void;
  onAddAgent: () => void;
  onRefreshMembers: () => void;
}

export function RoomRightStage(props: RoomRightStageProps) {
  const {
    orgId,
    roomId,
    open,
    tier,
    width,
    activeTab,
    fourthTab,
    artifactsVersion,
    onSelectTab,
    onClose,
    onStartResize,
    onResizeKeyDown,
  } = props;
  const { t } = useRoomCopy();
  const [artifacts, setArtifacts] = useState<RichArtifactRecord[]>([]);
  const [artifactsDisabled, setArtifactsDisabled] = useState(false);
  const loadedKeyRef = useRef<string | null>(null);

  const tabs = useMemo(() => {
    const base: Array<{ id: StageTab; label: string }> = [
      { id: "tasks", label: t("tabTasks") },
      { id: "docs", label: t("tabDocs") },
      { id: "members", label: t("tabMembers") },
      { id: "autonomy", label: t("tabAutonomy") },
    ];
    if (fourthTab === "code") base.push({ id: "code", label: t("tabCode") });
    else if (fourthTab === "media") base.push({ id: "media", label: t("tabMedia") });
    return base;
  }, [fourthTab, t]);

  const effectiveTab: StageTab = tabs.some((item) => item.id === activeTab) ? activeTab : "tasks";

  useEffect(() => {
    if (!open || tier === "wide") return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener?.("keydown", onKeyDown);
    return () => window.removeEventListener?.("keydown", onKeyDown);
  }, [onClose, open, tier]);

  useEffect(() => {
    setArtifacts([]);
    setArtifactsDisabled(false);
    loadedKeyRef.current = null;
  }, [orgId, roomId]);

  useEffect(() => {
    if (!open || !orgId || !roomId) return;
    if (effectiveTab !== "docs" && effectiveTab !== "code" && effectiveTab !== "media") return;
    const loadKey = `${orgId}:${roomId}:${artifactsVersion}`;
    if (loadedKeyRef.current === loadKey) return;
    let cancelled = false;
    void listRichArtifacts(orgId, roomId)
      .then((res) => {
        if (cancelled) return;
        loadedKeyRef.current = loadKey;
        setArtifacts(res.items ?? []);
        setArtifactsDisabled(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (isFeatureDisabledError(err)) {
          loadedKeyRef.current = loadKey;
          setArtifactsDisabled(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [artifactsVersion, effectiveTab, open, orgId, roomId]);

  if (!open) return null;

  const panelBody = (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--k-border)] px-3 py-2">
        <div
          role="tablist"
          aria-label={t("details")}
          data-testid="room-stage-tablist"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap"
        >
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              data-testid={`stage-tab-${tab.id}`}
              aria-selected={tab.id === effectiveTab}
              onClick={() => onSelectTab(tab.id)}
              className={`shrink-0 rounded-lg px-2.5 py-1 text-[12px] font-medium whitespace-nowrap transition-colors ${
                tab.id === effectiveTab
                  ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                  : "text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          aria-label={t("hideDetails")}
          onClick={onClose}
          className="shrink-0 rounded-lg p-1 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3.5">
        {effectiveTab === "tasks" && (
          <StageTasksTab
            tasks={props.tasks}
            memberNames={props.memberNames}
            onSelectTask={props.onSelectTask}
            onNewTask={props.onNewTask}
          />
        )}
        {effectiveTab === "docs" && (
          <StageDocsTab
            orgId={orgId}
            roomId={roomId}
            artifacts={artifacts}
            artifactsDisabled={artifactsDisabled}
            memoryNotes={props.memoryNotes}
            memoryDisabled={props.memoryDisabled}
            onAddNote={props.onAddNote}
          />
        )}
        {effectiveTab === "members" && (
          <StageMembersTab
            detail={props.detail}
            orgEmployees={props.orgEmployees}
            presenceMap={props.presenceMap}
            currentUser={props.currentUser}
            onSelectAgent={props.onSelectAgent}
            onAddAgent={props.onAddAgent}
            onRefreshMembers={props.onRefreshMembers}
          />
        )}
        {effectiveTab === "code" && (
          <StageCodeTab leases={props.leases} artifacts={artifacts} events={props.events} />
        )}
        {effectiveTab === "media" && <StageMediaTab artifacts={artifacts} />}
        {effectiveTab === "autonomy" && (
          <StageAutonomyTab
            orgId={orgId}
            roomId={roomId}
            canManageAgentProfiles={props.canManageAgentProfiles}
            canManageRoomConfig={props.canManageRoomConfig}
          />
        )}
      </div>
    </div>
  );

  if (tier === "wide") {
    return (
      <div className="flex h-full shrink-0" data-testid="room-right-stage" data-stage-mode="wide">
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t("resizeStage")}
          aria-valuemin={STAGE_MIN_WIDTH}
          aria-valuemax={STAGE_MAX_WIDTH}
          aria-valuenow={width}
          onPointerDown={onStartResize}
          onKeyDown={onResizeKeyDown}
          className="w-1.5 shrink-0 cursor-col-resize border-l border-[var(--k-border)] bg-transparent transition-colors hover:bg-[var(--k-accent-soft)] focus-visible:bg-[var(--k-accent-soft)] focus-visible:outline-none"
        />
        <aside
          style={{ width: `${width}px` }}
          className="flex h-full shrink-0 flex-col bg-[var(--k-surface)]"
        >
          {panelBody}
        </aside>
      </div>
    );
  }

  return (
    <div
      data-testid="room-right-stage"
      data-stage-mode={tier}
      role="dialog"
      aria-modal="true"
      aria-label={t("details")}
      className="fixed inset-0 z-[60]"
    >
      <div
        aria-hidden="true"
        data-testid="room-stage-backdrop"
        onClick={onClose}
        className="fixed inset-0 bg-[var(--k-backdrop)]"
      />
      <aside
        className={
          tier === "compact"
            ? "fixed inset-x-0 bottom-0 z-10 flex max-h-[82dvh] flex-col rounded-t-2xl border-t border-[var(--k-border)] bg-[var(--k-surface)] pb-[env(safe-area-inset-bottom)] shadow-[var(--k-shadow-modal)]"
            : "fixed top-0 right-0 bottom-0 z-10 flex w-[380px] max-w-full flex-col border-l border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-modal)]"
        }
      >
        {tier === "compact" && (
          <div className="flex justify-center pt-2 pb-1">
            <span
              aria-hidden="true"
              className="h-1 w-10 rounded-full bg-[var(--k-border-strong)]"
            />
          </div>
        )}
        {panelBody}
      </aside>
    </div>
  );
}
