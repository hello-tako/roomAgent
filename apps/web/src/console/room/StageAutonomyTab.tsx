import { useCallback, useEffect, useState } from "react";
import {
  errorText,
  getRoomAutopilotConfig,
  listAmbientEvaluations,
  listRoomOperatingProfiles,
  updateAgentOperatingProfile,
  updateRoomAutopilotConfig,
  type AgentAutonomyMode,
  type AmbientEvaluation,
  type RoomAutopilotConfig,
  type RoomOperatingProfile,
} from "../../api/kumiro";
import { useRoomCopy } from "./room-i18n";

interface ProfileDraft {
  autonomy_mode: AgentAutonomyMode;
  ambient_threshold: number;
}

export function StageAutonomyTab({
  orgId,
  roomId,
  canManageAgentProfiles,
  canManageRoomConfig,
}: {
  orgId: string;
  roomId: string;
  canManageAgentProfiles: boolean;
  canManageRoomConfig: boolean;
}) {
  const { t } = useRoomCopy();
  const [config, setConfig] = useState<RoomAutopilotConfig | null>(null);
  const [roomMode, setRoomMode] = useState<RoomAutopilotConfig["autopilot_mode"]>("guided");
  const [runtimeEnabled, setRuntimeEnabled] = useState(false);
  const [profiles, setProfiles] = useState<RoomOperatingProfile[]>([]);
  const [drafts, setDrafts] = useState<Record<string, ProfileDraft>>({});
  const [evaluations, setEvaluations] = useState<AmbientEvaluation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [savingRoom, setSavingRoom] = useState(false);
  const [savingProfileId, setSavingProfileId] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState("");

  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [autopilot, roster, audit] = await Promise.all([
        getRoomAutopilotConfig(orgId, roomId),
        listRoomOperatingProfiles(orgId, roomId),
        listAmbientEvaluations(orgId, roomId, 30),
      ]);
      setConfig(autopilot.config);
      setRoomMode(autopilot.config.autopilot_mode);
      setRuntimeEnabled(autopilot.autonomous_enabled);
      setProfiles(roster.profiles);
      setDrafts(
        Object.fromEntries(
          roster.profiles.map(({ profile }) => [
            profile.employee_id,
            {
              autonomy_mode: profile.autonomy_mode,
              ambient_threshold: profile.ambient_threshold,
            },
          ]),
        ),
      );
      setEvaluations(audit.evaluations);
    } catch (err: unknown) {
      setError(errorText(err, t("autonomyLoadFailed")));
    } finally {
      setLoading(false);
    }
  }, [orgId, roomId, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveRoomMode = async () => {
    if (!canManageRoomConfig || savingRoom) return;
    setSavingRoom(true);
    setSavedMessage("");
    setError("");
    try {
      const result = await updateRoomAutopilotConfig(orgId, roomId, roomMode);
      setConfig(result.config);
      setRuntimeEnabled(result.autonomous_enabled);
      setSavedMessage(t("autonomySaved"));
    } catch (err: unknown) {
      setError(errorText(err, t("autonomySaveFailed")));
    } finally {
      setSavingRoom(false);
    }
  };

  const saveProfile = async (employeeId: string) => {
    if (!canManageAgentProfiles || savingProfileId) return;
    const draft = drafts[employeeId];
    if (!draft) return;
    setSavingProfileId(employeeId);
    setSavedMessage("");
    setError("");
    try {
      const result = await updateAgentOperatingProfile(orgId, employeeId, draft);
      setProfiles((current) =>
        current.map((entry) =>
          entry.profile.employee_id === employeeId
            ? { ...entry, profile: result.profile, display_name: result.display_name }
            : entry,
        ),
      );
      setSavedMessage(t("autonomySaved"));
    } catch (err: unknown) {
      setError(errorText(err, t("autonomySaveFailed")));
    } finally {
      setSavingProfileId(null);
    }
  };

  const patchDraft = (employeeId: string, patch: Partial<ProfileDraft>) => {
    setDrafts((current) => ({
      ...current,
      [employeeId]: { ...current[employeeId], ...patch } as ProfileDraft,
    }));
  };

  const hasProfileChanges = (profile: RoomOperatingProfile["profile"]) => {
    const draft = drafts[profile.employee_id];
    return Boolean(
      draft &&
      (draft.autonomy_mode !== profile.autonomy_mode ||
        draft.ambient_threshold !== profile.ambient_threshold),
    );
  };

  return (
    <div className="space-y-4" data-testid="stage-panel-autonomy">
      <section className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="m-0 text-[12px] font-semibold text-[var(--k-text)]">
              {t("autonomyHeading")}
            </h3>
            <p className="mb-0 mt-1 text-[11px] text-[var(--k-text-muted)]">
              {t("autonomyDescription")}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={loading}
            className="shrink-0 rounded-lg border border-[var(--k-border)] px-2 py-1 text-[11px] text-[var(--k-text-secondary)] disabled:opacity-50"
          >
            {t("refresh")}
          </button>
        </div>
        <div
          role="status"
          className={`rounded-lg border px-2.5 py-2 text-[11px] ${
            runtimeEnabled
              ? "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]"
              : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)]"
          }`}
        >
          {runtimeEnabled ? t("autonomyRuntimeOn") : t("autonomyRuntimeOff")}
        </div>
        {config?.room_do_mode === "L1" && (
          <p className="m-0 rounded-lg bg-[var(--k-bg-elevated)] px-2.5 py-2 text-[11px] text-[var(--k-text-muted)]">
            {t("autonomyAssistNotice")}
          </p>
        )}
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex min-w-0 flex-1 flex-col gap-1 text-[10.5px] text-[var(--k-text-muted)]">
            {t("roomModeLabel")}
            <select
              aria-label={t("roomModeLabel")}
              value={roomMode}
              onChange={(event) =>
                setRoomMode(event.target.value as RoomAutopilotConfig["autopilot_mode"])
              }
              disabled={!canManageRoomConfig || loading || savingRoom}
              className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg)] px-2 py-1.5 text-[11.5px] text-[var(--k-text)] disabled:opacity-60"
            >
              <option value="assist">{t("roomModeAssist")}</option>
              <option value="guided">{t("roomModeGuided")}</option>
              <option value="full_autopilot">{t("roomModeFull")}</option>
            </select>
          </label>
          {canManageRoomConfig && (
            <button
              type="button"
              onClick={() => void saveRoomMode()}
              disabled={!config || loading || savingRoom || roomMode === config.autopilot_mode}
              className="rounded-lg bg-[var(--k-accent)] px-3 py-1.5 text-[11px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
            >
              {savingRoom ? t("saving") : t("save")}
            </button>
          )}
        </div>
        {!canManageRoomConfig && (
          <p className="m-0 text-[10.5px] text-[var(--k-text-muted)]">
            {t("autonomyRoomOwnerOnly")}
          </p>
        )}
      </section>

      <section className="space-y-2" aria-labelledby="autonomy-agents-heading">
        <div className="flex items-baseline justify-between gap-2">
          <h3
            id="autonomy-agents-heading"
            className="m-0 text-[11.5px] font-semibold text-[var(--k-text)]"
          >
            {t("agentAutonomyHeading")}
          </h3>
          {!canManageAgentProfiles && (
            <span className="text-[10px] text-[var(--k-text-muted)]">
              {t("autonomyManagerOnly")}
            </span>
          )}
        </div>
        {loading ? (
          <p className="text-[11px] text-[var(--k-text-muted)]">{t("loadingRoom")}</p>
        ) : profiles.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--k-border)] p-3 text-[11px] text-[var(--k-text-muted)]">
            {t("noAgentsInRoom")}
          </p>
        ) : (
          <div className="space-y-2">
            {profiles.map(({ profile, display_name }) => {
              const draft = drafts[profile.employee_id] ?? {
                autonomy_mode: profile.autonomy_mode,
                ambient_threshold: profile.ambient_threshold,
              };
              const isSaving = savingProfileId === profile.employee_id;
              return (
                <div
                  key={profile.employee_id}
                  className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-[12px] font-semibold text-[var(--k-text)]">
                        {display_name || profile.employee_id}
                      </div>
                      <div className="text-[10px] text-[var(--k-text-muted)]">
                        {profile.is_default ? t("autonomyDefaultMention") : profile.domain}
                      </div>
                    </div>
                    {canManageAgentProfiles && (
                      <button
                        type="button"
                        onClick={() => void saveProfile(profile.employee_id)}
                        disabled={loading || isSaving || !hasProfileChanges(profile)}
                        className="rounded-lg border border-[var(--k-border)] px-2 py-1 text-[10.5px] font-medium text-[var(--k-text-secondary)] disabled:opacity-50"
                      >
                        {isSaving ? t("saving") : t("save")}
                      </button>
                    )}
                  </div>
                  <div className="mt-2 grid grid-cols-[minmax(0,1fr)_96px] gap-2">
                    <label className="flex min-w-0 flex-col gap-1 text-[10px] text-[var(--k-text-muted)]">
                      {t("agentAutonomyModeLabel")}
                      <select
                        aria-label={`${t("agentAutonomyModeLabel")}: ${profile.employee_id}`}
                        value={draft.autonomy_mode}
                        onChange={(event) =>
                          patchDraft(profile.employee_id, {
                            autonomy_mode: event.target.value as AgentAutonomyMode,
                          })
                        }
                        disabled={!canManageAgentProfiles || loading || isSaving}
                        className="min-w-0 rounded-lg border border-[var(--k-border)] bg-[var(--k-bg)] px-2 py-1.5 text-[10.5px] text-[var(--k-text)] disabled:opacity-60"
                      >
                        <option value="mention_only">{t("autonomyMentionOnly")}</option>
                        <option value="skill_auto_claim">{t("autonomySkillClaim")}</option>
                        <option value="proactive_ambient">{t("autonomyAmbient")}</option>
                        <option value="mission_lead">{t("autonomyMissionLead")}</option>
                      </select>
                    </label>
                    <label className="flex min-w-0 flex-col gap-1 text-[10px] text-[var(--k-text-muted)]">
                      {t("ambientThresholdLabel")}
                      <input
                        type="number"
                        min={1}
                        max={100}
                        step={1}
                        aria-label={`${t("ambientThresholdLabel")}: ${profile.employee_id}`}
                        value={draft.ambient_threshold}
                        onChange={(event) =>
                          patchDraft(profile.employee_id, {
                            ambient_threshold: Math.max(
                              1,
                              Math.min(100, Number(event.target.value) || 75),
                            ),
                          })
                        }
                        disabled={!canManageAgentProfiles || loading || isSaving}
                        className="w-full rounded-lg border border-[var(--k-border)] bg-[var(--k-bg)] px-2 py-1.5 text-[10.5px] text-[var(--k-text)] disabled:opacity-60"
                      />
                    </label>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="space-y-2 border-t border-[var(--k-border-subtle)] pt-3">
        <h3 className="m-0 text-[11.5px] font-semibold text-[var(--k-text)]">
          {t("ambientAuditHeading")}
        </h3>
        {loading ? (
          <p className="text-[11px] text-[var(--k-text-muted)]">{t("loadingRoom")}</p>
        ) : evaluations.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--k-border)] p-3 text-[11px] text-[var(--k-text-muted)]">
            {t("ambientAuditEmpty")}
          </p>
        ) : (
          <div className="space-y-1.5">
            {evaluations.map((evaluation, index) => (
              <div
                key={`${evaluation.message_seq}-${evaluation.employee_id}-${index}`}
                className="flex items-center gap-2 rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-2 text-[10.5px]"
              >
                <span className="w-12 shrink-0 font-mono text-[var(--k-text-muted)]">
                  #{evaluation.message_seq}
                </span>
                <span className="min-w-0 flex-1 truncate text-[var(--k-text)]">
                  {evaluation.display_name || evaluation.employee_id}
                </span>
                <span className="shrink-0 text-[var(--k-text-muted)]">
                  {evaluation.score}/{evaluation.threshold}
                </span>
                <span className="shrink-0 font-medium text-[var(--k-text-secondary)]">
                  {evaluation.decision} · {t(`ambientRoute_${evaluation.routing_status}`)} ·{" "}
                  {evaluation.delivery_status}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {error && (
        <p
          role="alert"
          className="rounded-lg border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-2.5 py-2 text-[11px] text-[var(--k-danger)]"
        >
          {error}
        </p>
      )}
      {savedMessage && !error && (
        <p role="status" className="text-[10.5px] text-[var(--k-success)]">
          {savedMessage}
        </p>
      )}
    </div>
  );
}
