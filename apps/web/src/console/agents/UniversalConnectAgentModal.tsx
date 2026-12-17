import { AlertBanner } from "@ai-company/ui/AlertBanner";
import { AlertTriangle, CheckCircle2, Send, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import * as api from "../../api/agents";
import { isFeatureDisabledError } from "../../api/errors";
import { errorText } from "../../api/kumiro";
import { CatalogAgentIcon } from "../../shared/agent-logos";
import { useOptionalLocale, type Locale } from "../../shared/i18n";
import { Badge, useToast } from "../../shared/ui";
import {
  AGENT_UI as C,
  ALL_CATALOG_AGENTS,
  BYOK_PRESETS,
  BYOK_ROLE_PRESETS,
  CHAT_AGENTS,
  CODING_AGENTS,
  CONNECT_COPY,
  CONNECT_TABS,
  PERSONAL_AGENTS,
  pick,
  type AgentCatalogEntry,
  type ConnectTabId,
  type HarkModeId,
} from "./agent-catalog";
import {
  AgentField,
  AgentInput,
  ByokFields,
  ConnectAgentDetail,
  issueAgentConnection,
  renderOverlay,
  toneBoxStyle,
  useEscapeClose,
  WakeBadge,
  type EntryConnectionState,
} from "./ConnectAgentDetail";

export interface UniversalConnectAgentModalProps {
  open?: boolean;
  mode?: "modal" | "inline";
  orgId: string;
  roomId?: string | null;
  roomName?: string;
  rooms?: Array<{ id: string; name: string }>;
  onClose?: () => void;
  onAgentConnected?: (employee: { id: string; display_name: string }) => void;
  onProvisioned?: () => void;
  onRoomChange?: (roomId: string) => void;
}

const FIRST = BYOK_PRESETS[0]!;
const HEAD =
  "flex shrink-0 items-start justify-between gap-3 border-b border-[var(--k-border-subtle)] pb-3";

function AgentCard(p: {
  entry: AgentCatalogEntry;
  featured?: boolean;
  locale: Locale;
  harkMode: HarkModeId;
  conn?: EntryConnectionState;
  onSelect: (id: string) => void;
  onHark: (m: HarkModeId) => void;
}) {
  const { entry, featured, locale, harkMode, conn, onSelect, onHark } = p;
  const ms = entry.modes?.find((m) => m.id === harkMode) ?? entry.modes?.[0];
  const L = (k: keyof typeof CONNECT_COPY) => pick(CONNECT_COPY[k], locale);
  return (
    <div
      data-testid={`agent-card-${entry.id}`}
      onClick={(e) => {
        const t = e.target as HTMLElement | null;
        if (t && typeof t.closest === "function" && t.closest("button")) return;
        onSelect(entry.id);
      }}
      className={featured ? C.cardFeat : C.card}
    >
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onSelect(entry.id);
        }}
        className="flex w-full min-w-0 flex-1 cursor-pointer flex-col justify-between gap-2.5 rounded-xl text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--k-accent)]"
      >
        <span className="block w-full space-y-2">
          <span className="flex items-start justify-between gap-2">
            <span style={toneBoxStyle(entry.iconId)} className={C.iconBox}>
              <CatalogAgentIcon id={entry.iconId} size={18} />
            </span>
            <span className="flex flex-wrap justify-end gap-1">
              {conn?.status === "connected" && <Badge tone="success">{L("connected")}</Badge>}
              {conn?.status === "waiting" && <Badge tone="cyan">{L("waitingShort")}</Badge>}
              {featured && conn?.status !== "connected" && (
                <Badge tone="accent">
                  <Sparkles className="h-2.5 w-2.5" />
                  {L("featured")}
                </Badge>
              )}
              {entry.showTelegramWarning && (
                <Badge tone="warning">
                  <AlertTriangle className="h-2.5 w-2.5" />
                  {L("noteBadge")}
                </Badge>
              )}
            </span>
          </span>
          <span className="block">
            <span className="block text-[13.5px] font-semibold text-[var(--k-text)]">
              {entry.name}
            </span>
            <span className="mt-0.5 block text-[11.5px] leading-snug text-[var(--k-text-muted)]">
              {pick(entry.summary, locale)}
            </span>
          </span>
        </span>
        <span className="block w-full space-y-1.5">
          <WakeBadge tone={ms?.wakeTone ?? entry.wakeTone}>
            {pick(ms?.wakeBadge ?? entry.wakeBadge, locale)}
          </WakeBadge>
          <span className="block truncate font-mono text-[10.5px] text-[var(--k-text-muted)]">
            {pick((ms?.primaryMethod ?? entry.primaryMethod).label, locale)}
          </span>
        </span>
      </button>
      {entry.modes && (
        <div
          role="group"
          aria-label={L("harkMode")}
          className={C.segBox}
          onClick={(e) => e.stopPropagation()}
        >
          {entry.modes.map((m) => (
            <button
              key={m.id}
              type="button"
              aria-pressed={m.id === (ms?.id ?? "pro")}
              data-testid={`hark-card-mode-${m.id}`}
              onClick={() => onHark(m.id)}
              className={m.id === (ms?.id ?? "pro") ? C.segOn : C.segOff}
            >
              {m.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function UniversalConnectAgentModal(props: UniversalConnectAgentModalProps) {
  const { open, mode = "modal", orgId, roomId, roomName, rooms = [] } = props;
  const { onClose, onAgentConnected, onProvisioned, onRoomChange } = props;
  const locale = useOptionalLocale();
  const { pushToast } = useToast();
  const visible = mode === "inline" ? open !== false : Boolean(open);
  const L = (k: keyof typeof CONNECT_COPY) => pick(CONNECT_COPY[k], locale);

  const [tab, setTab] = useState<ConnectTabId>("personal");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [harkMode, setHarkMode] = useState<HarkModeId>("pro");
  const [pickedRoom, setPickedRoom] = useState(() => rooms[0]?.id ?? "");
  const [conns, setConns] = useState<Record<string, EntryConnectionState>>({});
  const [byok, setByok] = useState({
    presetId: FIRST.id,
    name: `${FIRST.name} Agent`,
    roleId: BYOK_ROLE_PRESETS[0]!.id,
    baseUrl: FIRST.baseUrl ?? "",
    model: FIRST.defaultModel,
    apiKey: "",
    budgetUsd: "10",
  });
  const [bUi, setBUi] = useState<{
    busy: boolean;
    err: string | null;
    off: boolean;
    saved: { id: string; name: string; roomId: string | null } | null;
  }>({ busy: false, err: null, off: false, saved: null });

  const dialogRef = useRef<HTMLDivElement>(null);
  const refs = useRef({ onClose, onAgentConnected, onProvisioned });
  refs.current = { onClose, onAgentConnected, onProvisioned };
  const notified = useRef<Set<string>>(new Set());
  const provisionedAnyRef = useRef(false);
  const handleClose = () => {
    if (provisionedAnyRef.current) {
      provisionedAnyRef.current = false;
      refs.current.onProvisioned?.();
    }
    refs.current.onClose?.();
  };

  useEffect(() => {
    if (!pickedRoom && rooms[0]) setPickedRoom(rooms[0].id);
  }, [pickedRoom, rooms]);

  useEscapeClose(mode === "modal" && visible, handleClose);
  useEffect(() => {
    if (mode !== "modal" || !visible) return;
    dialogRef.current
      ?.querySelectorAll?.<HTMLElement>('button,input,select,[tabindex="0"]')?.[0]
      ?.focus?.();
  }, [mode, visible]);

  const waitingKey = useMemo(
    () =>
      Object.entries(conns)
        .filter(([, s]) => s.status === "waiting" && s.employeeId)
        .map(([id, s]) => `${id}:${s.employeeId}:${s.roomId ?? ""}`)
        .sort()
        .join("|"),
    [conns],
  );

  useEffect(() => {
    if (!visible || !orgId || !waitingKey) return;
    const targets = waitingKey.split("|").map((p) => p.split(":") as [string, string, string]);
    return api.startPresencePoll(orgId, targets, (byRoom) => {
      setConns((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [eid, empId, rid] of targets) {
          const cur = prev[eid];
          if (cur?.status === "waiting" && byRoom.get(rid)?.has(empId)) {
            next[eid] = { ...cur, status: "connected" };
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });
  }, [visible, orgId, waitingKey]);

  useEffect(() => {
    for (const [eid, cur] of Object.entries(conns)) {
      if (cur.status === "connected" && cur.employeeId && !notified.current.has(cur.employeeId)) {
        notified.current.add(cur.employeeId);
        refs.current.onAgentConnected?.({
          id: cur.employeeId,
          display_name: cur.displayName || eid,
        });
      }
    }
  }, [conns]);

  if (!visible) return null;

  const effRoomId = roomId ?? (pickedRoom || null);
  const effRoomName = roomName ?? rooms.find((r) => r.id === effRoomId)?.name;
  const selected = selectedId
    ? (ALL_CATALOG_AGENTS.find((a) => a.id === selectedId) ?? null)
    : null;
  const preset = BYOK_PRESETS.find((p) => p.id === byok.presetId) ?? FIRST;

  const issueInvite = async (entry: AgentCatalogEntry, displayName: string) => {
    if (!orgId) return;
    const cur = conns[entry.id];
    const base = { employeeId: cur?.employeeId, displayName, roomId: effRoomId };
    setConns((p) => ({ ...p, [entry.id]: { ...base, status: "issuing" } }));
    try {
      const { state, provisioned } = await issueAgentConnection({
        orgId,
        entry,
        displayName,
        harkMode,
        roomId: effRoomId,
        existingId: cur?.employeeId,
      });
      if (provisioned) provisionedAnyRef.current = true;
      setConns((p) => ({ ...p, [entry.id]: state }));
    } catch (err) {
      const off = isFeatureDisabledError(err);
      setConns((p) => ({
        ...p,
        [entry.id]: off
          ? { ...base, status: "unavailable" }
          : { ...base, status: "error", errorMessage: errorText(err, L("errIssueInvite")) },
      }));
    }
  };

  const handlePairApproved = (
    entry: AgentCatalogEntry,
    agent: { employee_id: string; display_name: string },
  ) => {
    provisionedAnyRef.current = true;
    setConns((p) => ({
      ...p,
      [entry.id]: {
        ...p[entry.id],
        status: "connected",
        employeeId: agent.employee_id,
        displayName: agent.display_name || p[entry.id]?.displayName || entry.name,
        roomId: p[entry.id]?.roomId ?? effRoomId,
      },
    }));
  };

  const saveByok = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || bUi.busy) return;
    if (!byok.model.trim() || !byok.apiKey.trim()) {
      setBUi((u) => ({ ...u, err: L("errModelKey") }));
      return;
    }
    setBUi((u) => ({ ...u, busy: true, err: null, off: false }));
    try {
      const role = BYOK_ROLE_PRESETS.find((r) => r.id === byok.roleId);
      const displayName = byok.name.trim() || `${preset.name} Agent`;
      const id = await api.createByokAgent(orgId, {
        ...byok,
        displayName,
        provider: preset.provider,
        iconId: preset.iconId,
        systemPrompt: role?.prompt,
        roomId: effRoomId,
      });
      provisionedAnyRef.current = true;
      setByok((s) => ({ ...s, apiKey: "" }));
      setBUi({
        busy: false,
        err: null,
        off: false,
        saved: { id, name: displayName, roomId: effRoomId },
      });
      pushToast({ tone: "success", title: L("runnerSaved") });
      refs.current.onAgentConnected?.({ id, display_name: displayName });
    } catch (err) {
      const off = isFeatureDisabledError(err);
      setBUi((u) => ({
        ...u,
        busy: false,
        off,
        err: off ? null : errorText(err, L("errSaveRunner")),
      }));
    }
  };

  const pingByok = async () => {
    if (!bUi.saved?.roomId) return;
    try {
      await api.sendAgentTestPing(orgId, bUi.saved.roomId, bUi.saved.name);
      pushToast({ tone: "info", title: L("pingSent") });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, L("errTestPing")) });
    }
  };

  const cp = { locale, harkMode, onSelect: setSelectedId, onHark: setHarkMode };
  const panel = selected ? (
    <ConnectAgentDetail
      entry={selected}
      orgId={orgId}
      roomId={effRoomId}
      roomName={effRoomName}
      harkMode={harkMode}
      connection={conns[selected.id]}
      onHarkModeChange={setHarkMode}
      onBack={() => setSelectedId(null)}
      onSwitchToPersonal={() => {
        setTab("personal");
        setSelectedId(null);
      }}
      onIssueInvite={(entry, name) => void issueInvite(entry, name)}
      onPairApproved={handlePairApproved}
    />
  ) : tab === "personal" ? (
    <div className="space-y-4">
      <div data-testid="featured-personal-agents" className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {PERSONAL_AGENTS.filter((a) => a.featured).map((a) => (
          <AgentCard key={a.id} entry={a} featured conn={conns[a.id]} {...cp} />
        ))}
      </div>
      <div className="space-y-2">
        <h3 className="m-0 text-[12px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
          {L("morePersonal")}
        </h3>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          {PERSONAL_AGENTS.filter((a) => !a.featured).map((a) => (
            <AgentCard key={a.id} entry={a} conn={conns[a.id]} {...cp} />
          ))}
        </div>
      </div>
    </div>
  ) : tab === "chat" || tab === "coding" ? (
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
      {(tab === "chat" ? CHAT_AGENTS : CODING_AGENTS).map((a) => (
        <AgentCard key={a.id} entry={a} conn={conns[a.id]} {...cp} />
      ))}
    </div>
  ) : (
    <div className="space-y-4" data-testid="byok-runner-panel">
      <div className="flex flex-wrap gap-2">
        {BYOK_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            data-testid={`byok-preset-${p.id}`}
            aria-pressed={p.id === preset.id}
            onClick={() => {
              setByok((s) => ({
                ...s,
                presetId: p.id,
                name: `${p.name} Agent`,
                baseUrl: p.baseUrl ?? "",
                model: p.defaultModel,
              }));
              setBUi((u) => ({ ...u, err: null, off: false }));
            }}
            className={p.id === preset.id ? C.presetOn : p.featured ? C.presetFeat : C.presetOff}
          >
            <CatalogAgentIcon id={p.iconId} size={15} />
            <span>{p.name}</span>
            {p.featured && <Badge tone="accent">{L("recommended")}</Badge>}
          </button>
        ))}
      </div>
      {bUi.off && (
        <AlertBanner
          tone="warning"
          title={L("unavailableTitle")}
          action={
            <button type="button" onClick={() => setTab("personal")} className={C.btnWarn}>
              {L("tryAnother")}
            </button>
          }
        >
          {L("unavailableBody")}
        </AlertBanner>
      )}
      {bUi.err && <AlertBanner tone="danger" title={bUi.err} />}
      {bUi.saved && (
        <div className={C.savedBar}>
          <span className="inline-flex items-center gap-1.5 font-medium">
            <CheckCircle2 className="h-4 w-4" />
            {L("runnerSaved")} ({bUi.saved.name})
          </span>
          {bUi.saved.roomId && (
            <button type="button" onClick={() => void pingByok()} className={C.pingBtn}>
              <Send className="h-3 w-3" /> {L("testPing")}
            </button>
          )}
        </div>
      )}
      <form onSubmit={(e) => void saveByok(e)} className={C.formGrid}>
        <AgentInput
          id="byok-name"
          label={L("displayName")}
          required
          surface
          value={byok.name}
          onVal={(v) => setByok((s) => ({ ...s, name: v }))}
        />
        <AgentField id="byok-role" label={L("rolePreset")}>
          <select
            id="byok-role"
            value={byok.roleId}
            onChange={(e) => setByok((s) => ({ ...s, roleId: e.target.value }))}
            className={C.input}
          >
            {BYOK_ROLE_PRESETS.map((r) => (
              <option key={r.id} value={r.id}>
                {pick(r.label, locale)}
              </option>
            ))}
          </select>
        </AgentField>
        <ByokFields
          prefix="byok"
          provider={preset.provider}
          baseUrl={byok.baseUrl}
          model={byok.model}
          apiKey={byok.apiKey}
          budgetUsd={byok.budgetUsd}
          keyLabel={L("apiKey")}
          keyRequired
          keyNote={L("byokKeyNote")}
          surface
          onChange={(k, v) => setByok((s) => ({ ...s, [k]: v }))}
        />
        <div className="flex justify-end sm:col-span-2">
          <button type="submit" disabled={bUi.busy} className={C.btnPri}>
            {bUi.busy ? L("savingRunner") : L("saveRunner")}
          </button>
        </div>
      </form>
    </div>
  );

  const body = (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className={HEAD}>
        <div className="min-w-0">
          <h2 className="m-0 text-[18px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
            {L("title")}
          </h2>
          <p className="mt-1 mb-0 text-[13px] text-[var(--k-text-muted)]">{L("subtitle")}</p>
        </div>
        {mode === "modal" && onClose && (
          <button
            type="button"
            aria-label={L("closeModal")}
            onClick={handleClose}
            className={C.close}
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {!roomId && rooms.length > 0 && (
        <div className={C.roomBar}>
          <label htmlFor="connect-agent-room" className={C.label}>
            {L("roomLabel")}
          </label>
          <select
            id="connect-agent-room"
            value={pickedRoom}
            onChange={(e) => {
              setPickedRoom(e.target.value);
              onRoomChange?.(e.target.value);
            }}
            className={C.roomSel}
          >
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                #{r.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {!roomId && rooms.length === 0 && (
        <p className={`m-0 shrink-0 ${C.muted}`}>{L("noRoomsNote")}</p>
      )}

      <div
        role="tablist"
        aria-label={L("categoriesAria")}
        data-testid="connect-agent-tablist"
        className={C.tabList}
      >
        {CONNECT_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={t.id === tab}
            data-testid={`connect-tab-${t.id}`}
            onClick={() => {
              setTab(t.id);
              setSelectedId(null);
            }}
            className={t.id === tab ? C.tabOn : C.tabOff}
          >
            {pick(t.label, locale)}
          </button>
        ))}
      </div>

      {mode === "modal" ? (
        <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">{panel}</div>
      ) : (
        panel
      )}
    </div>
  );

  if (mode === "inline")
    return (
      <div data-testid="connect-agent-inline" className={C.inlineBox}>
        {body}
      </div>
    );
  return renderOverlay(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={L("title")}
      data-testid="connect-agent-modal"
      className={C.modalWrap}
    >
      <div
        data-testid="connect-agent-backdrop"
        className={C.backdrop}
        onClick={handleClose}
        aria-hidden="true"
      />
      <div className={C.modalBox}>{body}</div>
    </div>,
  );
}
