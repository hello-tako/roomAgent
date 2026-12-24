import { ConfirmDialog } from "@ai-company/ui/ConfirmDialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { isFeatureDisabledError } from "../api/errors";
import { applyRoomControl, errorText, postRoomMessage, type RoomEvent } from "../api/kumiro";
import { CONSOLE_URL } from "../shared/constants";
import { EmptyState, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";
import { AgentManagementDrawer } from "./agents/AgentManagementDrawer";
import { UniversalConnectAgentModal } from "./agents/UniversalConnectAgentModal";
import { useRoomMode } from "./room-mode";
import { RoomComposer, type RoomComposerProps } from "./room/RoomComposer";
import { RoomHeader } from "./room/RoomHeader";
import { RoomMessageList } from "./room/RoomMessageList";
import { RoomRightStage } from "./room/RoomRightStage";
import { CreateNoteModal, CreateTaskModal, RoomTaskDetailModal } from "./room/RoomTaskDetailModal";
import { RoomThreadPanel } from "./room/RoomThreadPanel";
import {
  archiveRoom,
  decidePendingMessage,
  exportRoomData,
  respondElicitation,
  uploadInlineAttachment,
} from "./room/room-api";
import { useRoomCopy } from "./room/room-i18n";
import { isAbortError, type RoomBoardTask } from "./room/room-utils";
import { useRoomData } from "./room/useRoomData";
import { useRoomLayout } from "./room/useRoomLayout";

export { escapeTomlString } from "./room/room-utils";

export function RoomPage() {
  const { roomId: paramRoomId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const { orgId, user, activeWorkspace, rooms, refreshRooms, openNewRoomModal } = useConsole();
  const { pushToast } = useToast();
  const { t } = useRoomCopy();
  const navigate = useNavigate();
  const { operatorMode, toggleRoomMode } = useRoomMode();

  const currentUserId = user?.id ?? "";
  const currentUserName = user?.display_name ?? "";
  const role = (activeWorkspace?.role ?? "").toLowerCase();
  const activeRoomId = paramRoomId ?? rooms[0]?.id ?? "";
  const data = useRoomData(orgId, activeRoomId, currentUserId, currentUserName);
  const canModerate =
    data.detail?.can_moderate === true ||
    data.detail?.my_room_role === "owner" ||
    data.detail?.my_room_role === "approver" ||
    role === "owner" ||
    role === "admin" ||
    role === "manager";

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocusNonce, setSearchFocusNonce] = useState(0);
  const [connectOpen, setConnectOpen] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [activeThreadRoot, setActiveThreadRoot] = useState<RoomEvent | null>(null);
  const [selectedTask, setSelectedTask] = useState<RoomBoardTask | null>(null);
  const [createTaskState, setCreateTaskState] = useState({ open: false, title: "" });
  const [createNoteState, setCreateNoteState] = useState({ open: false, body: "" });
  const [confirmKind, setConfirmKind] = useState<"emergency" | "archive" | null>(null);
  const [sending, setSending] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [artifactsVersion, setArtifactsVersion] = useState(0);
  const activeRoomIdRef = useRef(activeRoomId);
  activeRoomIdRef.current = activeRoomId;
  const sendSeqRef = useRef(0);

  const openSearchShortcut = useCallback(() => {
    setSearchOpen(true);
    setSearchFocusNonce((n) => n + 1);
  }, []);

  const layout = useRoomLayout(searchParams, setSearchParams, openSearchShortcut);

  useEffect(() => {
    setActiveThreadRoot(null);
    setSelectedTask(null);
    setSelectedAgentId(null);
    setConnectOpen(false);
    sendSeqRef.current += 1;
    setSending(false);
  }, [activeRoomId]);

  useEffect(() => {
    if (!paramRoomId && rooms[0]) {
      const qs = searchParams.toString();
      void navigate(`${CONSOLE_URL}/rooms/${rooms[0].id}${qs ? `?${qs}` : ""}`, { replace: true });
    }
  }, [navigate, paramRoomId, rooms, searchParams]);

  const handleSend: RoomComposerProps["onSend"] = useCallback(
    async (body, attachments, { signal, onAttachmentUploaded, onAttachmentFailed }) => {
      if (!orgId || !activeRoomId || sending) return { ok: false };
      const targetRoomId = activeRoomId;
      const seq = ++sendSeqRef.current;
      setSending(true);
      let currentFile: string | null = null;
      let currentAttId: string | null = null;
      let uploadedAny = false;
      try {
        const refs: string[] = [];
        for (const att of attachments) {
          if (signal.aborted) return { ok: false, aborted: true };
          if (att.uploadedReference) {
            refs.push(att.uploadedReference);
            continue;
          }
          currentFile = att.file.name;
          currentAttId = att.id;
          const uploaded = await uploadInlineAttachment(orgId, targetRoomId, att.file, signal);
          onAttachmentUploaded(att.id, uploaded.referenceText);
          refs.push(uploaded.referenceText);
          uploadedAny = true;
          currentFile = null;
          currentAttId = null;
        }
        if (signal.aborted || activeRoomIdRef.current !== targetRoomId) {
          return { ok: false, aborted: true };
        }
        if (uploadedAny) setArtifactsVersion((v) => v + 1);
        const finalBody = [body, ...refs].filter(Boolean).join("\n\n").trim();
        if (!finalBody) return { ok: false };
        const posted = await postRoomMessage(orgId, targetRoomId, finalBody);
        if (activeRoomIdRef.current === targetRoomId) {
          data.mergeIncomingEvents([posted.event]);
        }
        return { ok: true };
      } catch (err: unknown) {
        if (uploadedAny) setArtifactsVersion((v) => v + 1);
        if (signal.aborted || isAbortError(err)) return { ok: false, aborted: true };
        if (currentAttId) onAttachmentFailed(currentAttId);
        const disabled = isFeatureDisabledError(err);
        const msg = disabled
          ? t("uploadUnavailable")
          : currentFile
            ? `${t("uploadFileFailedPrefix")} ${currentFile}: ${errorText(err, t("sendFailed"))}`
            : errorText(err, t("sendFailed"));
        pushToast({ tone: disabled ? "info" : "error", title: msg });
        return { ok: false, error: msg };
      } finally {
        if (sendSeqRef.current === seq) setSending(false);
      }
    },
    [activeRoomId, data.mergeIncomingEvents, orgId, pushToast, sending, t],
  );

  const handleRoomControl = async (action: "pause" | "resume"): Promise<boolean> => {
    if (!orgId || !activeRoomId || pauseBusy) return false;
    setPauseBusy(true);
    try {
      await applyRoomControl(orgId, activeRoomId, action);
      pushToast({
        tone: action === "resume" ? "success" : "warning",
        title: action === "resume" ? t("roomResumedToast") : t("roomPausedToast"),
      });
      await data.refreshSidePanels();
      return true;
    } catch (err: unknown) {
      pushToast({ tone: "error", title: errorText(err, t("sendFailed")) });
      return false;
    } finally {
      setPauseBusy(false);
    }
  };

  const handleArchive = async (): Promise<boolean> => {
    if (!orgId || !activeRoomId || archiveBusy) return false;
    setArchiveBusy(true);
    try {
      await archiveRoom(orgId, activeRoomId);
      pushToast({ tone: "success", title: t("roomArchivedToast") });
      await refreshRooms();
      void navigate(`${CONSOLE_URL}/rooms`, { replace: true });
      return true;
    } catch (err: unknown) {
      pushToast({ tone: "error", title: errorText(err, t("sendFailed")) });
      return false;
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleExport = async (format: "json" | "markdown") => {
    if (!orgId || !activeRoomId || exportBusy) return;
    setExportBusy(true);
    try {
      await exportRoomData(orgId, activeRoomId, format, data.detail?.room.name ?? activeRoomId);
      pushToast({ tone: "success", title: t("roomExportedToast") });
    } catch (err: unknown) {
      pushToast({ tone: "error", title: errorText(err, t("sendFailed")) });
    } finally {
      setExportBusy(false);
    }
  };

  const handleDecidePending = async (
    id: string,
    action: "approve" | "reject",
    editedBody?: string,
  ): Promise<boolean> => {
    const targetRoomId = activeRoomId;
    if (!orgId || !targetRoomId) return false;
    try {
      await decidePendingMessage(orgId, targetRoomId, id, action, editedBody);
      if (activeRoomIdRef.current !== targetRoomId) return false;
      data.removePendingApproval(id);
      pushToast({
        tone: "success",
        title: action === "approve" ? t("pendingPublished") : t("pendingRejected"),
      });
      return true;
    } catch (err: unknown) {
      if (activeRoomIdRef.current !== targetRoomId) return false;
      pushToast({ tone: "error", title: errorText(err, t("pendingActionFailed")) });
      return false;
    }
  };

  const roomOptions = useMemo(() => rooms.map((r) => ({ id: r.id, name: r.name })), [rooms]);

  const activeThreadRecord = useMemo(
    () =>
      activeThreadRoot
        ? (data.threads.find((tr) => tr.root_event_seq === activeThreadRoot.seq) ?? null)
        : null,
    [activeThreadRoot, data.threads],
  );

  if (!activeRoomId) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <EmptyState
          title={t("noRoomsTitle")}
          description={t("noRoomsDesc")}
          action={
            <button
              type="button"
              onClick={openNewRoomModal}
              className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)]"
            >
              {t("createFirstRoom")}
            </button>
          }
        />
      </div>
    );
  }

  if (data.loading && !data.detail) {
    return (
      <div className="p-6" aria-label={t("loadingRoom")}>
        <SkeletonRows rows={6} />
      </div>
    );
  }

  if (data.loadError || !data.detail) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <EmptyState
          title={t("roomLoadErrorTitle")}
          description={data.loadError ?? ""}
          action={
            <button
              type="button"
              onClick={() => void data.loadRoom()}
              className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)]"
            >
              {t("retry")}
            </button>
          }
        />
      </div>
    );
  }

  const isPaused = data.detail.room.status === "paused";
  const selectedAgentSummary = data.orgEmployees.find((e) => e.id === selectedAgentId);

  return (
    <div className="flex h-[calc(100dvh-7rem-env(safe-area-inset-bottom))] flex-col overflow-hidden bg-[var(--k-bg)] md:h-[calc(100dvh-3.5rem)]">
      <RoomHeader
        roomName={data.detail.room.name}
        isPaused={isPaused}
        pauseBusy={pauseBusy}
        exportBusy={exportBusy}
        connectionStatus={layout.browserOffline ? "offline" : data.wsStatus}
        members={data.detail.members}
        presenceMap={data.presenceMap}
        stageOpen={layout.stageOpen}
        onReconnect={data.reconnectNow}
        onSelectAgent={setSelectedAgentId}
        onOpenMembers={() => layout.openStageTab("members")}
        onAddAgent={() => setConnectOpen(true)}
        onToggleDetails={layout.toggleDetails}
        onExport={(fmt) => void handleExport(fmt)}
        onRequestArchive={() => setConfirmKind("archive")}
        onRequestEmergencyStop={() => setConfirmKind("emergency")}
        onResumeRoom={() => void handleRoomControl("resume")}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <section
          aria-label={t("activityStreamLabel")}
          className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--k-bg)]"
        >
          <RoomMessageList
            key={`list-${activeRoomId}`}
            orgId={orgId}
            roomId={activeRoomId}
            events={data.events}
            liveActivities={data.liveActivities}
            pendingApprovals={data.pendingApprovals}
            canModerate={canModerate}
            currentUserId={currentUserId}
            memberNames={data.memberNames}
            operatorMode={operatorMode}
            onToggleRoomMode={toggleRoomMode}
            hasMore={data.hasMore}
            loadingMore={data.loadingMore}
            onLoadMore={data.handleLoadMore}
            reactionsBySeq={data.reactionsBySeq}
            onToggleReaction={data.handleToggleReaction}
            threadCountBySeq={data.threadCountBySeq}
            onOpenThread={setActiveThreadRoot}
            readReceipts={data.readReceipts}
            onReadToBottom={data.handleReadToBottom}
            typingActors={data.typingActors}
            elicitationAnswers={data.elicitationAnswers}
            onRespondElicitation={async (input) => {
              await respondElicitation(orgId, activeRoomId, input);
            }}
            onDecidePending={handleDecidePending}
            onInspectTasks={() => layout.openStageTab("tasks")}
            onInspectCode={() => layout.openStageTab(data.fourthTab === "code" ? "code" : "tasks")}
            onClearActivities={data.clearLiveActivities}
            searchOpen={searchOpen}
            onSearchOpenChange={setSearchOpen}
            searchFocusNonce={searchFocusNonce}
          />
          <RoomComposer
            key={activeRoomId}
            isPaused={isPaused}
            sending={sending}
            operatorMode={operatorMode}
            roomAgentCount={data.detail.members.length}
            onlineAgentCount={data.onlineAgentCount}
            mentionRoster={data.mentionRoster}
            onSend={handleSend}
            onOpenCreateTask={(title = "") => setCreateTaskState({ open: true, title })}
            onOpenCreateNote={(body = "") => setCreateNoteState({ open: true, body })}
            onTyping={(isTyping) => data.sendTyping?.(isTyping)}
            onValidationError={(msg) => pushToast({ tone: "warning", title: msg })}
          />
        </section>

        <RoomRightStage
          orgId={orgId}
          roomId={activeRoomId}
          open={layout.stageOpen}
          tier={layout.tier}
          width={layout.stageWidth}
          activeTab={layout.stageTab}
          fourthTab={data.fourthTab}
          tasks={data.tasks}
          leases={data.leases}
          events={data.events}
          memoryNotes={data.memoryNotes}
          memoryDisabled={data.memoryDisabled}
          detail={data.detail}
          orgEmployees={data.orgEmployees}
          presenceMap={data.presenceMap}
          memberNames={data.memberNames}
          currentUser={{ id: currentUserId, displayName: currentUserName }}
          canManageAgentProfiles={role === "owner" || role === "admin" || role === "manager"}
          canManageRoomConfig={role === "owner"}
          artifactsVersion={artifactsVersion}
          onSelectTab={layout.openStageTab}
          onClose={layout.closeDetails}
          onStartResize={layout.startStageResize}
          onResizeKeyDown={layout.handleResizeKeyDown}
          onSelectTask={setSelectedTask}
          onNewTask={() => setCreateTaskState({ open: true, title: "" })}
          onAddNote={() => setCreateNoteState({ open: true, body: "" })}
          onSelectAgent={setSelectedAgentId}
          onAddAgent={() => setConnectOpen(true)}
          onRefreshMembers={() => void data.refreshSidePanels()}
        />
      </div>

      <RoomThreadPanel
        orgId={orgId}
        roomId={activeRoomId}
        rootEvent={activeThreadRoot}
        existingThread={activeThreadRecord}
        compact={layout.tier === "compact"}
        isPaused={isPaused}
        memberNames={data.memberNames}
        incomingReply={data.incomingThreadReply}
        onClose={() => setActiveThreadRoot(null)}
        onThreadUpdated={(updated) =>
          data.setThreads((prev) =>
            prev.some((tr) => tr.id === updated.id)
              ? prev.map((tr) =>
                  tr.id === updated.id
                    ? {
                        ...updated,
                        message_count: Math.max(tr.message_count, updated.message_count),
                      }
                    : tr,
                )
              : [...prev, updated],
          )
        }
      />

      <RoomTaskDetailModal
        orgId={orgId}
        task={selectedTask}
        currentUserId={currentUserId}
        memberNames={data.memberNames}
        incomingComment={data.incomingTaskComment}
        onClose={() => setSelectedTask(null)}
        onTaskUpdated={() => void data.refreshSidePanels()}
      />

      <CreateTaskModal
        open={createTaskState.open}
        orgId={orgId}
        roomId={activeRoomId}
        initialTitle={createTaskState.title}
        members={data.detail.members}
        onClose={() => setCreateTaskState({ open: false, title: "" })}
        onCreated={() => void data.refreshSidePanels()}
      />

      <CreateNoteModal
        open={createNoteState.open}
        orgId={orgId}
        roomId={activeRoomId}
        initialBody={createNoteState.body}
        onClose={() => setCreateNoteState({ open: false, body: "" })}
        onSaved={() => void data.refreshSidePanels()}
      />

      <UniversalConnectAgentModal
        key={activeRoomId}
        open={connectOpen}
        orgId={orgId}
        roomId={activeRoomId}
        roomName={data.detail.room.name}
        rooms={roomOptions}
        onClose={() => {
          setConnectOpen(false);
          void data.refreshSidePanels();
        }}
        onAgentConnected={() => void data.loadRoom()}
      />

      <AgentManagementDrawer
        open={selectedAgentId !== null}
        orgId={orgId}
        employeeId={selectedAgentId}
        rooms={roomOptions}
        currentRoomId={activeRoomId}
        initialSummary={selectedAgentSummary}
        hasActiveSession={Boolean(
          selectedAgentId && data.presenceMap.get(selectedAgentId)?.state === "online",
        )}
        onClose={() => setSelectedAgentId(null)}
        onUpdated={() => void data.loadRoom()}
        onDeleted={() => {
          setSelectedAgentId(null);
          void data.loadRoom();
        }}
      />

      <ConfirmDialog
        open={confirmKind === "emergency"}
        tone="danger"
        title={t("emergencyStopTitle")}
        description={t("emergencyStopDesc")}
        confirmLabel={t("emergencyStopConfirm")}
        cancelLabel={t("cancel")}
        busy={pauseBusy}
        onCancel={() => {
          if (!pauseBusy) setConfirmKind(null);
        }}
        onConfirm={async () => {
          try {
            const ok = await handleRoomControl("pause");
            if (ok) setConfirmKind(null);
          } catch {
            // Keep dialog open on error.
          }
        }}
      />

      <ConfirmDialog
        open={confirmKind === "archive"}
        tone="danger"
        title={t("archiveTitle")}
        description={t("archiveDesc")}
        confirmLabel={t("archiveConfirm")}
        cancelLabel={t("cancel")}
        busy={archiveBusy}
        onCancel={() => {
          if (!archiveBusy) setConfirmKind(null);
        }}
        onConfirm={async () => {
          try {
            const ok = await handleArchive();
            if (ok) setConfirmKind(null);
          } catch {
            // Keep dialog open on error.
          }
        }}
      />
    </div>
  );
}
