import { AlertBanner } from "@ai-company/ui/AlertBanner";
import { CheckCircle2, Send, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import * as api from "../../api/agents";
import { isFeatureDisabledError } from "../../api/errors";
import { errorText } from "../../api/kumiro";
import { CatalogAgentIcon } from "../../shared/agent-logos";
import { useOptionalLocale } from "../../shared/i18n";
import { Badge, useToast } from "../../shared/ui";
import * as cat from "./agent-catalog";
import { AGENT_UI as C, CONNECT_COPY, pick } from "./agent-catalog";
import { ConnectAgentCard } from "./AgentDrawerPanels";
import {
  AgentField,
  AgentInput,
  ByokFields,
  ConnectAgentDetail,
  issueAgentConnection,
  renderOverlay,
  useEscapeClose,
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

const FIRST = cat.BYOK_PRESETS[0]!;
const HEAD =
  "flex shrink-0 items-start justify-between gap-3 border-b border-[var(--k-border-subtle)] pb-3";

export function UniversalConnectAgentModal(props: UniversalConnectAgentModalProps) {
  const { open, mode = "modal", orgId, roomId, roomName, rooms = [] } = props;
  const { onClose, onAgentConnected, onProvisioned, onRoomChange } = props;
  const locale = useOptionalLocale();
  const { pushToast } = useToast();
  const visible = mode === "inline" ? open !== false : Boolean(open);
  const L = (k: keyof typeof CONNECT_COPY) => pick(CONNECT_COPY[k], locale);

  const [tab, setTab] = useState<cat.ConnectTabId>("personal");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [harkMode, setHarkMode] = useState<cat.HarkModeId>("pro");
  const [pickedRoom, setPickedRoom] = useState(() => rooms[0]?.id ?? "");
  const [conns, setConns] = useState<Record<string, EntryConnectionState>>({});
  const [byok, setByok] = useState({
    presetId: FIRST.id,
    name: `${FIRST.name} Agent`,
    roleId: cat.BYOK_ROLE_PRESETS[0]!.id,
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

  const validPickedRoom = rooms.some((r) => r.id === pickedRoom)
    ? pickedRoom
    : (rooms[0]?.id ?? "");
  const effRoomId = roomId ?? (validPickedRoom || null);
  const scopeKey = `${orgId}:${effRoomId ?? ""}:${visible ? "1" : "0"}`;

  const dialogRef = useRef<HTMLDivElement>(null);
  const refs = useRef({ onClose, onAgentConnected, onProvisioned });
  const notified = useRef<Set<string>>(new Set());
  const provisionedAnyRef = useRef(false);
  const scopeRef = useRef(scopeKey);
  const prevScopeRef = useRef(scopeKey);
  const harkModeRef = useRef(harkMode);
  const issueSeqRef = useRef<Record<string, symbol>>({});
  const byokSeqRef = useRef<symbol | null>(null);
  const byokPresetRef = useRef(byok.presetId);
  const mountedRef = useRef(false);

  useEffect(() => {
    refs.current = { onClose, onAgentConnected, onProvisioned };
  }, [onClose, onAgentConnected, onProvisioned]);
  useEffect(() => {
    harkModeRef.current = harkMode;
  }, [harkMode]);
  useEffect(() => {
    byokPresetRef.current = byok.presetId;
  }, [byok.presetId]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      issueSeqRef.current = {};
      byokSeqRef.current = Symbol();
    };
  }, []);
  useEffect(() => {
    if (pickedRoom !== validPickedRoom) setPickedRoom(validPickedRoom);
  }, [pickedRoom, validPickedRoom]);
  useEffect(() => {
    scopeRef.current = scopeKey;
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      issueSeqRef.current = {};
      byokSeqRef.current = null;
      notified.current.clear();
      setConns({});
      setByok((s) => ({ ...s, apiKey: "" }));
      setBUi({ busy: false, err: null, off: false, saved: null });
      if (!visible) setSelectedId(null);
    }
  }, [scopeKey, visible]);

  const handleClose = () => {
    issueSeqRef.current = {};
    byokSeqRef.current = Symbol();
    if (provisionedAnyRef.current) {
      provisionedAnyRef.current = false;
      refs.current.onProvisioned?.();
    }
    refs.current.onClose?.();
  };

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

  const effRoomName = roomName ?? rooms.find((r) => r.id === effRoomId)?.name;
  const selected = selectedId
    ? (cat.ALL_CATALOG_AGENTS.find((a) => a.id === selectedId) ?? null)
    : null;
  const preset = cat.BYOK_PRESETS.find((p) => p.id === byok.presetId) ?? FIRST;

  const changeHarkMode = (next: cat.HarkModeId) => {
    if (next === harkMode) return;
    harkModeRef.current = next;
    delete issueSeqRef.current.hark;
    setHarkMode(next);
    setConns((p) => {
      if (!p.hark) return p;
      const copy = { ...p };
      delete copy.hark;
      return copy;
    });
  };

  const issueInvite = async (entry: cat.AgentCatalogEntry, displayName: string) => {
    if (!orgId) return;
    const reqScope = scopeKey;
    const reqHark = harkMode;
    const reqSeq = Symbol();
    issueSeqRef.current[entry.id] = reqSeq;
    const cur = conns[entry.id];
    const existingId = (cur?.roomId ?? null) === effRoomId ? cur?.employeeId : undefined;
    const base = { employeeId: existingId, displayName, roomId: effRoomId };
    setConns((p) => ({ ...p, [entry.id]: { ...base, status: "issuing" } }));
    const stale = () =>
      !mountedRef.current ||
      scopeRef.current !== reqScope ||
      issueSeqRef.current[entry.id] !== reqSeq ||
      (entry.id === "hark" && harkModeRef.current !== reqHark);
    try {
      const { state, provisioned } = await issueAgentConnection({
        orgId,
        entry,
        displayName,
        harkMode: reqHark,
        roomId: effRoomId,
        existingId,
      });
      if (stale()) return;
      if (provisioned) provisionedAnyRef.current = true;
      setConns((p) => ({ ...p, [entry.id]: state }));
    } catch (err) {
      if (stale()) return;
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
    entry: cat.AgentCatalogEntry,
    agent: { employee_id: string; display_name: string },
  ) => {
    if (!mountedRef.current || !issueSeqRef.current[entry.id] || scopeRef.current !== scopeKey)
      return;
    provisionedAnyRef.current = true;
    setConns((p) => ({
      ...p,
      [entry.id]: {
        ...p[entry.id],
        status: "connected",
        employeeId: agent.employee_id,
        displayName: agent.display_name || p[entry.id]?.displayName || entry.name,
        roomId: effRoomId,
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
    const reqScope = scopeKey;
    const reqToken = Symbol();
    const reqPresetId = preset.id;
    byokSeqRef.current = reqToken;
    const stale = () =>
      !mountedRef.current ||
      scopeRef.current !== reqScope ||
      byokSeqRef.current !== reqToken ||
      byokPresetRef.current !== reqPresetId;
    setBUi((u) => ({ ...u, busy: true, err: null, off: false }));
    try {
      const role = cat.BYOK_ROLE_PRESETS.find((r) => r.id === byok.roleId);
      const displayName = byok.name.trim() || `${preset.name} Agent`;
      const id = await api.createByokAgent(orgId, {
        ...byok,
        displayName,
        provider: preset.provider,
        iconId: preset.iconId,
        systemPrompt: role?.prompt,
        roomId: effRoomId,
      });
      if (stale()) return;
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
      if (stale()) return;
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
    const saved = bUi.saved;
    if (!saved?.roomId || !byokSeqRef.current) return;
    const reqScope = scopeKey;
    const reqToken = byokSeqRef.current;
    const stale = () =>
      !mountedRef.current || scopeRef.current !== reqScope || byokSeqRef.current !== reqToken;
    try {
      await api.sendAgentTestPing(orgId, saved.roomId, saved.name);
      if (stale()) return;
      pushToast({ tone: "info", title: L("pingSent") });
    } catch (err) {
      if (stale()) return;
      pushToast({ tone: "error", title: errorText(err, L("errTestPing")) });
    }
  };

  const cp = { locale, harkMode, onSelect: setSelectedId, onHark: changeHarkMode };
  const panel = selected ? (
    <ConnectAgentDetail
      entry={selected}
      orgId={orgId}
      roomId={effRoomId}
      roomName={effRoomName}
      harkMode={harkMode}
      connection={conns[selected.id]}
      onHarkModeChange={changeHarkMode}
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
        {cat.PERSONAL_AGENTS.filter((a) => a.featured).map((a) => (
          <ConnectAgentCard
            key={a.id}
            entry={a}
            featured
            connStatus={conns[a.id]?.status}
            {...cp}
          />
        ))}
      </div>
      <div className="space-y-2">
        <h3 className="m-0 text-[12px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
          {L("morePersonal")}
        </h3>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          {cat.PERSONAL_AGENTS.filter((a) => !a.featured).map((a) => (
            <ConnectAgentCard key={a.id} entry={a} connStatus={conns[a.id]?.status} {...cp} />
          ))}
        </div>
      </div>
    </div>
  ) : tab === "chat" || tab === "coding" ? (
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
      {(tab === "chat" ? cat.CHAT_AGENTS : cat.CODING_AGENTS).map((a) => (
        <ConnectAgentCard key={a.id} entry={a} connStatus={conns[a.id]?.status} {...cp} />
      ))}
    </div>
  ) : (
    <div className="space-y-4" data-testid="byok-runner-panel">
      <div className="flex flex-wrap gap-2">
        {cat.BYOK_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            data-testid={`byok-preset-${p.id}`}
            aria-pressed={p.id === preset.id}
            onClick={() => {
              byokPresetRef.current = p.id;
              byokSeqRef.current = Symbol();
              setByok((s) => ({
                ...s,
                presetId: p.id,
                name: `${p.name} Agent`,
                baseUrl: p.baseUrl ?? "",
                model: p.defaultModel,
                apiKey: "",
              }));
              setBUi({ busy: false, err: null, off: false, saved: null });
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
            {cat.BYOK_ROLE_PRESETS.map((r) => (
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
            value={validPickedRoom}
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
        {cat.CONNECT_TABS.map((t) => (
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
