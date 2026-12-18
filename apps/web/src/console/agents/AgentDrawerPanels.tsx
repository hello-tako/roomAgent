import { AlertBanner } from "@ai-company/ui/AlertBanner";
import { AlertTriangle, Mail, Plus, ShieldAlert, Sparkles, Trash2 } from "lucide-react";
import type { FormEvent } from "react";
import type * as api from "../../api/agents";
import type { PushSignatureFormat, PushTargetKindV11 } from "../../api/v11";
import { CatalogAgentIcon } from "../../shared/agent-logos";
import type { Locale } from "../../shared/i18n";
import { Badge } from "../../shared/ui";
import * as cat from "./agent-catalog";
import { AGENT_UI as C } from "./agent-catalog";
import { AgentSelect, ByokFields, toneBoxStyle, WakeBadge } from "./agent-primitives";
import {
  deleteTargetAria,
  drawerText,
  pushKindLabel,
  sigFormatBadgeLabel,
  type DrawerCopyKey,
} from "./drawer-copy";

const URL_INPUT_CLS =
  "w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[16px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] md:text-[13px]";

export interface PushFormState {
  kind: PushTargetKindV11;
  url: string;
  signatureFormat: PushSignatureFormat;
  secret: string | null;
  copied: boolean;
}

const d = (locale: Locale, k: DrawerCopyKey) => drawerText(locale, k);

export function DrawerRoomsPanel(p: {
  locale: Locale;
  rooms: Array<{ id: string; name: string }>;
  roomIds: string[] | null;
  addRoomId: string;
  busy: boolean;
  onSelectRoom: (id: string) => void;
  onAdd: () => void;
  onRequestRemove: (roomId: string, roomName: string) => void;
}) {
  const { locale, rooms, roomIds, addRoomId, busy, onSelectRoom, onAdd, onRequestRemove } = p;
  const availOpts: Array<readonly [string, string]> = [
    ["", d(locale, "chooseRoom")],
    ...rooms
      .filter((r) => !(roomIds ?? []).includes(r.id))
      .map((r) => [r.id, `#${r.name}`] as const),
  ];
  return (
    <div className="space-y-3">
      {availOpts.length > 1 && (
        <div className="flex gap-2">
          <AgentSelect
            aria={d(locale, "selectRoomAria")}
            value={addRoomId}
            onVal={onSelectRoom}
            opts={availOpts}
            cls={`${C.field} mt-0 flex-1`}
          />
          <button type="button" disabled={!addRoomId || busy} onClick={onAdd} className={C.btnPri}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /> {d(locale, "add")}
          </button>
        </div>
      )}
      {roomIds === null ? (
        <p className={C.muted}>{d(locale, "checkingRooms")}</p>
      ) : roomIds.length === 0 ? (
        <p className={C.empty}>{d(locale, "noRooms")}</p>
      ) : (
        roomIds.map((rid) => {
          const roomName = rooms.find((r) => r.id === rid)?.name ?? rid;
          return (
            <div key={rid} className={C.row}>
              <span className="font-mono text-[var(--k-text)]">#{roomName}</span>
              <button
                type="button"
                disabled={busy}
                data-testid={`drawer-remove-room-${rid}`}
                onClick={() => onRequestRemove(rid, roomName)}
                className={C.btnDng}
              >
                {d(locale, "remove")}
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}

export function DrawerPushPanel(p: {
  locale: Locale;
  pf: PushFormState;
  targets: api.AgentPushTarget[];
  busy: boolean;
  onChange: (next: PushFormState) => void;
  onSubmit: (e: FormEvent) => void;
  onCopySecret: () => void;
  onRequestDelete: (targetId: string) => void;
}) {
  const { locale, pf, targets, busy, onChange, onSubmit, onCopySecret, onRequestDelete } = p;
  const pushOpts: Array<readonly [string, string]> = [
    ["webhook", d(locale, "pushWebhook")],
    ["standard_webhooks", d(locale, "pushStandardWebhooks")],
    ["mcp_event", d(locale, "pushMcpEvent")],
    ["a2a_push", d(locale, "pushA2a")],
    ["bot_api", d(locale, "pushBotApi")],
  ];
  const sigOpts: Array<readonly [string, string]> = [
    ["kumiro_v1", d(locale, "sigKumiroV1")],
    ["standard_webhooks", d(locale, "sigStandardWebhooks")],
  ];
  const isLockedStd = pf.kind === "standard_webhooks" || pf.kind === "mcp_event";
  const effectiveSigFormat: PushSignatureFormat = isLockedStd
    ? "standard_webhooks"
    : pf.signatureFormat;
  return (
    <div className="space-y-3">
      <form onSubmit={onSubmit} className={C.box}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <AgentSelect
            aria={d(locale, "targetKindAria")}
            value={pf.kind}
            onVal={(v) => {
              const nextKind = v as PushTargetKindV11;
              const nextLocked = nextKind === "standard_webhooks" || nextKind === "mcp_event";
              onChange({
                ...pf,
                kind: nextKind,
                signatureFormat: nextLocked ? "standard_webhooks" : "kumiro_v1",
              });
            }}
            opts={pushOpts}
            cls={`${C.field} mt-0`}
          />
          <div className="sm:col-span-2">
            <label htmlFor="dr-push-url" className="sr-only">
              {d(locale, "pushUrlLabel")}
            </label>
            <input
              id="dr-push-url"
              type="url"
              required
              placeholder="https://agent.example/hook"
              value={pf.url}
              onChange={(e) => onChange({ ...pf, url: e.target.value })}
              className={URL_INPUT_CLS}
            />
          </div>
        </div>
        <div>
          <label htmlFor="dr-push-sig-format" className={C.label}>
            {d(locale, "sigFormatLabel")}
          </label>
          <select
            id="dr-push-sig-format"
            disabled={isLockedStd || busy}
            value={effectiveSigFormat}
            onChange={(e) => {
              if (!isLockedStd)
                onChange({ ...pf, signatureFormat: e.target.value as PushSignatureFormat });
            }}
            className={`${C.field} disabled:cursor-not-allowed disabled:opacity-60`}
          >
            {sigOpts.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" disabled={busy} className={C.btnPri}>
          {d(locale, "addPushTarget")}
        </button>
      </form>
      {pf.secret && (
        <AlertBanner tone="warning" title={d(locale, "copySecretTitle")}>
          <div className="mt-1 flex items-center gap-2">
            <code className="min-w-0 flex-1 font-mono text-[11px] break-all">{pf.secret}</code>
            <button type="button" onClick={onCopySecret} className={C.copyBtn}>
              {pf.copied ? d(locale, "copied") : d(locale, "copy")}
            </button>
          </div>
        </AlertBanner>
      )}
      {targets.length === 0 ? (
        <p className={C.muted}>{d(locale, "noPushTargets")}</p>
      ) : (
        targets.map((t) => (
          <div key={t.id} className={C.row}>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 font-semibold text-[var(--k-text)]">
                <span>{pushKindLabel(locale, t.kind)}</span>
                <Badge tone="neutral">
                  {sigFormatBadgeLabel(locale, t.kind, t.signature_format)}
                </Badge>
              </div>
              <div className="truncate font-mono text-[11px] text-[var(--k-text-muted)]">
                {t.url}
              </div>
            </div>
            <button
              type="button"
              disabled={busy}
              data-testid={`drawer-delete-push-${t.id}`}
              aria-label={deleteTargetAria(locale, t.url)}
              onClick={() => onRequestDelete(t.id)}
              className={C.delIcon}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        ))
      )}
    </div>
  );
}

export function DrawerEmailPanel({
  locale,
  verifiedEmail,
}: {
  locale: Locale;
  verifiedEmail?: string | null;
}) {
  return (
    <div className={`${C.box} p-4`}>
      <div className="flex items-center gap-2 text-[13.5px] font-semibold text-[var(--k-text)]">
        <Mail className="h-4 w-4 text-[var(--k-accent)]" aria-hidden="true" />{" "}
        {d(locale, "emailTitle")}
      </div>
      {verifiedEmail ? (
        <div className="text-[13px]">
          <div className="text-[var(--k-text-muted)]">{d(locale, "verifiedSender")}</div>
          <div className="font-mono font-medium text-[var(--k-text)]">{verifiedEmail}</div>
        </div>
      ) : (
        <p className={`m-0 leading-relaxed ${C.muted}`}>{d(locale, "emailNote")}</p>
      )}
    </div>
  );
}

export function DrawerTokensPanel({
  locale,
  tokens,
  onRevoke,
}: {
  locale: Locale;
  tokens: api.GatewayTokenRecord[];
  onRevoke: (token: api.GatewayTokenRecord) => void;
}) {
  if (tokens.length === 0) return <p className={C.muted}>{d(locale, "noTokens")}</p>;
  return (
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
          <button type="button" onClick={() => onRevoke(tk)} className={C.btnDng}>
            {d(locale, "revoke")}
          </button>
        </div>
      ))}
    </div>
  );
}

export function DrawerDangerPanel({
  locale,
  onSuspend,
  onDelete,
}: {
  locale: Locale;
  onSuspend: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="space-y-3">
      <div className={C.warnCard}>
        <div className="text-[13.5px] font-semibold text-[var(--k-warning)]">
          {d(locale, "suspendTitle")}
        </div>
        <p className="mt-1 text-[12px] text-[var(--k-text-secondary)]">
          {d(locale, "suspendBody")}
        </p>
        <button type="button" onClick={onSuspend} className={C.btnWarn}>
          <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" /> {d(locale, "suspendBtn")}
        </button>
      </div>
      <div className={C.dngCard}>
        <div className="text-[13.5px] font-semibold text-[var(--k-danger)]">
          {d(locale, "deleteTitle")}
        </div>
        <p className="mt-1 text-[12px] text-[var(--k-text-secondary)]">{d(locale, "deleteBody")}</p>
        <button type="button" onClick={onDelete} className={C.btnDngSolid}>
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> {d(locale, "deleteBtn")}
        </button>
      </div>
    </div>
  );
}

export function DrawerRunnerPanel(p: {
  locale: Locale;
  runner: api.HostedRunnerConfig | null | undefined;
  rf: api.RunnerFormState;
  presetOpts: ReadonlyArray<readonly [string, string]>;
  busy: boolean;
  onPickPreset: (id: string) => void;
  onRfChange: (k: "baseUrl" | "model" | "apiKey" | "budgetUsd", v: string) => void;
  onRemove: () => void;
  onSubmit: (e: FormEvent) => void;
}) {
  const { locale, runner, rf, presetOpts, busy, onPickPreset, onRfChange, onRemove, onSubmit } = p;
  return (
    <form onSubmit={onSubmit} className="space-y-3">
      {runner && (
        <div className={`${C.box} text-[12px]`}>
          {d(locale, "activeRunner")}: <b>{runner.provider}</b> / <code>{runner.model}</code> (
          {d(locale, "keyWord")} {runner.api_key_hint})
        </div>
      )}
      <AgentSelect
        id="dr-preset"
        label={d(locale, "providerPreset")}
        value={rf.preset}
        onVal={onPickPreset}
        opts={presetOpts}
      />
      <ByokFields
        prefix="dr"
        {...rf}
        keyLabel={runner ? d(locale, "replaceApiKey") : d(locale, "apiKey")}
        keyNote={d(locale, "keyNote")}
        onChange={onRfChange}
      />
      <div className="flex flex-wrap justify-between gap-2 pt-1">
        {runner && (
          <button type="button" onClick={onRemove} className={C.btnDng}>
            {d(locale, "removeRunner")}
          </button>
        )}
        <button type="submit" disabled={busy} className={`${C.btnPri} ml-auto`}>
          {busy ? d(locale, "saving") : d(locale, "saveRunner")}
        </button>
      </div>
    </form>
  );
}

export function ConnectAgentCard(p: {
  entry: cat.AgentCatalogEntry;
  featured?: boolean;
  locale: Locale;
  harkMode: cat.HarkModeId;
  connStatus?: string;
  onSelect: (id: string) => void;
  onHark: (m: cat.HarkModeId) => void;
}) {
  const { entry, featured, locale, harkMode, connStatus, onSelect, onHark } = p;
  const ms = entry.modes?.find((m) => m.id === harkMode) ?? entry.modes?.[0];
  const L = (k: keyof typeof cat.CONNECT_COPY) => cat.pick(cat.CONNECT_COPY[k], locale);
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
              {connStatus === "connected" && <Badge tone="success">{L("connected")}</Badge>}
              {connStatus === "waiting" && <Badge tone="cyan">{L("waitingShort")}</Badge>}
              {featured && connStatus !== "connected" && (
                <Badge tone="accent">
                  <Sparkles className="h-2.5 w-2.5" aria-hidden="true" />
                  {L("featured")}
                </Badge>
              )}
              {entry.showTelegramWarning && (
                <Badge tone="warning">
                  <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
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
              {cat.pick(entry.summary, locale)}
            </span>
          </span>
        </span>
        <span className="block w-full space-y-1.5">
          <WakeBadge tone={ms?.wakeTone ?? entry.wakeTone}>
            {cat.pick(ms?.wakeBadge ?? entry.wakeBadge, locale)}
          </WakeBadge>
          <span className="block truncate font-mono text-[10.5px] text-[var(--k-text-muted)]">
            {cat.pick((ms?.primaryMethod ?? entry.primaryMethod).label, locale)}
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
