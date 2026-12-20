import { AlertBanner } from "@ai-company/ui/AlertBanner";
import { ConfirmDialog } from "@ai-company/ui/ConfirmDialog";
import { Send, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import * as api from "../../api/agents";
import { addRoomMember, errorText, getEmployee } from "../../api/kumiro";
import { createPushTarget } from "../../api/v11";
import * as logos from "../../shared/agent-logos";
import { useOptionalLocale } from "../../shared/i18n";
import { Badge, useToast } from "../../shared/ui";
import { AGENT_UI as C, BYOK_PRESETS } from "./agent-catalog";
import {
  AgentArea,
  AgentInput,
  AgentSelect,
  renderOverlay,
  useEscapeClose,
} from "./agent-primitives";
import {
  DrawerDangerPanel,
  DrawerEmailPanel,
  DrawerPushPanel,
  DrawerRoomsPanel,
  DrawerRunnerPanel,
  DrawerTokensPanel,
  type PushFormState,
} from "./AgentDrawerPanels";
import * as dc from "./drawer-copy";

export interface AgentManagementDrawerProps {
  open: boolean;
  orgId: string;
  employeeId: string | null;
  currentRoomId?: string | null;
  rooms?: Array<{ id: string; name: string }>;
  initialSummary?: api.ExtendedEmployeeSummary;
  hasActiveSession?: boolean;
  onClose: () => void;
  onUpdated?: () => void;
  onDeleted?: (employeeId: string) => void;
}

const FIRST = BYOK_PRESETS[0]!;
const SECTIONS: readonly api.DrawerSection[] = ["rooms", "push", "runner", "tokens"];
const PRESET_OPTS = BYOK_PRESETS.map((p) => [p.id, p.name] as const);
const INIT_PROF = {
  name: "",
  description: "",
  systemPrompt: "",
  moderation: "auto" as api.ModerationMode,
};
const INIT_RF: api.RunnerFormState = {
  preset: FIRST.id,
  provider: "openai_compatible",
  baseUrl: FIRST.baseUrl ?? "",
  model: "",
  apiKey: "",
  budgetUsd: "10",
};
const INIT_PF: PushFormState = {
  kind: "webhook",
  url: "",
  signatureFormat: "kumiro_v1",
  secret: null,
  copied: false,
};

export function AgentManagementDrawer(p: AgentManagementDrawerProps) {
  const {
    open,
    orgId,
    employeeId,
    currentRoomId,
    rooms = [],
    initialSummary,
    hasActiveSession = false,
  } = p;
  const { onClose, onUpdated, onDeleted } = p;
  const locale = useOptionalLocale();
  const D = (k: dc.DrawerCopyKey) => dc.drawerText(locale, k);
  const { pushToast } = useToast();
  const [prevEmpId, setPrevEmpId] = useState(employeeId);
  const [tab, setTab] = useState<dc.DrawerTabId>("profile");
  const [emp, setEmp] = useState<api.ExtendedEmployeeDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pinging, setPinging] = useState(false);
  const [confirm, setConfirm] = useState<api.DrawerConfirmKind | null>(null);
  const [prof, setProf] = useState(INIT_PROF);
  const [data, setData] = useState<api.DrawerData>(api.INIT_DRAWER_DATA);
  const [addRoomId, setAddRoomId] = useState("");
  const [pf, setPf] = useState<PushFormState>(INIT_PF);
  const [rf, setRf] = useState(INIT_RF);

  if (prevEmpId !== employeeId) {
    setPrevEmpId(employeeId);
    setConfirm(null);
    setProf(INIT_PROF);
    setEmp(null);
    setLoadFailed(false);
    setPinging(false);
    setData(api.INIT_DRAWER_DATA);
    setAddRoomId("");
    setPf(INIT_PF);
    setRf(INIT_RF);
  }

  const mountedRef = useRef(true);
  const empRef = useRef(employeeId);
  const roomsRef = useRef(rooms);
  const loadErrRef = useRef(D("loadFailed"));
  const pingingRef = useRef(false);
  const roomsKey = useMemo(() => rooms.map((r) => r.id).join(","), [rooms]);
  const secGenRef = useRef<Map<string, number>>(new Map());
  const secBusyRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    empRef.current = employeeId;
  }, [employeeId]);
  useEffect(() => {
    roomsRef.current = rooms;
  }, [rooms]);
  useEffect(() => {
    loadErrRef.current = D("loadFailed");
  });

  useEscapeClose(open && !confirm, onClose);
  useEffect(() => {
    setConfirm(null);
    setProf(INIT_PROF);
    pingingRef.current = false;
    setPinging(false);
    setLoadFailed(false);
    if (!open || !orgId || !employeeId) return;
    let dead = false;
    setLoading(true);
    setEmp(null);
    setAddRoomId("");
    setData(api.INIT_DRAWER_DATA);
    setPf(INIT_PF);
    setRf(INIT_RF);
    void getEmployee(orgId, employeeId)
      .then((d) => {
        if (dead) return;
        const x = d as api.ExtendedEmployeeDetail;
        setEmp(x);
        setProf(api.profileFromEmployee(x));
      })
      .catch((err) => {
        if (!dead) {
          setLoadFailed(true);
          pushToast({ tone: "error", title: errorText(err, loadErrRef.current) });
        }
      })
      .finally(() => {
        if (!dead) setLoading(false);
      });
    return () => {
      dead = true;
      for (const sec of SECTIONS) {
        const key = `${employeeId}:${sec}`;
        secGenRef.current.set(key, (secGenRef.current.get(key) ?? 0) + 1);
        secBusyRef.current.delete(key);
      }
    };
  }, [open, orgId, employeeId, pushToast]);

  useEffect(() => {
    setData((d) => (d.roomIds === null ? d : { ...d, roomIds: null }));
  }, [roomsKey]);

  const loadSec = useCallback(
    async (s: api.DrawerSection, force = false) => {
      if (!orgId || !employeeId) return;
      const key = `${employeeId}:${s}`;
      if (!force && secBusyRef.current.has(key)) return;
      const gen = (secGenRef.current.get(key) ?? 0) + 1;
      secGenRef.current.set(key, gen);
      secBusyRef.current.add(key);
      try {
        const patch = await api.fetchDrawerSection(orgId, employeeId, s, roomsRef.current);
        if (empRef.current !== employeeId || secGenRef.current.get(key) !== gen) return;
        setData((d) => ({
          ...d,
          ...patch,
          off: patch.offKey ? { ...d.off, [patch.offKey]: Boolean(patch.offVal) } : d.off,
        }));
        if (s === "runner" && patch.runner)
          setRf((f) => api.mergeRunnerForm(f, patch.runner!, BYOK_PRESETS));
      } finally {
        if (secGenRef.current.get(key) === gen) secBusyRef.current.delete(key);
      }
    },
    [orgId, employeeId],
  );

  useEffect(() => {
    if (!open || !employeeId) return;
    if (tab === "rooms" && data.roomIds === null) void loadSec("rooms");
    if (tab === "push" && data.targets === null && !data.off.push) void loadSec("push");
    if (tab === "runner" && data.runner === undefined && !data.off.runner) void loadSec("runner");
    if (tab === "tokens" && data.tokens === null && !data.off.tokens) void loadSec("tokens");
  }, [open, employeeId, tab, data, loadSec]);

  if (!open || !employeeId) return null;

  const displayName = emp?.display_name ?? initialSummary?.display_name ?? employeeId;
  const statusStr = emp?.status ?? initialSummary?.status ?? "active";
  const agentKind = emp?.agent_kind ?? initialSummary?.agent_kind ?? "custom";
  const avatarStatus = api.computeAvatarStatus(statusStr, hasActiveSession, initialSummary?.online);
  const iconId = logos.resolveCatalogIconId(
    displayName,
    emp?.template_id ?? initialSummary?.template_id,
    emp?.client_kind ?? initialSummary?.client_kind,
  );
  const modOpts: Array<readonly [string, string]> = [
    ["auto", D("modAuto")],
    ["approve_before_post", D("modApprove")],
    ["read_only", D("modReadOnly")],
  ];
  const setP = (k: keyof typeof prof) => (v: string) => setProf((s) => ({ ...s, [k]: v }));

  const run = async (
    fn: () => Promise<unknown>,
    ok?: string,
    tone: "success" | "info" | "warning" = "success",
  ) => {
    setBusy(true);
    try {
      await fn();
      if (ok) pushToast({ tone, title: ok });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, D("actionFailed")) });
    } finally {
      setBusy(false);
    }
  };
  const act = (
    fn: () => Promise<unknown>,
    sec: api.DrawerSection,
    ok?: string,
    tone?: "success" | "info" | "warning",
  ) =>
    void run(
      async () => {
        await fn();
        await loadSec(sec, true);
      },
      ok,
      tone,
    );
  const saveProfile = (e: FormEvent) => {
    e.preventDefault();
    if (!prof.name.trim() || busy) return;
    void run(async () => {
      const u = await api.updateEmployee(orgId, employeeId, {
        display_name: prof.name.trim(),
        description: prof.description.trim() || null,
        system_prompt: prof.systemPrompt.trim() || null,
        moderation_mode: prof.moderation,
      });
      if (empRef.current === employeeId) setEmp((s) => ({ ...(s ?? u), ...u }));
      onUpdated?.();
    }, D("profileSaved"));
  };
  const addPush = (e: FormEvent) => {
    e.preventDefault();
    if (busy || !pf.url.trim()) return;
    const targetEmpId = employeeId;
    const signatureFormat = dc.effectivePushSignatureFormat(pf.kind, pf.signatureFormat);
    act(
      async () => {
        const c = await createPushTarget(orgId, targetEmpId, {
          kind: pf.kind,
          url: pf.url.trim(),
          signature_format: signatureFormat,
        });
        if (empRef.current === targetEmpId)
          setPf((s) => ({ ...s, url: "", secret: c.signing_secret, copied: false }));
      },
      "push",
      D("pushAdded"),
    );
  };
  const saveRunner = (e: FormEvent) => {
    e.preventDefault();
    if (!rf.model.trim() || (!data.runner && !rf.apiKey.trim()))
      return pushToast({ tone: "error", title: D("modelKeyRequired") });
    void run(async () => {
      const saved = await api.upsertAgentRunner(orgId, employeeId, api.buildRunnerPatch(rf));
      if (empRef.current === employeeId) {
        setData((d) => ({ ...d, runner: saved }));
        setRf((f) => ({ ...f, apiKey: "" }));
      }
      onUpdated?.();
    }, D("runnerSaved"));
  };
  const execConfirm = async () => {
    if (!confirm) return;
    const c = confirm;
    const targetEmpId = employeeId;
    await run(
      async () => {
        await api.runDrawerConfirmAction(orgId, targetEmpId, c);
        if (empRef.current !== targetEmpId) return;
        if (c.kind === "suspend") {
          setEmp((s) => (s ? { ...s, status: "suspended" } : s));
          onUpdated?.();
        } else if (c.kind === "delete") {
          onDeleted?.(targetEmpId);
          onClose();
        } else if (c.kind === "revoke") await loadSec("tokens", true);
        else if (c.kind === "removeRoom") await loadSec("rooms", true);
        else if (c.kind === "deletePush") await loadSec("push", true);
        else setData((d) => ({ ...d, runner: null }));
      },
      api.confirmResultMessage(c, displayName, locale),
      c.kind === "suspend" ? "warning" : "info",
    );
    setConfirm(null);
  };
  const copySecret = () => {
    if (!pf.secret || !navigator.clipboard?.writeText)
      return pushToast({ tone: "error", title: D("copyFailed") });
    void navigator.clipboard
      .writeText(pf.secret)
      .then(() => setPf((s) => ({ ...s, copied: true })))
      .catch(() => pushToast({ tone: "error", title: D("copyFailed") }));
  };
  const pickPreset = (id: string) => {
    const next = BYOK_PRESETS.find((b) => b.id === id);
    setRf((f) => {
      const prev = BYOK_PRESETS.find((b) => b.id === f.preset);
      const nextProvider = next?.provider ?? f.provider;
      const replaceModel =
        !f.model.trim() ||
        (prev !== undefined && f.model.trim() === prev.defaultModel) ||
        nextProvider !== f.provider;
      return {
        ...f,
        preset: id,
        provider: nextProvider,
        baseUrl: next?.baseUrl ?? "",
        model: replaceModel ? (next?.defaultModel ?? "") : f.model,
      };
    });
  };
  const pfBind = (k: keyof typeof prof, label: string) => ({
    id: `dr-${k}`,
    label,
    value: prof[k],
    onVal: setP(k),
  });

  const ask = (kind: "suspend" | "delete" | "runner") => () => setConfirm({ kind });
  const revokeTk = (token: api.GatewayTokenRecord) => setConfirm({ kind: "revoke", token });
  const onRf = (k: "baseUrl" | "model" | "apiKey" | "budgetUsd", v: string) =>
    setRf((f) => ({ ...f, [k]: v }));
  const off = dc.DRAWER_OFF_COPY[tab];
  const offBanner =
    off && data.off[tab] ? (
      <AlertBanner tone="info" title={dc.tr(locale, off[0])}>
        {dc.tr(locale, off[1])}
      </AlertBanner>
    ) : null;
  let panel: ReactNode =
    loading && !emp ? <p className={C.muted}>{D("loadingAgent")}</p> : offBanner;

  const targetRoomId = currentRoomId || (data.roomIds?.[0] ?? null);
  const targetRoomName = targetRoomId
    ? (rooms.find((r) => r.id === targetRoomId)?.name ?? null)
    : null;
  const pingBlocked = !emp || loadFailed || statusStr === "suspended" || statusStr === "tripped";
  const canPing = Boolean(targetRoomId && !pingBlocked);
  const sendPing = async () => {
    if (!targetRoomId || !canPing || pingingRef.current || pinging || busy) return;
    const targetEmpId = employeeId;
    const pingRoomId = targetRoomId;
    const pingRoomName = targetRoomName;
    const pingName = displayName;
    pingingRef.current = true;
    setPinging(true);
    try {
      await api.sendAgentTestPing(orgId, pingRoomId, pingName);
      if (!mountedRef.current || empRef.current !== targetEmpId) return;
      pushToast({ tone: "info", title: dc.pingSentToRoom(locale, pingRoomName) });
    } catch (err) {
      if (!mountedRef.current || empRef.current !== targetEmpId) return;
      pushToast({ tone: "error", title: errorText(err, D("actionFailed")) });
    } finally {
      if (mountedRef.current && empRef.current === targetEmpId) {
        pingingRef.current = false;
        setPinging(false);
      }
    }
  };

  if (!panel && tab === "profile") {
    const dl = `${D("description")} (${prof.description.length}/500)`;
    const pl = `${D("systemPrompt")} (${prof.systemPrompt.length}/8000)`;
    panel = (
      <form onSubmit={saveProfile} className="space-y-4">
        <AgentInput required {...pfBind("name", D("displayName"))} />
        <AgentSelect opts={modOpts} {...pfBind("moderation", D("moderationMode"))} />
        <AgentArea rows={2} max={500} {...pfBind("description", dl)} />
        <AgentArea rows={4} max={8000} {...pfBind("systemPrompt", pl)} />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            data-testid="drawer-test-ping-btn"
            title={!targetRoomId ? D("pingNoRoom") : pingBlocked ? D("pingUnavailable") : undefined}
            disabled={busy || pinging || loading || !canPing}
            onClick={() => void sendPing()}
            className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
            {pinging ? D("pinging") : dc.testPingBtnLabel(locale, targetRoomName)}
          </button>
          <button type="submit" disabled={busy} className={C.btnPri}>
            {busy ? D("saving") : D("saveChanges")}
          </button>
        </div>
        {(emp?.permissions?.length ?? 0) > 0 && (
          <div className="flex flex-wrap gap-1.5 border-t border-[var(--k-border-subtle)] pt-3">
            {emp!.permissions.map((perm) => (
              <Badge key={perm} tone="accent">
                {perm}
              </Badge>
            ))}
          </div>
        )}
      </form>
    );
  } else if (!panel && tab === "rooms") {
    panel = (
      <DrawerRoomsPanel
        locale={locale}
        rooms={rooms}
        roomIds={data.roomIds}
        addRoomId={addRoomId}
        busy={busy}
        onSelectRoom={setAddRoomId}
        onAdd={() =>
          act(
            async () => {
              await addRoomMember(orgId, addRoomId, employeeId);
              setAddRoomId("");
            },
            "rooms",
            D("addedToRoom"),
          )
        }
        onRequestRemove={(roomId, roomName) => setConfirm({ kind: "removeRoom", roomId, roomName })}
      />
    );
  } else if (!panel && tab === "push") {
    panel = (
      <DrawerPushPanel
        locale={locale}
        pf={pf}
        targets={data.targets ?? []}
        busy={busy}
        onChange={setPf}
        onSubmit={addPush}
        onCopySecret={copySecret}
        onRequestDelete={(targetId) => setConfirm({ kind: "deletePush", targetId })}
      />
    );
  } else if (!panel && tab === "email") {
    panel = <DrawerEmailPanel locale={locale} verifiedEmail={emp?.verified_email} />;
  } else if (!panel && tab === "runner") {
    panel = (
      <DrawerRunnerPanel
        locale={locale}
        runner={data.runner}
        rf={rf}
        presetOpts={PRESET_OPTS}
        busy={busy}
        onPickPreset={pickPreset}
        onRfChange={onRf}
        onRemove={ask("runner")}
        onSubmit={saveRunner}
      />
    );
  } else if (!panel && tab === "tokens") {
    panel = <DrawerTokensPanel locale={locale} tokens={data.tokens ?? []} onRevoke={revokeTk} />;
  } else if (!panel) {
    panel = (
      <DrawerDangerPanel locale={locale} onSuspend={ask("suspend")} onDelete={ask("delete")} />
    );
  }

  return renderOverlay(
    <div
      data-testid="agent-detail-drawer"
      role="dialog"
      aria-modal="true"
      aria-label={dc.manageAgentAria(locale, displayName)}
      className={C.drawerWrap}
    >
      <div
        data-testid="agent-drawer-backdrop"
        className={C.backdrop}
        onClick={onClose}
        aria-hidden="true"
      />
      <div className={C.panel}>
        <div className={C.head}>
          <div className="flex min-w-0 items-center gap-3">
            <logos.AgentBadgeAvatar
              brandId={logos.resolveAgentBrandId(displayName)}
              iconId={iconId}
              size={38}
              status={avatarStatus}
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 className="m-0 truncate text-[16px] font-semibold text-[var(--k-text)]">
                  {displayName}
                </h2>
                <Badge tone="neutral">{dc.agentKindLabel(locale, agentKind)}</Badge>
              </div>
              <div className="truncate font-mono text-[11px] text-[var(--k-text-muted)]">
                {employeeId} · {dc.agentStatusLabel(locale, statusStr)}
              </div>
            </div>
          </div>
          <button
            type="button"
            aria-label={D("closeDrawerAria")}
            onClick={onClose}
            className={C.close}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <div role="tablist" aria-label={D("settingsSectionsAria")} className={C.tbar}>
          {dc.DRAWER_TAB_IDS.map((id) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={id === tab}
              data-testid={`drawer-tab-${id}`}
              onClick={() => setTab(id)}
              className={id === tab ? C.tabOn : C.tabOff}
            >
              {dc.tr(locale, dc.DRAWER_TAB_LABELS[id])}
            </button>
          ))}
        </div>
        <div className="flex-1 overflow-y-auto p-4 sm:p-5">{panel}</div>
      </div>
      <ConfirmDialog
        open={confirm !== null}
        busy={busy}
        onCancel={() => setConfirm(null)}
        onConfirm={execConfirm}
        {...api.getDrawerConfirmCopy(confirm, displayName, locale)}
      />
    </div>,
  );
}
