import { AlertBanner } from "@ai-company/ui/AlertBanner";
import { ConfirmDialog } from "@ai-company/ui/ConfirmDialog";
import { Mail, Plus, ShieldAlert, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import * as api from "../../api/agents";
import { addRoomMember, errorText, getEmployee } from "../../api/kumiro";
import * as logos from "../../shared/agent-logos";
import { Badge, useToast } from "../../shared/ui";
import { AGENT_UI as C, BYOK_PRESETS, DRAWER_OFF, DRAWER_TABS } from "./agent-catalog";
import {
  AgentArea,
  AgentInput,
  AgentSelect,
  ByokFields,
  useEscapeClose,
} from "./ConnectAgentDetail";

export interface AgentManagementDrawerProps {
  open: boolean;
  orgId: string;
  employeeId: string | null;
  rooms?: Array<{ id: string; name: string }>;
  initialSummary?: api.ExtendedEmployeeSummary;
  hasActiveSession?: boolean;
  onClose: () => void;
  onUpdated?: () => void;
  onDeleted?: (employeeId: string) => void;
}

type DrawerTab = (typeof DRAWER_TABS)[number][0];
const FIRST = BYOK_PRESETS[0]!;
const parseOpts = (s: string) => s.split(",").map((x) => x.split("|") as [string, string]);
const MOD_OPTS = parseOpts(
  "auto|Auto-post,approve_before_post|Approve before posting,read_only|Read only",
);
const PUSH_OPTS = parseOpts("webhook|Webhook,a2a_push|A2A Push,bot_api|Bot API");
const PRESET_OPTS = BYOK_PRESETS.map((p) => [p.id, p.name] as const);
const KEY_NOTE = "Keys are encrypted at rest and never shown again.";
const EMAIL_NOTE =
  "Email-to-room routing activates once configured by your workspace administrator. Verified sender addresses appear here automatically.";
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
const INIT_PF = {
  kind: "webhook" as api.PushTargetKind,
  url: "",
  secret: null as string | null,
  copied: false,
};

export function AgentManagementDrawer(p: AgentManagementDrawerProps) {
  const {
    open,
    orgId,
    employeeId,
    rooms = [],
    initialSummary,
    hasActiveSession = false,
    onClose,
    onUpdated,
    onDeleted,
  } = p;
  const { pushToast } = useToast();
  const [tab, setTab] = useState<DrawerTab>("profile");
  const [emp, setEmp] = useState<api.ExtendedEmployeeDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<api.DrawerConfirmKind | null>(null);
  const [prof, setProf] = useState(INIT_PROF);
  const [data, setData] = useState<api.DrawerData>(api.INIT_DRAWER_DATA);
  const [addRoomId, setAddRoomId] = useState("");
  const [pf, setPf] = useState(INIT_PF);
  const [rf, setRf] = useState(INIT_RF);
  useEscapeClose(open && !confirm, onClose);
  useEffect(() => {
    if (!open || !orgId || !employeeId) return;
    let dead = false;
    setLoading(true);
    setEmp(null);
    setData(api.INIT_DRAWER_DATA);
    setPf((s) => ({ ...s, secret: null, copied: false }));
    setRf(INIT_RF);
    void getEmployee(orgId, employeeId)
      .then((d) => {
        if (dead) return;
        const x = d as api.ExtendedEmployeeDetail;
        setEmp(x);
        setProf(api.profileFromEmployee(x));
      })
      .catch((err) => {
        if (!dead) pushToast({ tone: "error", title: errorText(err, "Could not load agent.") });
      })
      .finally(() => {
        if (!dead) setLoading(false);
      });
    return () => {
      dead = true;
    };
  }, [open, orgId, employeeId, pushToast]);

  const loadSec = useCallback(
    async (s: api.DrawerSection) => {
      if (!orgId || !employeeId) return;
      const patch = await api.fetchDrawerSection(orgId, employeeId, s, rooms);
      setData((d) => ({
        ...d,
        ...patch,
        off: patch.offKey ? { ...d.off, [patch.offKey]: Boolean(patch.offVal) } : d.off,
      }));
      if (s === "runner" && patch.runner)
        setRf((f) => api.mergeRunnerForm(f, patch.runner!, BYOK_PRESETS));
    },
    [orgId, employeeId, rooms],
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
  const availOpts: Array<readonly [string, string]> = [
    ["", "Choose a room…"],
    ...rooms
      .filter((r) => !(data.roomIds ?? []).includes(r.id))
      .map((r) => [r.id, `#${r.name}`] as const),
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
      pushToast({ tone: "error", title: errorText(err, "Action failed.") });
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
        await loadSec(sec);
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
      setEmp((s) => ({ ...(s ?? u), ...u }));
      onUpdated?.();
    }, "Agent profile saved");
  };
  const addPush = (e: FormEvent) => {
    e.preventDefault();
    if (!pf.url.trim()) return;
    act(
      async () => {
        const c = await api.createAgentPushTarget(orgId, employeeId, {
          kind: pf.kind,
          url: pf.url.trim(),
        });
        setPf((s) => ({ ...s, url: "", secret: c.signing_secret, copied: false }));
      },
      "push",
      "Push target added",
    );
  };
  const saveRunner = (e: FormEvent) => {
    e.preventDefault();
    if (!rf.model.trim() || (!data.runner && !rf.apiKey.trim()))
      return pushToast({ tone: "error", title: "Model and API key are required." });
    void run(async () => {
      const saved = await api.upsertAgentRunner(orgId, employeeId, api.buildRunnerPatch(rf));
      setData((d) => ({ ...d, runner: saved }));
      setRf((f) => ({ ...f, apiKey: "" }));
      onUpdated?.();
    }, "Runner configuration saved");
  };
  const execConfirm = async () => {
    if (!confirm) return;
    const c = confirm;
    await run(
      async () => {
        await api.runDrawerConfirmAction(orgId, employeeId, c);
        if (c.kind === "suspend") {
          setEmp((s) => (s ? { ...s, status: "suspended" } : s));
          onUpdated?.();
        } else if (c.kind === "delete") {
          onDeleted?.(employeeId);
          onClose();
        } else if (c.kind === "revoke") await loadSec("tokens");
        else setData((d) => ({ ...d, runner: null }));
      },
      api.confirmResultMessage(c, displayName),
      c.kind === "suspend" ? "warning" : "info",
    );
    setConfirm(null);
  };
  const copySecret = () => {
    if (pf.secret && navigator.clipboard?.writeText)
      void navigator.clipboard
        .writeText(pf.secret)
        .then(() => setPf((s) => ({ ...s, copied: true })))
        .catch(() => undefined);
  };
  const pickPreset = (id: string) => {
    const x = BYOK_PRESETS.find((b) => b.id === id);
    setRf((f) => ({
      ...f,
      preset: id,
      provider: x?.provider ?? f.provider,
      baseUrl: x?.baseUrl ?? "",
      model: f.model || x?.defaultModel || "",
    }));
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
  const off = DRAWER_OFF[tab];
  const targets = data.targets ?? [];
  const tokens = data.tokens ?? [];
  const offBanner =
    off && data.off[tab] ? (
      <AlertBanner tone="info" title={off[0]}>
        {off[1]}
      </AlertBanner>
    ) : null;
  let panel: ReactNode = loading && !emp ? <p className={C.muted}>Loading agent…</p> : offBanner;

  if (!panel && tab === "profile") {
    const dl = `Description (${prof.description.length}/500)`;
    const pl = `System prompt (${prof.systemPrompt.length}/8000)`;
    panel = (
      <form onSubmit={saveProfile} className="space-y-4">
        <AgentInput required {...pfBind("name", "Display name")} />
        <AgentSelect opts={MOD_OPTS} {...pfBind("moderation", "Moderation mode")} />
        <AgentArea rows={2} max={500} {...pfBind("description", dl)} />
        <AgentArea rows={4} max={8000} {...pfBind("systemPrompt", pl)} />
        <div className="flex justify-end">
          <button type="submit" disabled={busy} className={C.btnPri}>
            {busy ? "Saving…" : "Save changes"}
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
    const addRm = () =>
      act(
        async () => {
          await addRoomMember(orgId, addRoomId, employeeId);
          setAddRoomId("");
        },
        "rooms",
        "Added to room",
      );
    const rmRm = (rid: string) =>
      act(
        () => api.removeAgentFromRoom(orgId, rid, employeeId),
        "rooms",
        "Removed from room",
        "info",
      );
    panel = (
      <div className="space-y-3">
        {availOpts.length > 1 && (
          <div className="flex gap-2">
            <AgentSelect
              aria="Select room to add"
              value={addRoomId}
              onVal={setAddRoomId}
              opts={availOpts}
              cls={`${C.field} mt-0 flex-1`}
            />
            <button
              type="button"
              disabled={!addRoomId || busy}
              onClick={addRm}
              className={C.btnPri}
            >
              <Plus className="h-3.5 w-3.5" /> Add
            </button>
          </div>
        )}
        {data.roomIds === null ? (
          <p className={C.muted}>Checking room memberships…</p>
        ) : data.roomIds.length === 0 ? (
          <p className={C.empty}>Not assigned to any rooms yet.</p>
        ) : (
          data.roomIds.map((rid) => (
            <div key={rid} className={C.row}>
              <span className="font-mono text-[var(--k-text)]">
                #{rooms.find((r) => r.id === rid)?.name ?? rid}
              </span>
              <button type="button" disabled={busy} onClick={() => rmRm(rid)} className={C.btnDng}>
                Remove
              </button>
            </div>
          ))
        )}
      </div>
    );
  } else if (!panel && tab === "push") {
    const rmPush = (tid: string) =>
      act(() => api.deleteAgentPushTarget(orgId, employeeId, tid), "push");
    panel = (
      <div className="space-y-3">
        <form onSubmit={addPush} className={C.box}>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <AgentSelect
              aria="Target kind"
              value={pf.kind}
              onVal={(v) => setPf({ ...pf, kind: v as api.PushTargetKind })}
              opts={PUSH_OPTS}
              cls={`${C.field} mt-0`}
            />
            <input
              type="url"
              required
              placeholder="https://agent.example/hook"
              value={pf.url}
              onChange={(e) => setPf({ ...pf, url: e.target.value })}
              className={`${C.field} mt-0 sm:col-span-2`}
            />
          </div>
          <button type="submit" disabled={busy} className={C.btnPri}>
            Add push target
          </button>
        </form>
        {pf.secret && (
          <AlertBanner tone="warning" title="Copy signing secret now (shown once)">
            <div className="mt-1 flex items-center gap-2">
              <code className="min-w-0 flex-1 font-mono text-[11px] break-all">{pf.secret}</code>
              <button type="button" onClick={copySecret} className={C.copyBtn}>
                {pf.copied ? "Copied" : "Copy"}
              </button>
            </div>
          </AlertBanner>
        )}
        {targets.length === 0 ? (
          <p className={C.muted}>No push targets configured.</p>
        ) : (
          targets.map((t) => (
            <div key={t.id} className={C.row}>
              <div className="min-w-0">
                <div className="font-semibold text-[var(--k-text)]">{t.kind}</div>
                <div className="truncate font-mono text-[11px] text-[var(--k-text-muted)]">
                  {t.url}
                </div>
              </div>
              <button
                type="button"
                aria-label={`Delete ${t.url}`}
                onClick={() => rmPush(t.id)}
                className={C.delIcon}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))
        )}
      </div>
    );
  } else if (!panel && tab === "email") {
    panel = (
      <div className={`${C.box} p-4`}>
        <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--k-text)]">
          <Mail className="h-4 w-4 text-[var(--k-accent)]" /> Email-to-Room
        </div>
        {emp?.verified_email ? (
          <div className="text-[13px]">
            <div className="text-[var(--k-text-muted)]">Verified sender address</div>
            <div className="font-mono font-medium text-[var(--k-text)]">{emp.verified_email}</div>
          </div>
        ) : (
          <p className={`m-0 leading-relaxed ${C.muted}`}>{EMAIL_NOTE}</p>
        )}
      </div>
    );
  } else if (!panel && tab === "runner") {
    panel = (
      <form onSubmit={saveRunner} className="space-y-3">
        {data.runner && (
          <div className={`${C.box} text-[12px]`}>
            Active runner: <b>{data.runner.provider}</b> / <code>{data.runner.model}</code> (key{" "}
            {data.runner.api_key_hint})
          </div>
        )}
        <AgentSelect
          id="dr-preset"
          label="Provider preset"
          value={rf.preset}
          onVal={pickPreset}
          opts={PRESET_OPTS}
        />
        <ByokFields
          prefix="dr"
          {...rf}
          keyLabel={data.runner ? "Replace API key (optional)" : "API key"}
          keyNote={KEY_NOTE}
          onChange={onRf}
        />
        <div className="flex flex-wrap justify-between gap-2 pt-1">
          {data.runner && (
            <button type="button" onClick={ask("runner")} className={C.btnDng}>
              Remove runner
            </button>
          )}
          <button type="submit" disabled={busy} className={`${C.btnPri} ml-auto`}>
            {busy ? "Saving…" : "Save runner"}
          </button>
        </div>
      </form>
    );
  } else if (!panel && tab === "tokens") {
    panel =
      tokens.length === 0 ? (
        <p className={C.muted}>No active tokens for this agent.</p>
      ) : (
        <div className="space-y-2.5">
          {tokens.map((tk) => (
            <div key={tk.id} className={C.row}>
              <div className="min-w-0 space-y-1">
                <div className="font-semibold text-[var(--k-text)]">{tk.name}</div>
                <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                  {tk.token_prefix}…
                </div>
                <div className="flex flex-wrap gap-1">
                  {tk.scopes.map((s) => (
                    <Badge key={s} tone="neutral">
                      {s}
                    </Badge>
                  ))}
                </div>
              </div>
              <button type="button" onClick={() => revokeTk(tk)} className={C.btnDng}>
                Revoke
              </button>
            </div>
          ))}
        </div>
      );
  } else if (!panel) {
    panel = (
      <div className="space-y-3">
        <div className={C.warnCard}>
          <div className="text-[13.5px] font-semibold text-[var(--k-warning)]">
            Pause / Suspend agent
          </div>
          <p className="mt-1 text-[12px] text-[var(--k-text-secondary)]">
            Blocks active sessions until reinstated.
          </p>
          <button type="button" onClick={ask("suspend")} className={C.btnWarn}>
            <ShieldAlert className="h-3.5 w-3.5" /> Suspend agent
          </button>
        </div>
        <div className={C.dngCard}>
          <div className="text-[13.5px] font-semibold text-[var(--k-danger)]">Delete agent</div>
          <p className="mt-1 text-[12px] text-[var(--k-text-secondary)]">
            Permanently removes this agent seat from the workspace.
          </p>
          <button type="button" onClick={ask("delete")} className={C.btnDngSolid}>
            <Trash2 className="h-3.5 w-3.5" /> Delete agent
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="agent-detail-drawer"
      role="dialog"
      aria-modal="true"
      aria-label={`Manage ${displayName}`}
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
                <Badge tone="neutral">{agentKind}</Badge>
              </div>
              <div className="truncate font-mono text-[11px] text-[var(--k-text-muted)]">
                {employeeId} · {statusStr}
              </div>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close agent drawer"
            onClick={onClose}
            className={C.close}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div role="tablist" aria-label="Agent settings sections" className={C.tbar}>
          {DRAWER_TABS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={id === tab}
              data-testid={`drawer-tab-${id}`}
              onClick={() => setTab(id)}
              className={id === tab ? C.tabOn : C.tabOff}
            >
              {label}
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
        {...api.getDrawerConfirmCopy(confirm, displayName)}
      />
    </div>
  );
}
