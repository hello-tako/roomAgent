import { AlertBanner } from "@ai-company/ui/AlertBanner";
import * as Lucide from "lucide-react";
import { useEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { sendAgentTestPing, type RunnerProvider } from "../../api/agents";
import { errorText } from "../../api/kumiro";
import * as logos from "../../shared/agent-logos";
import { useOptionalLocale } from "../../shared/i18n";
import { Badge, useToast } from "../../shared/ui";
import * as cat from "./agent-catalog";
import { AGENT_UI as C, CONNECT_COPY, pick } from "./agent-catalog";

export interface EntryConnectionState {
  status: "idle" | "issuing" | "waiting" | "connected" | "unavailable" | "error";
  employeeId?: string;
  displayName?: string;
  joinCode?: string;
  roomId?: string | null;
  errorMessage?: string;
}

export function useEscapeClose(active: boolean, onClose?: () => void) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!active) return;
    const prev =
      typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") ref.current?.();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, [active]);
}

export function AgentField(p: { id: string; label: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={p.wide ? "sm:col-span-2" : undefined}>
      <label htmlFor={p.id} className={C.label}>
        {p.label}
      </label>
      {p.children}
    </div>
  );
}

type AgentInputProps = {
  id: string;
  label: string;
  wide?: boolean;
  surface?: boolean;
  mono?: boolean;
  onVal: (v: string) => void;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "onChange" | "className">;

export function AgentInput(props: AgentInputProps) {
  const { id, label, wide, surface, mono, onVal, ...rest } = props;
  const cls = `${surface ? C.input : C.field}${mono ? " font-mono" : ""}`;
  return (
    <AgentField id={id} label={label} wide={wide}>
      <input id={id} onChange={(e) => onVal(e.target.value)} className={cls} {...rest} />
    </AgentField>
  );
}

export function AgentSelect(p: {
  id?: string;
  label?: string;
  aria?: string;
  value: string;
  onVal: (v: string) => void;
  opts: ReadonlyArray<readonly [string, string]>;
  cls?: string;
}) {
  const el = (
    <select
      id={p.id}
      aria-label={p.aria}
      value={p.value}
      onChange={(e) => p.onVal(e.target.value)}
      className={p.cls ?? C.field}
    >
      {p.opts.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  );
  return p.label && p.id ? (
    <AgentField id={p.id} label={p.label}>
      {el}
    </AgentField>
  ) : (
    el
  );
}

export function AgentArea(p: {
  id: string;
  label: string;
  rows: number;
  max: number;
  value: string;
  onVal: (v: string) => void;
}) {
  return (
    <AgentField id={p.id} label={p.label}>
      <textarea
        id={p.id}
        rows={p.rows}
        maxLength={p.max}
        value={p.value}
        onChange={(e) => p.onVal(e.target.value)}
        className={C.field}
      />
    </AgentField>
  );
}

export function ByokFields(p: {
  prefix: string;
  provider: RunnerProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  budgetUsd: string;
  keyLabel: string;
  keyRequired?: boolean;
  keyNote: string;
  surface?: boolean;
  onChange: (k: "baseUrl" | "model" | "apiKey" | "budgetUsd", v: string) => void;
}) {
  const { prefix, provider, surface, onChange } = p;
  const b = (k: "baseUrl" | "model" | "apiKey" | "budgetUsd", label: string, slug: string) => ({
    id: `${prefix}-${slug}`,
    label,
    surface,
    value: p[k],
    onVal: (v: string) => onChange(k, v),
  });
  return (
    <>
      {provider === "openai_compatible" && (
        <AgentInput type="url" required wide mono {...b("baseUrl", "Base URL", "base-url")} />
      )}
      <AgentInput required mono {...b("model", "Model", "model")} />
      <AgentInput
        type="number"
        min="1"
        max="1000"
        {...b("budgetUsd", "Monthly budget (USD)", "budget")}
      />
      <div className={surface ? "sm:col-span-2" : undefined}>
        <AgentInput
          type="password"
          autoComplete="new-password"
          required={p.keyRequired}
          {...b("apiKey", p.keyLabel, "api-key")}
        />
        <p className="mt-1 mb-0 inline-flex items-center gap-1 text-[11px] text-[var(--k-text-muted)]">
          <Lucide.Lock className="h-3 w-3 shrink-0" /> {p.keyNote}
        </p>
      </div>
    </>
  );
}

export function toneBoxStyle(id: cat.AgentCatalogEntry["iconId"]) {
  const t = logos.getCatalogIconTone(id);
  return {
    backgroundColor: t.soft,
    color: t.accent,
    borderColor: `color-mix(in srgb, ${t.accent} 28%, var(--k-border))`,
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
}

export function ConnectAgentDetail(p: ConnectAgentDetailProps) {
  const {
    entry,
    orgId,
    roomId,
    roomName,
    harkMode,
    connection,
    onHarkModeChange,
    onBack,
    onSwitchToPersonal,
    onIssueInvite,
  } = p;
  const locale = useOptionalLocale();
  const { pushToast } = useToast();
  const L = (k: keyof typeof CONNECT_COPY) => pick(CONNECT_COPY[k], locale);

  const [displayName, setDisplayName] = useState(connection?.displayName || entry.name);
  const [otherOpen, setOtherOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pinging, setPinging] = useState(false);

  useEffect(() => {
    setDisplayName(connection?.displayName || entry.name);
    setOtherOpen(false);
    setCopiedId(null);
  }, [entry.id, entry.name, connection?.displayName]);

  const activeMode = entry.modes?.find((m) => m.id === harkMode) ?? entry.modes?.[0];
  const primary = activeMode?.primaryMethod ?? entry.primaryMethod;
  const others = activeMode?.otherMethods ?? entry.otherMethods;
  const scopes = activeMode?.scopes ?? [];
  const status = connection?.status ?? "idle";
  const issuing = status === "issuing";
  const joinCode = issuing ? undefined : connection?.joinCode;
  const effRoomId = connection?.roomId ?? roomId ?? null;
  const guideUrl = cat.buildGuideUrl(entry.guideSlug);
  const payload = cat.buildMethodPayload(entry, primary, { joinCode, roomName, roomId: effRoomId });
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
        throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1600);
    } catch (err) {
      setCopiedId((cur) => (cur === id ? null : cur));
      pushToast({ tone: "error", title: L("copyFailed"), description: errorText(err, "") });
    }
  };
  const testPing = async () => {
    if (!effRoomId || !connection?.displayName || pinging) return;
    setPinging(true);
    try {
      await sendAgentTestPing(orgId, effRoomId, connection.displayName);
      pushToast({ tone: "info", title: L("pingSent") });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Could not send test ping.") });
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
            <Badge tone={activeMode?.wakeTone ?? entry.wakeTone}>
              {pick(activeMode?.wakeBadge ?? entry.wakeBadge, locale)}
            </Badge>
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
          aria-label="Hark connection mode"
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
          title={L("unavailableTitle")}
          action={
            <button type="button" onClick={onBack} className={C.btnWarn}>
              {L("tryAnother")}
            </button>
          }
        >
          {L("unavailableBody")}
        </AlertBanner>
      )}
      {status === "error" && (
        <AlertBanner
          tone="danger"
          title={connection?.errorMessage || "Could not create invite."}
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
                {entry.deepLinkKind === "vscode" ? "Open in VS Code" : "Open in Cursor"}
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
          <pre translate="no" data-testid="primary-payload-pre" className={PRE_CLS}>
            <code>{payload}</code>
          </pre>
        ) : (
          <div className={C.empty}>{issuing ? L("issuing") : L("issueFirstHint")}</div>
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

      {(status === "waiting" || status === "connected") && (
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
                  joinCode,
                  roomName,
                  roomId: effRoomId,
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
