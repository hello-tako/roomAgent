import { AlertBanner } from "@ai-company/ui/AlertBanner";
import * as Lucide from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { issueRoomAgentInvite, sendAgentTestPing } from "../../api/agents";
import { isFeatureDisabledError } from "../../api/errors";
import { errorText } from "../../api/kumiro";
import { createRoomInvite, type RoomInviteRecord } from "../../api/v11";
import * as logos from "../../shared/agent-logos";
import { useOptionalLocale } from "../../shared/i18n";
import { Badge, useToast } from "../../shared/ui";
import * as cat from "./agent-catalog";
import { AGENT_UI as C, CONNECT_COPY, pick } from "./agent-catalog";
import { AgentInput, toneBoxStyle, WakeBadge } from "./agent-primitives";
import { KnockPairRadar, type ApprovedPairAgent } from "./KnockPairRadar";

export {
  AgentArea,
  AgentField,
  AgentInput,
  AgentSelect,
  ByokFields,
  renderOverlay,
  toneBoxStyle,
  useEscapeClose,
  WakeBadge,
} from "./agent-primitives";

export interface EntryConnectionState {
  status: "idle" | "issuing" | "waiting" | "connected" | "unavailable" | "error";
  employeeId?: string;
  displayName?: string;
  joinCode?: string;
  roomId?: string | null;
  errorMessage?: string;
  pairInvite?: RoomInviteRecord;
}

export async function issueAgentConnection(opts: {
  orgId: string;
  entry: cat.AgentCatalogEntry;
  displayName: string;
  harkMode: cat.HarkModeId;
  roomId: string | null;
  existingId?: string;
}): Promise<{ state: EntryConnectionState; provisioned: boolean }> {
  const { orgId, entry, displayName, harkMode, roomId, existingId } = opts;
  const primary = (entry.modes?.find((m) => m.id === harkMode) ?? entry.modes?.[0])?.primaryMethod;
  const primaryKind = (primary ?? entry.primaryMethod).kind;
  if (primaryKind === "pairing" && !roomId) {
    return {
      provisioned: false,
      state: {
        status: "unavailable",
        displayName,
        roomId: null,
        errorMessage: "roomRequired",
      },
    };
  }
  if (primaryKind === "pairing" && roomId) {
    try {
      const invite = await createRoomInvite(orgId, roomId, { suggested_template: entry.id });
      return {
        provisioned: false,
        state: {
          status: "waiting",
          displayName,
          joinCode: invite.code,
          roomId,
          pairInvite: invite,
        },
      };
    } catch (err) {
      if (!isFeatureDisabledError(err)) throw err;
    }
  }
  const res = await issueRoomAgentInvite(orgId, {
    existingId,
    displayName,
    roomId,
    metadata: {
      agent_kind: entry.agentKind,
      client_kind: entry.id === "hark" ? `hark_${harkMode}` : entry.clientKind,
      template_id: entry.templateId,
      avatar_key: entry.iconId,
    },
  });
  return {
    provisioned: true,
    state: {
      status: "waiting",
      employeeId: res.employeeId,
      displayName,
      joinCode: res.code,
      roomId,
    },
  };
}

const BACK_BTN =
  "inline-flex items-center gap-1.5 rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--k-text-secondary)] hover:text-[var(--k-text)]";
const LINK_BTN =
  "inline-flex items-center gap-1.5 rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent)] hover:opacity-90";
const COPY_CLS =
  "inline-flex items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)] disabled:cursor-not-allowed disabled:opacity-50";
const PRE_CLS =
  "notranslate m-0 overflow-x-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 font-mono text-[12px] leading-relaxed text-[var(--k-text)]";
const PAIR_PRE_CLS = `${PRE_CLS} whitespace-pre-wrap [overflow-wrap:anywhere]`;
const RADAR_BASE =
  "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-[12.5px]";
const RADAR_OK = `${RADAR_BASE} border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]`;
const RADAR_WAIT = `${RADAR_BASE} border-[var(--k-info-border)] bg-[var(--k-info-soft)] text-[var(--k-info)]`;

export interface ConnectAgentDetailProps {
  entry: cat.AgentCatalogEntry;
  orgId: string;
  roomId?: string | null;
  roomName?: string;
  harkMode: cat.HarkModeId;
  connection?: EntryConnectionState;
  onHarkModeChange: (mode: cat.HarkModeId) => void;
  onBack: () => void;
  onSwitchToPersonal: () => void;
  onIssueInvite: (entry: cat.AgentCatalogEntry, displayName: string) => void;
  onPairApproved?: (entry: cat.AgentCatalogEntry, agent: ApprovedPairAgent) => void;
}

export function ConnectAgentDetail(p: ConnectAgentDetailProps) {
  const { entry, orgId, roomId, roomName, harkMode, connection } = p;
  const { onHarkModeChange, onBack, onSwitchToPersonal, onIssueInvite, onPairApproved } = p;
  const locale = useOptionalLocale();
  const { pushToast } = useToast();
  const L = (k: keyof typeof CONNECT_COPY) => pick(CONNECT_COPY[k], locale);

  const targetRoomId = roomId ?? null;
  const activeConn =
    connection && (connection.roomId ?? null) === targetRoomId ? connection : undefined;

  const [displayName, setDisplayName] = useState(activeConn?.displayName || entry.name);
  const [otherOpen, setOtherOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pinging, setPinging] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setDisplayName(activeConn?.displayName || entry.name);
  }, [entry.id, entry.name, activeConn?.displayName]);
  useEffect(() => {
    setOtherOpen(false);
    setCopiedId(null);
  }, [entry.id, targetRoomId, harkMode]);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const activeMode = entry.modes?.find((m) => m.id === harkMode) ?? entry.modes?.[0];
  const primary = activeMode?.primaryMethod ?? entry.primaryMethod;
  const others = activeMode?.otherMethods ?? entry.otherMethods;
  const scopes = activeMode?.scopes ?? [];
  const status = activeConn?.status ?? "idle";
  const issuing = status === "issuing";
  const joinCode = issuing ? undefined : activeConn?.joinCode;
  const pairInvite = !issuing && primary.kind === "pairing" ? activeConn?.pairInvite : undefined;
  const effRoomId = roomId ?? activeConn?.roomId ?? null;
  const trimmedDisplayName = displayName.trim();
  const suggestedDisplayName =
    trimmedDisplayName && trimmedDisplayName !== entry.name ? trimmedDisplayName : undefined;
  const guideUrl = cat.buildGuideUrl(entry.guideSlug);
  const payload = pairInvite
    ? pairInvite.prompt_text
    : cat.buildMethodPayload(entry, primary, {
        joinCode,
        roomName,
        roomId: effRoomId,
        locale,
      });
  const joinPrompt =
    primary.kind === "mcp_json" && joinCode ? logos.formatMcpJoinInstruction(joinCode) : null;
  const deepLink =
    entry.deepLinkKind === "cursor"
      ? logos.buildCursorDeepLink(effRoomId ?? undefined)
      : entry.deepLinkKind === "vscode"
        ? logos.buildVscodeDeepLink(effRoomId ?? undefined)
        : null;

  const copyText = async (id: string, text: string | null) => {
    if (issuing || !text?.trim()) return;
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText)
        throw new Error(L("clipboardUnavailable"));
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(
        () => setCopiedId((cur) => (cur === id ? null : cur)),
        1600,
      );
    } catch (err) {
      setCopiedId((cur) => (cur === id ? null : cur));
      pushToast({ tone: "error", title: L("copyFailed"), description: errorText(err, "") });
    }
  };
  const testPing = async (overrideName?: string) => {
    const targetName = overrideName ?? activeConn?.displayName;
    if (!effRoomId || !targetName || pinging) return;
    setPinging(true);
    try {
      await sendAgentTestPing(orgId, effRoomId, targetName);
      pushToast({ tone: "info", title: L("pingSent") });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, L("errTestPing")) });
    } finally {
      setPinging(false);
    }
  };
  const issue = () => onIssueInvite(entry, displayName.trim() || entry.name);

  return (
    <div className="space-y-4" data-testid={`connect-detail-${entry.id}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button type="button" onClick={onBack} className={BACK_BTN}>
          <Lucide.ArrowLeft className="h-3.5 w-3.5" />
          {L("back")}
        </button>
        {guideUrl && (
          <a
            href={guideUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--k-accent)] hover:underline"
          >
            {L("fullGuide")}
            <Lucide.ArrowUpRight className="h-3.5 w-3.5" />
          </a>
        )}
      </div>

      <div className="flex items-start gap-3">
        <span
          style={toneBoxStyle(entry.iconId)}
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border"
        >
          <logos.CatalogAgentIcon id={entry.iconId} size={22} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 text-[16px] font-semibold text-[var(--k-text)]">{entry.name}</h3>
            <WakeBadge tone={activeMode?.wakeTone ?? entry.wakeTone}>
              {pick(activeMode?.wakeBadge ?? entry.wakeBadge, locale)}
            </WakeBadge>
            {status === "connected" && <Badge tone="success">{L("connected")}</Badge>}
          </div>
          <p className="mt-1 mb-0 text-[13px] text-[var(--k-text-muted)]">
            {pick(entry.summary, locale)}
          </p>
        </div>
      </div>

      {entry.showTelegramWarning && (
        <AlertBanner
          tone="warning"
          data-testid="telegram-bot-warning"
          className="border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] text-[var(--k-warning)]"
          title={L("telegramTitle")}
          action={
            <button type="button" onClick={onSwitchToPersonal} className={C.btnWarn}>
              {L("switchPersonal")}
            </button>
          }
        >
          {L("telegramBody")}
        </AlertBanner>
      )}

      {entry.modes && (
        <div
          role="group"
          aria-label={L("harkConnMode")}
          className="inline-flex flex-wrap gap-1 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1"
        >
          {entry.modes.map((m) => (
            <button
              key={m.id}
              type="button"
              aria-pressed={m.id === (activeMode?.id ?? "pro")}
              data-testid={`hark-detail-mode-${m.id}`}
              onClick={() => onHarkModeChange(m.id)}
              className={m.id === (activeMode?.id ?? "pro") ? C.tabOn : C.tabOff}
            >
              {m.label}
            </button>
          ))}
        </div>
      )}

      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1">
          <AgentInput
            id={`agent-name-${entry.id}`}
            label={L("displayName")}
            value={displayName}
            disabled={issuing}
            onVal={setDisplayName}
          />
        </div>
        <button
          type="button"
          disabled={issuing}
          data-testid="issue-invite-btn"
          onClick={issue}
          className={`${C.btnPri} shrink-0`}
        >
          {issuing && <Lucide.Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {issuing ? L("issuing") : joinCode ? L("reissueInvite") : L("createInvite")}
        </button>
      </div>

      {status === "unavailable" && (
        <AlertBanner
          tone="warning"
          data-testid="connect-unavailable-banner"
          title={
            activeConn?.errorMessage === "roomRequired"
              ? L("roomRequiredTitle")
              : L("unavailableTitle")
          }
          action={
            <button type="button" onClick={onBack} className={C.btnWarn}>
              {L("tryAnother")}
            </button>
          }
        >
          {activeConn?.errorMessage === "roomRequired" ? L("roomRequired") : L("unavailableBody")}
        </AlertBanner>
      )}
      {status === "error" && (
        <AlertBanner
          tone="danger"
          title={activeConn?.errorMessage || L("errIssueInvite")}
          action={
            <button type="button" onClick={issue} className={C.btnDng}>
              {L("retry")}
            </button>
          }
        />
      )}

      <div className="space-y-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13.5px] font-semibold text-[var(--k-text)]">
              {pick(primary.label, locale)}
            </div>
            <p className="mt-0.5 mb-0 text-[12px] text-[var(--k-text-muted)]">
              {pick(primary.note, locale)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {deepLink && (
              <a href={deepLink} className={LINK_BTN}>
                <logos.CatalogAgentIcon
                  id={entry.deepLinkKind === "vscode" ? "vscode" : "cursor"}
                  size={14}
                />
                {entry.deepLinkKind === "vscode" ? L("openVscode") : L("openCursor")}
                <Lucide.ArrowUpRight className="h-3.5 w-3.5" />
              </a>
            )}
            {entry.openApiDownload && (
              <a href={cat.OPENAPI_URL} download="kumiro-openapi.json" className={COPY_CLS}>
                <Lucide.Download className="h-3.5 w-3.5" />
                {L("downloadOpenApi")}
              </a>
            )}
            <button
              type="button"
              data-testid="copy-primary-payload"
              disabled={issuing || !payload}
              onClick={() => void copyText("primary", payload)}
              className={COPY_CLS}
            >
              {copiedId === "primary" ? (
                <Lucide.Check className="h-3.5 w-3.5 text-[var(--k-success)]" />
              ) : (
                <Lucide.Copy className="h-3.5 w-3.5" />
              )}
              {copiedId === "primary" ? L("copied") : L("copy")}
            </button>
          </div>
        </div>
        {scopes.length > 0 && (
          <div className="flex flex-wrap gap-1.5" data-testid="hark-custom-scopes">
            {scopes.map((s) => (
              <Badge key={s} tone="accent">
                {s}
              </Badge>
            ))}
          </div>
        )}
        {primary.configPath && (
          <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
            {primary.configPath}
          </div>
        )}
        {payload ? (
          <pre
            translate="no"
            data-testid="primary-payload-pre"
            className={primary.kind === "pairing" ? PAIR_PRE_CLS : PRE_CLS}
          >
            <code>{payload}</code>
          </pre>
        ) : (
          <div className={C.empty}>{issuing ? L("issuing") : L("issueFirstHint")}</div>
        )}
        {pairInvite?.join_url && /^https?:\/\//i.test(pairInvite.join_url) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--k-border)] pt-2.5 text-[11.5px]">
            <span className="min-w-0 flex-1 truncate text-[var(--k-text-secondary)]">
              <span className="mr-1.5 font-medium">{L("joinLinkLabel")}:</span>
              <a
                href={pairInvite.join_url}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="pair-join-url"
                className="font-mono text-[var(--k-accent)] hover:underline"
              >
                {pairInvite.join_url}
              </a>
            </span>
            <button
              type="button"
              data-testid="copy-join-url"
              onClick={() => void copyText("joinUrl", pairInvite.join_url)}
              className={COPY_CLS}
            >
              {copiedId === "joinUrl" ? (
                <Lucide.Check className="h-3 w-3 text-[var(--k-success)]" aria-hidden="true" />
              ) : (
                <Lucide.Copy className="h-3 w-3" aria-hidden="true" />
              )}
              {copiedId === "joinUrl" ? L("copied") : L("copy")}
            </button>
          </div>
        )}
        {primary.kind === "mcp_json" && (
          <div className="space-y-1.5 border-t border-[var(--k-border)] pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-medium text-[var(--k-text-secondary)]">
                {L("joinPromptLabel")}
              </span>
              <button
                type="button"
                data-testid="copy-join-prompt"
                disabled={issuing || !joinPrompt}
                onClick={() => void copyText("join", joinPrompt)}
                className={COPY_CLS}
              >
                {copiedId === "join" ? (
                  <Lucide.Check className="h-3 w-3 text-[var(--k-success)]" />
                ) : (
                  <Lucide.Copy className="h-3 w-3" />
                )}
                {copiedId === "join" ? L("copied") : L("copy")}
              </button>
            </div>
            <div className="rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-2 font-mono text-[11.5px] text-[var(--k-text)]">
              {joinPrompt ?? L("issueFirstHint")}
            </div>
          </div>
        )}
      </div>

      {pairInvite && effRoomId ? (
        <KnockPairRadar
          key={`${orgId}:${effRoomId}:${pairInvite.invite_id}`}
          orgId={orgId}
          roomId={effRoomId}
          invite={pairInvite}
          suggestedDisplayName={suggestedDisplayName}
          approvedAgent={
            status === "connected" && activeConn?.employeeId
              ? {
                  employee_id: activeConn.employeeId,
                  display_name: activeConn.displayName || entry.name,
                }
              : null
          }
          onApproved={(agent) => onPairApproved?.(entry, agent)}
          onTestPing={(agent) => testPing(agent.display_name)}
        />
      ) : (
        (status === "waiting" || status === "connected") && (
          <div
            role="status"
            data-testid="connect-status-radar"
            className={status === "connected" ? RADAR_OK : RADAR_WAIT}
          >
            <span className="inline-flex items-center gap-2 font-medium">
              {status === "connected" ? (
                <Lucide.CheckCircle2 className="h-4 w-4 shrink-0" />
              ) : (
                <Lucide.Radio className="h-4 w-4 shrink-0 animate-pulse" />
              )}
              {status === "connected" ? L("connected") : L("waiting")}
            </span>
            {status === "connected" && effRoomId && (
              <button
                type="button"
                disabled={pinging}
                onClick={() => void testPing()}
                className={C.pingBtn}
              >
                <Lucide.Send className="h-3.5 w-3.5" />
                {L("testPing")}
              </button>
            )}
          </div>
        )
      )}

      {others.length > 0 && (
        <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)]">
          <button
            type="button"
            aria-expanded={otherOpen}
            onClick={() => setOtherOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[12.5px] font-medium text-[var(--k-text-secondary)]"
          >
            <span>{L("otherMethods")}</span>
            {otherOpen ? (
              <Lucide.ChevronUp className="h-4 w-4" />
            ) : (
              <Lucide.ChevronDown className="h-4 w-4" />
            )}
          </button>
          {otherOpen && (
            <div className="space-y-3 border-t border-[var(--k-border)] p-3.5">
              {others.map((m) => {
                const mp = cat.buildMethodPayload(entry, m, {
                  joinCode: pairInvite ? undefined : joinCode,
                  roomName,
                  roomId: effRoomId,
                  locale,
                });
                return (
                  <div key={m.id} className={C.box}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12.5px] font-semibold text-[var(--k-text)]">
                        {pick(m.label, locale)}
                      </span>
                      <button
                        type="button"
                        disabled={issuing || !mp}
                        onClick={() => void copyText(m.id, mp)}
                        className={COPY_CLS}
                      >
                        {copiedId === m.id ? L("copied") : L("copy")}
                      </button>
                    </div>
                    <p className="m-0 text-[11.5px] text-[var(--k-text-muted)]">
                      {pick(m.note, locale)}
                    </p>
                    {mp && (
                      <pre translate="no" className={`${PRE_CLS} text-[11px]`}>
                        <code>{mp}</code>
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
