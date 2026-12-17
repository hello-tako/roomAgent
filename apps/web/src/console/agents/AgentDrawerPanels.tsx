import { AlertBanner } from "@ai-company/ui/AlertBanner";
import { Mail, Plus, ShieldAlert, Trash2 } from "lucide-react";
import type { FormEvent } from "react";
import type * as api from "../../api/agents";
import type { PushSignatureFormat, PushTargetKindV11 } from "../../api/v11";
import type { Locale } from "../../shared/i18n";
import { Badge } from "../../shared/ui";
import { AGENT_UI as C } from "./agent-catalog";
import { AgentSelect } from "./agent-primitives";
import { deleteTargetAria, drawerText, pushKindLabel, type DrawerCopyKey } from "./drawer-copy";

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
            <Plus className="h-3.5 w-3.5" /> {d(locale, "add")}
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
  return (
    <div className="space-y-3">
      <form onSubmit={onSubmit} className={C.box}>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <AgentSelect
            aria={d(locale, "targetKindAria")}
            value={pf.kind}
            onVal={(v) => {
              const nextKind = v as PushTargetKindV11;
              onChange({
                ...pf,
                kind: nextKind,
                ...(nextKind === "standard_webhooks" || nextKind === "mcp_event"
                  ? { signatureFormat: "standard_webhooks" }
                  : {}),
              });
            }}
            opts={pushOpts}
            cls={`${C.field} mt-0`}
          />
          <input
            type="url"
            required
            placeholder="https://agent.example/hook"
            value={pf.url}
            onChange={(e) => onChange({ ...pf, url: e.target.value })}
            className={`${C.field} mt-0 sm:col-span-2`}
          />
        </div>
        <AgentSelect
          id="dr-push-sig-format"
          label={d(locale, "sigFormatLabel")}
          aria={d(locale, "sigFormatAria")}
          value={pf.signatureFormat}
          onVal={(v) => onChange({ ...pf, signatureFormat: v as PushSignatureFormat })}
          opts={sigOpts}
        />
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
                {"signature_format" in t &&
                  typeof (t as { signature_format?: unknown }).signature_format === "string" && (
                    <Badge tone="neutral">
                      {(t as { signature_format: string }).signature_format}
                    </Badge>
                  )}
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
              <Trash2 className="h-3.5 w-3.5" />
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
        <Mail className="h-4 w-4 text-[var(--k-accent)]" /> {d(locale, "emailTitle")}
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
          <ShieldAlert className="h-3.5 w-3.5" /> {d(locale, "suspendBtn")}
        </button>
      </div>
      <div className={C.dngCard}>
        <div className="text-[13.5px] font-semibold text-[var(--k-danger)]">
          {d(locale, "deleteTitle")}
        </div>
        <p className="mt-1 text-[12px] text-[var(--k-text-secondary)]">{d(locale, "deleteBody")}</p>
        <button type="button" onClick={onDelete} className={C.btnDngSolid}>
          <Trash2 className="h-3.5 w-3.5" /> {d(locale, "deleteBtn")}
        </button>
      </div>
    </div>
  );
}
