import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Flame,
  Inbox,
  KeyRound,
  Mail,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  TreePine,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { api, ApiError, bool, humanize, isRow, str, type Row } from "./api";
import type { AdminPanelClient } from "./views";

export interface StatusComponentItem {
  slug: string;
  name: string;
  status: string;
}

export interface IncidentItem {
  id: string;
  title: string;
  severity: string;
  status: string;
  updated_at: string;
}

export interface EmailOutboxItem {
  id: string;
  recipient_hash: string;
  template: string;
  status: string;
  attempts: number;
  updated_at: string;
}

export interface StatusOutboxSnapshot {
  overall: string;
  components: StatusComponentItem[];
  incidents: IncidentItem[];
  outbox: EmailOutboxItem[];
}

export interface DlqEntryItem {
  id: string;
  queue: string;
  error_code: string;
  attempts: number;
  payload_digest: string;
  created_at: string;
}

export interface NoisyNeighborItem {
  org_id: string;
  rpm: number | null;
  do_busy_count: number | null;
  error_rate_pct: number | null;
  queue_share_pct: number | null;
  throttled: boolean;
  throttle_rpm_cap: number | null;
}

export interface MerkleVerifyResult {
  org_id: string;
  verified: boolean;
  hash_chain_valid: boolean;
  merkle_root: string;
  tree_size: number;
  consistency_proof_nodes: number;
  verified_at: string;
}

export interface BreakGlassRecord {
  id: string;
  target_org_id: string;
  scope: string;
  justification: string;
  requester_hash: string;
  countersigner_hash: string | null;
  status: "pending_countersign" | "active" | "expired" | "revoked";
  expires_at: string;
  customer_audit_receipt_id: string | null;
}

export type ControlPlaneTab = "all" | "status" | "dlq" | "noisy" | "merkle" | "breakglass";

type LoadState<T> =
  | { kind: "loading" }
  | { kind: "disabled" }
  | { kind: "denied" }
  | { kind: "unavailable" }
  | { kind: "ready"; data: T };

type NoticeBanner = { tone: "ok" | "error"; text: string } | null;

const MAX_DLQ_BATCH = 25;
const BREAK_GLASS_MIN_JUSTIFICATION = 12;

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function optNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function listRows(root: Row, keys: string[]): Row[] {
  for (const key of keys) {
    const val = root[key];
    if (Array.isArray(val)) return val.filter(isRow);
  }
  return [];
}

export function normalizeStatusOutbox(raw: unknown): StatusOutboxSnapshot {
  const root = isRow(raw) ? raw : {};
  const components = listRows(root, ["components", "services"]).map((r, idx) => ({
    slug: str(r, "slug") || `comp_${idx}`,
    name: str(r, "name") || str(r, "slug") || "Component",
    status: str(r, "status") || "operational",
  }));
  const incidents = listRows(root, ["incidents"]).map((r, idx) => ({
    id: str(r, "id") || `inc_${idx}`,
    title: str(r, "title") || "Platform Incident",
    severity: str(r, "severity") || "minor",
    status: str(r, "status") || "monitoring",
    updated_at: str(r, "updated_at") || str(r, "created_at"),
  }));
  const outbox = listRows(root, ["outbox", "email_outbox", "emails"]).map((r, idx) => ({
    id: str(r, "id") || `mail_${idx}`,
    recipient_hash: str(r, "recipient_hash") || str(r, "to_hash") || "sha256:redacted",
    template: str(r, "template") || "notification",
    status: str(r, "status") || "queued",
    attempts: num(r.attempts, 1),
    updated_at: str(r, "updated_at") || str(r, "created_at"),
  }));
  return {
    overall: str(root, "overall") || "operational",
    components,
    incidents,
    outbox,
  };
}

export function normalizeDlqEntries(raw: unknown): DlqEntryItem[] {
  const root = isRow(raw) ? raw : {};
  return listRows(root, ["items", "messages", "dlq"]).map((r, idx) => ({
    id: str(r, "id") || `dlq_${idx}`,
    queue: str(r, "queue") || "webhooks",
    error_code: str(r, "error_code") || "DELIVERY_TIMEOUT",
    attempts: num(r.attempts, 1),
    payload_digest: str(r, "payload_digest") || str(r, "sha256") || "sha256:unknown",
    created_at: str(r, "created_at"),
  }));
}

export function normalizeNoisyNeighbors(raw: unknown): NoisyNeighborItem[] {
  const root = isRow(raw) ? raw : {};
  return listRows(root, ["tenants", "top_tenants", "items", "neighbors"]).map((r, idx) => ({
    org_id: str(r, "org_id") || str(r, "id") || `org_${idx}`,
    rpm: optNum(r.rpm),
    do_busy_count: optNum(r.do_busy_count),
    error_rate_pct: optNum(r.error_rate_pct),
    queue_share_pct: optNum(r.queue_share_pct),
    throttled: bool(r.throttled) ?? false,
    throttle_rpm_cap: optNum(r.throttle_rpm_cap),
  }));
}

export function normalizeMerkleVerify(raw: unknown, fallbackOrgId: string): MerkleVerifyResult {
  const root = isRow(raw) ? raw : {};
  const verified = bool(root.verified) ?? bool(root.valid) ?? false;
  const hashChainValid = bool(root.hash_chain_valid) ?? verified;
  return {
    org_id: str(root, "org_id") || fallbackOrgId,
    verified,
    hash_chain_valid: hashChainValid,
    merkle_root: str(root, "merkle_root") || str(root, "root_hash") || "sha256:empty",
    tree_size: num(root.tree_size, 0),
    consistency_proof_nodes: num(root.consistency_proof_nodes, 0),
    verified_at: str(root, "verified_at") || new Date().toISOString(),
  };
}

export function normalizeBreakGlassList(raw: unknown): BreakGlassRecord[] {
  const root = isRow(raw) ? raw : {};
  return listRows(root, ["requests", "items", "sessions"]).map((r, idx) => {
    const rawStatus = str(r, "status");
    const status: BreakGlassRecord["status"] =
      rawStatus === "active" || rawStatus === "expired" || rawStatus === "revoked"
        ? rawStatus
        : "pending_countersign";
    return {
      id: str(r, "id") || `bg_${idx}`,
      target_org_id: str(r, "target_org_id") || str(r, "org_id"),
      scope: str(r, "scope") || "audit.merkle_inspect",
      justification: str(r, "justification") || "Incident triage",
      requester_hash: str(r, "requester_hash") || "admin_hash_a",
      countersigner_hash: str(r, "countersigner_hash") || null,
      status,
      expires_at: str(r, "expires_at"),
      customer_audit_receipt_id: str(r, "customer_audit_receipt_id") || null,
    };
  });
}

export function formatRemainingTtl(expiresAt: string, nowMs: number): string {
  if (!expiresAt) return "--:--";
  const target = Date.parse(expiresAt);
  if (Number.isNaN(target)) return "--:--";
  const sec = Math.max(0, Math.floor((target - nowMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function classifyError(err: unknown, revoke?: () => void): "disabled" | "denied" | "unavailable" {
  if (err instanceof ApiError) {
    if (err.denied) {
      revoke?.();
      return "denied";
    }
    if (err.code === "FEATURE_DISABLED") {
      return "disabled";
    }
  }
  return "unavailable";
}

function describeMutationError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.code === "FEATURE_DISABLED") {
      return "Not enabled on this workspace (V9_DPOP_MERKLE_ADMIN2_ENABLED=0).";
    }
    if (err.status === 404 && err.code === "NOT_FOUND") {
      return err.serverMessage ?? "Organization was not found.";
    }
    if (err.serverMessage) return err.serverMessage;
  }
  return fallback;
}

function StatusPill({
  tone,
  label,
  noTranslate = false,
}: {
  tone: "ok" | "warn" | "danger" | "neutral";
  label: string;
  noTranslate?: boolean;
}) {
  return (
    <span
      translate={noTranslate ? "no" : undefined}
      className={`v2Pill v2Pill-${tone}${noTranslate ? " notranslate" : ""}`}
    >
      {label}
    </span>
  );
}

export function ControlPlaneV2({
  client = api,
  revoke,
  refreshKey = 0,
}: {
  client?: AdminPanelClient;
  revoke?: () => void;
  refreshKey?: number;
}) {
  const [activeTab, setActiveTab] = useState<ControlPlaneTab>("all");
  const [notice, setNotice] = useState<NoticeBanner>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 1. Status, Incidents & Email Outbox
  const [statusState, setStatusState] = useState<LoadState<StatusOutboxSnapshot>>({
    kind: "loading",
  });

  // 2. DLQ Inspector & Bulk Replay
  const [dlqState, setDlqState] = useState<LoadState<DlqEntryItem[]>>({ kind: "loading" });
  const [selectedDlqIds, setSelectedDlqIds] = useState<string[]>([]);

  // 3. Noisy-Neighbor Leaderboard & Surgical Throttle
  const [noisyState, setNoisyState] = useState<LoadState<NoisyNeighborItem[]>>({ kind: "loading" });
  const [throttleCap, setThrottleCap] = useState("60");
  const [throttleMinutes, setThrottleMinutes] = useState("15");

  // 4. RFC 9162 Merkle Audit Verifier
  const [merkleOrgId, setMerkleOrgId] = useState("");
  const [merkleState, setMerkleState] = useState<
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "disabled" }
    | { kind: "error"; message: string }
    | { kind: "ready"; data: MerkleVerifyResult }
  >({ kind: "idle" });

  // 5. Dual-Control Break-Glass
  const [bgState, setBgState] = useState<LoadState<BreakGlassRecord[]>>({ kind: "loading" });
  const [bgOrgId, setBgOrgId] = useState("");
  const [bgScope, setBgScope] = useState("audit.merkle_inspect");
  const [bgJustification, setBgJustification] = useState("");

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const loadAll = useCallback(
    async (options?: { signal?: AbortSignal; silent?: boolean }) => {
      const signal = options?.signal;
      if (!options?.silent) {
        setStatusState({ kind: "loading" });
        setDlqState({ kind: "loading" });
        setNoisyState({ kind: "loading" });
        setBgState({ kind: "loading" });
      }
      const isLive = () => mountedRef.current && !signal?.aborted;

      await Promise.all([
        client
          .get("v2/status-outbox", signal)
          .then((raw) => {
            if (isLive()) {
              setStatusState({ kind: "ready", data: normalizeStatusOutbox(raw) });
            }
          })
          .catch((err: unknown) => {
            if (isLive()) setStatusState({ kind: classifyError(err, revoke) });
          }),
        client
          .get("v2/dlq", signal)
          .then((raw) => {
            if (isLive()) {
              const items = normalizeDlqEntries(raw);
              setDlqState({ kind: "ready", data: items });
              setSelectedDlqIds(items.slice(0, 5).map((item) => item.id));
            }
          })
          .catch((err: unknown) => {
            if (isLive()) setDlqState({ kind: classifyError(err, revoke) });
          }),
        client
          .get("v2/noisy-neighbors", signal)
          .then((raw) => {
            if (isLive()) {
              setNoisyState({ kind: "ready", data: normalizeNoisyNeighbors(raw) });
            }
          })
          .catch((err: unknown) => {
            if (isLive()) setNoisyState({ kind: classifyError(err, revoke) });
          }),
        client
          .get("v2/break-glass", signal)
          .then((raw) => {
            if (isLive()) {
              setBgState({ kind: "ready", data: normalizeBreakGlassList(raw) });
            }
          })
          .catch((err: unknown) => {
            if (isLive()) setBgState({ kind: classifyError(err, revoke) });
          }),
      ]);
    },
    [client, revoke],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAll({ signal: controller.signal });
    return () => controller.abort();
  }, [loadAll, refreshKey]);

  const anyFlagDisabled =
    statusState.kind === "disabled" &&
    dlqState.kind === "disabled" &&
    noisyState.kind === "disabled" &&
    bgState.kind === "disabled";

  const handleBulkReplay = async () => {
    const batchIds = selectedDlqIds.slice(0, MAX_DLQ_BATCH);
    if (batchIds.length === 0 || busyKey) return;
    setBusyKey("dlq_replay");
    setNotice(null);
    try {
      const rawRes = await client.change(
        "v2/dlq/replay-batch",
        { item_ids: batchIds },
        crypto.randomUUID(),
      );
      if (!mountedRef.current) return;
      const resObj = isRow(rawRes) ? rawRes : {};
      const replayedCount =
        typeof resObj.replayed_count === "number"
          ? resObj.replayed_count
          : typeof resObj.replayed === "number"
            ? resObj.replayed
            : Array.isArray(resObj.replayed_ids)
              ? resObj.replayed_ids.length
              : batchIds.length;
      const skippedCount = Array.isArray(resObj.skipped)
        ? resObj.skipped.length
        : typeof resObj.skipped_count === "number"
          ? resObj.skipped_count
          : 0;
      const failedCount =
        typeof resObj.failed_count === "number"
          ? resObj.failed_count
          : typeof resObj.failed === "number"
            ? resObj.failed
            : skippedCount;
      setNotice({
        tone: failedCount > 0 && replayedCount === 0 ? "error" : "ok",
        text: `DLQ batch replay complete: ${replayedCount} replayed, ${failedCount} failed (of ${batchIds.length} requested).`,
      });
      await loadAll({ silent: true });
    } catch (err) {
      if (err instanceof ApiError && err.denied) revoke?.();
      else if (mountedRef.current) {
        setNotice({
          tone: "error",
          text: describeMutationError(err, "Could not dispatch DLQ bulk replay."),
        });
      }
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleSurgicalThrottle = async (orgId: string) => {
    if (busyKey) return;
    setBusyKey(`throttle_${orgId}`);
    setNotice(null);
    try {
      await client.change(
        `v2/tenants/${encodeURIComponent(orgId)}/throttle`,
        {
          rpm_cap: Math.max(5, Number(throttleCap) || 60),
          duration_minutes: Math.max(1, Number(throttleMinutes) || 15),
          reason: "noisy_neighbor_surgical_throttle",
        },
        crypto.randomUUID(),
      );
      if (!mountedRef.current) return;
      setNotice({
        tone: "ok",
        text: `Applied surgical throttle (${Math.max(5, Number(throttleCap) || 60)} RPM for ${Math.max(1, Number(throttleMinutes) || 15)}m) on ${orgId}.`,
      });
      await loadAll({ silent: true });
    } catch (err) {
      if (err instanceof ApiError && err.denied) revoke?.();
      else if (mountedRef.current) {
        setNotice({
          tone: "error",
          text: describeMutationError(err, `Could not throttle tenant ${orgId}.`),
        });
      }
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleMerkleVerify = async (e: FormEvent) => {
    e.preventDefault();
    const target = merkleOrgId.trim();
    if (!target || busyKey) return;
    setBusyKey("merkle_verify");
    setMerkleState({ kind: "loading" });
    try {
      const raw = await client.get(`v2/orgs/${encodeURIComponent(target)}/merkle-verify`);
      if (!mountedRef.current) return;
      setMerkleState({ kind: "ready", data: normalizeMerkleVerify(raw, target) });
    } catch (err) {
      if (!mountedRef.current) return;
      const status = classifyError(err, revoke);
      if (status === "disabled") {
        setMerkleState({ kind: "disabled" });
      } else if (status === "denied") {
        setMerkleState({ kind: "error", message: "Access denied (403)." });
      } else {
        setMerkleState({
          kind: "error",
          message:
            err instanceof ApiError && err.status === 404 && err.code === "NOT_FOUND"
              ? (err.serverMessage ?? "Organization was not found.")
              : err instanceof ApiError && err.serverMessage
                ? err.serverMessage
                : "Could not verify RFC 9162 Merkle audit chain.",
        });
      }
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleRequestBreakGlass = async (e: FormEvent) => {
    e.preventDefault();
    if (
      !bgOrgId.trim() ||
      bgJustification.trim().length < BREAK_GLASS_MIN_JUSTIFICATION ||
      busyKey
    ) {
      return;
    }
    setBusyKey("bg_request");
    setNotice(null);
    try {
      await client.change(
        "v2/break-glass/request",
        {
          target_org_id: bgOrgId.trim(),
          scope: bgScope,
          justification: bgJustification.trim(),
          ttl_minutes: 15,
        },
        crypto.randomUUID(),
      );
      if (!mountedRef.current) return;
      setBgOrgId("");
      setBgJustification("");
      setNotice({
        tone: "ok",
        text: "Break-Glass request created. A second independent Platform Admin must countersign within 15 minutes.",
      });
      await loadAll({ silent: true });
    } catch (err) {
      if (err instanceof ApiError && err.denied) revoke?.();
      else if (mountedRef.current) {
        setNotice({
          tone: "error",
          text: describeMutationError(err, "Could not submit Break-Glass request."),
        });
      }
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleCountersign = async (requestId: string) => {
    if (busyKey) return;
    setBusyKey(`bg_sign_${requestId}`);
    setNotice(null);
    try {
      await client.change(
        `v2/break-glass/${encodeURIComponent(requestId)}/countersign`,
        {},
        crypto.randomUUID(),
      );
      if (!mountedRef.current) return;
      setNotice({
        tone: "ok",
        text: `Countersigned Break-Glass ${requestId}. Session active (15m TTL) and transparent receipt recorded in customer audit ledger.`,
      });
      await loadAll({ silent: true });
    } catch (err) {
      if (err instanceof ApiError && err.denied && err.code !== "DUAL_CONTROL_VIOLATION") {
        revoke?.();
      } else if (mountedRef.current) {
        setNotice({
          tone: "error",
          text:
            err instanceof ApiError && err.code === "DUAL_CONTROL_VIOLATION"
              ? (err.serverMessage ?? err.message)
              : describeMutationError(err, "Could not countersign Break-Glass request."),
        });
      }
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const tabDefs: ReadonlyArray<{ id: ControlPlaneTab; label: string }> = useMemo(
    () => [
      { id: "all", label: "All 5 Panels" },
      { id: "status", label: "1. Status & Outbox" },
      { id: "dlq", label: "2. DLQ Replay" },
      { id: "noisy", label: "3. Noisy Neighbors" },
      { id: "merkle", label: "4. Merkle Audit" },
      { id: "breakglass", label: "5. Break-Glass" },
    ],
    [],
  );

  const show = (tab: Exclude<ControlPlaneTab, "all">) => activeTab === "all" || activeTab === tab;

  return (
    <div className="v2Stack">
      {/* Semantic Filter Group for Control Plane v2 Panels */}
      <div className="v2Tabs" role="group" aria-label="Filter Control Plane v2 panels">
        {tabDefs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            aria-pressed={activeTab === tab.id}
            className={activeTab === tab.id ? "v2Tab active" : "v2Tab"}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {notice && (
        <p
          role={notice.tone === "error" ? "alert" : "status"}
          className={notice.tone === "error" ? "notice noticeError" : "notice"}
        >
          {notice.tone === "error" ? <AlertTriangle size={16} /> : <CheckCircle2 size={16} />}
          {notice.text}
        </p>
      )}

      {anyFlagDisabled && (
        <div className="panel message" role="status" data-testid="admin-v2-disabled-banner">
          <ShieldAlert size={18} />
          <span>
            Control Plane v2 endpoints returned 404 — not enabled on this workspace (
            <code translate="no" className="notranslate">
              V9_DPOP_MERKLE_ADMIN2_ENABLED=0
            </code>
            ).
          </span>
        </div>
      )}

      {/* 1. Status, Incidents & Email Outbox */}
      {show("status") && (
        <section className="panel listPanel" aria-labelledby="v2-status-heading">
          <div className="panelHead">
            <div>
              <p className="eyebrow">PANEL 1 · PLATFORM HEALTH &amp; DELIVERY</p>
              <h2 id="v2-status-heading">Status, Incidents &amp; Email Outbox</h2>
            </div>
            {statusState.kind === "ready" ? (
              <StatusPill
                tone={statusState.data.overall === "operational" ? "ok" : "warn"}
                label={humanize(statusState.data.overall)}
              />
            ) : statusState.kind === "disabled" ? (
              <span className="softpill">Not enabled on this workspace</span>
            ) : null}
          </div>

          {statusState.kind === "loading" && (
            <p className="emptyText">Loading status &amp; outbox…</p>
          )}
          {statusState.kind === "disabled" && (
            <p className="emptyText">
              Not enabled on this workspace (
              <code translate="no" className="notranslate">
                /admin/v2/status-outbox
              </code>
              ).
            </p>
          )}
          {statusState.kind === "denied" && (
            <p role="alert" className="emptyText">
              Access denied (403) while loading status &amp; outbox.
            </p>
          )}
          {statusState.kind === "unavailable" && (
            <p role="alert" className="emptyText">
              Status &amp; outbox telemetry is temporarily unavailable.
            </p>
          )}
          {statusState.kind === "ready" && (
            <div className="v2Panel1Stack">
              <div>
                <p className="eyebrow">
                  <Activity size={13} /> COMPONENTS ({statusState.data.components.length})
                </p>
                <div className="v2ChipGrid">
                  {statusState.data.components.map((c) => (
                    <div key={c.slug} className="v2MiniCard">
                      <b>{c.name}</b>
                      <StatusPill
                        tone={c.status === "operational" ? "ok" : "warn"}
                        label={humanize(c.status)}
                      />
                    </div>
                  ))}
                </div>
              </div>

              {statusState.data.incidents.length > 0 && (
                <div>
                  <p className="eyebrow">
                    <AlertTriangle size={13} /> INCIDENTS ({statusState.data.incidents.length})
                  </p>
                  <div
                    className="tableWrap v2CompactTable"
                    tabIndex={0}
                    role="region"
                    aria-label="Incidents"
                  >
                    <table>
                      <thead>
                        <tr>
                          <th scope="col">Incident</th>
                          <th scope="col">Severity</th>
                          <th scope="col">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {statusState.data.incidents.map((inc) => (
                          <tr key={inc.id}>
                            <td>{inc.title}</td>
                            <td className="v2Num">{humanize(inc.severity)}</td>
                            <td className="v2Num">{humanize(inc.status)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div>
                <p className="eyebrow">
                  <Mail size={13} /> EMAIL OUTBOX ({statusState.data.outbox.length})
                </p>
                {statusState.data.outbox.length === 0 ? (
                  <p className="emptyText">No queued or failed email deliveries.</p>
                ) : (
                  <div
                    className="tableWrap v2CompactTable"
                    tabIndex={0}
                    role="region"
                    aria-label="Email outbox"
                  >
                    <table>
                      <thead>
                        <tr>
                          <th scope="col">Recipient Hash</th>
                          <th scope="col">Template</th>
                          <th scope="col">Status</th>
                          <th scope="col">Attempts</th>
                        </tr>
                      </thead>
                      <tbody>
                        {statusState.data.outbox.map((m) => (
                          <tr key={m.id}>
                            <td>
                              <code translate="no" className="notranslate">
                                {m.recipient_hash}
                              </code>
                            </td>
                            <td>
                              <code translate="no" className="notranslate">
                                {m.template}
                              </code>
                            </td>
                            <td>
                              <StatusPill
                                tone={
                                  m.status === "sent"
                                    ? "ok"
                                    : m.status === "failed"
                                      ? "danger"
                                      : "warn"
                                }
                                label={humanize(m.status)}
                              />
                            </td>
                            <td className="v2Num">{m.attempts}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* 2. DLQ Inspector & Throttled Bulk Replay */}
      {show("dlq") && (
        <section className="panel listPanel" aria-labelledby="v2-dlq-heading">
          <div className="panelHead">
            <div>
              <p className="eyebrow">PANEL 2 · DEAD-LETTER QUEUE RECOVERY</p>
              <h2 id="v2-dlq-heading">DLQ Inspector &amp; Bulk Replay</h2>
            </div>
            {dlqState.kind === "ready" ? (
              <span className="softpill">{dlqState.data.length} queued</span>
            ) : dlqState.kind === "disabled" ? (
              <span className="softpill">Not enabled on this workspace</span>
            ) : null}
          </div>

          {dlqState.kind === "loading" && <p className="emptyText">Loading DLQ messages…</p>}
          {dlqState.kind === "disabled" && (
            <p className="emptyText">
              Not enabled on this workspace (
              <code translate="no" className="notranslate">
                /admin/v2/dlq
              </code>
              ).
            </p>
          )}
          {dlqState.kind === "denied" && (
            <p role="alert" className="emptyText">
              Access denied (403) while inspecting DLQ entries.
            </p>
          )}
          {dlqState.kind === "unavailable" && (
            <p role="alert" className="emptyText">
              DLQ inspector is temporarily unavailable.
            </p>
          )}
          {dlqState.kind === "ready" && (
            <>
              <div className="filters">
                <span className="softpill">
                  Inline batch (max {MAX_DLQ_BATCH}) · {selectedDlqIds.length}/{MAX_DLQ_BATCH}{" "}
                  selected
                </span>
                <button
                  type="button"
                  className="primary"
                  data-testid="dlq-bulk-replay-btn"
                  disabled={busyKey !== null || selectedDlqIds.length === 0}
                  onClick={() => void handleBulkReplay()}
                >
                  <Play size={14} />
                  Replay Selected ({selectedDlqIds.length})
                </button>
              </div>

              {dlqState.data.length === 0 ? (
                <div className="empty">
                  <Inbox size={20} />
                  <h3>Dead-letter queue is empty</h3>
                  <p>All webhook and runner jobs were acknowledged cleanly.</p>
                </div>
              ) : (
                <div
                  className="tableWrap v2WideTable"
                  tabIndex={0}
                  role="region"
                  aria-label="DLQ entries"
                >
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Select</th>
                        <th scope="col">ID</th>
                        <th scope="col">Queue</th>
                        <th scope="col">Error Code</th>
                        <th scope="col">Attempts</th>
                        <th scope="col">Digest</th>
                      </tr>
                    </thead>
                    <tbody>
                      {dlqState.data.map((entry) => {
                        const checked = selectedDlqIds.includes(entry.id);
                        return (
                          <tr key={entry.id}>
                            <td>
                              <input
                                type="checkbox"
                                aria-label={`Select DLQ item ${entry.id}`}
                                checked={checked}
                                disabled={!checked && selectedDlqIds.length >= MAX_DLQ_BATCH}
                                onChange={(e) =>
                                  setSelectedDlqIds((prev) =>
                                    e.target.checked
                                      ? prev.includes(entry.id) || prev.length >= MAX_DLQ_BATCH
                                        ? prev.slice(0, MAX_DLQ_BATCH)
                                        : [...prev, entry.id]
                                      : prev.filter((id) => id !== entry.id),
                                  )
                                }
                              />
                            </td>
                            <td>
                              <code translate="no" className="notranslate">
                                {entry.id}
                              </code>
                            </td>
                            <td>
                              <code translate="no" className="notranslate">
                                {entry.queue}
                              </code>
                            </td>
                            <td>
                              <StatusPill tone="danger" label={entry.error_code} noTranslate />
                            </td>
                            <td className="v2Num">{entry.attempts}</td>
                            <td>
                              <code translate="no" className="notranslate">
                                {entry.payload_digest}
                              </code>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* 3. Noisy-Neighbor Leaderboard & 1-Click Surgical Throttle */}
      {show("noisy") && (
        <section className="panel listPanel" aria-labelledby="v2-noisy-heading">
          <div className="panelHead">
            <div>
              <p className="eyebrow">PANEL 3 · EDGE FAIRNESS &amp; ISOLATION</p>
              <h2 id="v2-noisy-heading">Noisy-Neighbor Leaderboard &amp; Surgical Throttle</h2>
            </div>
            {noisyState.kind === "ready" ? (
              <span className="softpill">{noisyState.data.length} hot tenants</span>
            ) : noisyState.kind === "disabled" ? (
              <span className="softpill">Not enabled on this workspace</span>
            ) : null}
          </div>

          {noisyState.kind === "loading" && <p className="emptyText">Loading tenant load…</p>}
          {noisyState.kind === "disabled" && (
            <p className="emptyText">
              Not enabled on this workspace (
              <code translate="no" className="notranslate">
                /admin/v2/noisy-neighbors
              </code>
              ).
            </p>
          )}
          {noisyState.kind === "denied" && (
            <p role="alert" className="emptyText">
              Access denied (403) while loading noisy-neighbor telemetry.
            </p>
          )}
          {noisyState.kind === "unavailable" && (
            <p role="alert" className="emptyText">
              Noisy-neighbor leaderboard is temporarily unavailable.
            </p>
          )}
          {noisyState.kind === "ready" && (
            <>
              <div className="filters">
                <label>
                  Surgical RPM Cap
                  <input
                    type="number"
                    min={5}
                    aria-label="Surgical throttle RPM cap"
                    value={throttleCap}
                    onChange={(e) => setThrottleCap(e.target.value)}
                  />
                </label>
                <label>
                  Duration (minutes)
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    aria-label="Surgical throttle duration minutes"
                    value={throttleMinutes}
                    onChange={(e) => setThrottleMinutes(e.target.value)}
                  />
                </label>
              </div>

              {noisyState.data.length === 0 ? (
                <p className="emptyText">No noisy neighbors above platform fairness thresholds.</p>
              ) : (
                <div
                  className="tableWrap v2WideTable"
                  tabIndex={0}
                  role="region"
                  aria-label="Noisy neighbor leaderboard"
                >
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Tenant Org ID</th>
                        <th scope="col">24h Avg RPM</th>
                        <th scope="col">DO Busy</th>
                        <th scope="col">Error %</th>
                        <th scope="col">Queue Share</th>
                        <th scope="col">Status</th>
                        <th scope="col">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {noisyState.data.map((tenant) => (
                        <tr key={tenant.org_id}>
                          <td>
                            <code translate="no" className="notranslate">
                              {tenant.org_id}
                            </code>
                          </td>
                          <td className="v2Num">
                            {tenant.rpm !== null ? tenant.rpm.toLocaleString("en-US") : "—"}
                          </td>
                          <td className="v2Num">
                            {tenant.do_busy_count !== null ? tenant.do_busy_count : "—"}
                          </td>
                          <td className="v2Num">
                            {tenant.error_rate_pct !== null ? `${tenant.error_rate_pct}%` : "—"}
                          </td>
                          <td className="v2Num">
                            {tenant.queue_share_pct !== null ? `${tenant.queue_share_pct}%` : "—"}
                          </td>
                          <td>
                            <StatusPill
                              tone={tenant.throttled ? "warn" : "ok"}
                              label={
                                tenant.throttled
                                  ? `Throttled (${tenant.throttle_rpm_cap ?? throttleCap} RPM)`
                                  : "Unthrottled"
                              }
                            />
                          </td>
                          <td>
                            <button
                              type="button"
                              disabled={busyKey !== null}
                              onClick={() => void handleSurgicalThrottle(tenant.org_id)}
                            >
                              <Flame size={14} />
                              1-Click Surgical Throttle
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* 4. RFC 9162 Merkle Audit & Hash-Chain Verifier */}
      {show("merkle") && (
        <section className="panel listPanel" aria-labelledby="v2-merkle-heading">
          <div className="panelHead">
            <div>
              <p className="eyebrow">PANEL 4 · CRYPTOGRAPHIC INTEGRITY</p>
              <h2 id="v2-merkle-heading">RFC 9162 Merkle Audit &amp; Hash-Chain Verifier</h2>
            </div>
            <span className="softpill">SHA-256 Inclusion &amp; Consistency</span>
          </div>

          <form onSubmit={(e) => void handleMerkleVerify(e)} className="filters">
            <label>
              Organization ID
              <input
                aria-label="Merkle verify Organization ID"
                value={merkleOrgId}
                onChange={(e) => setMerkleOrgId(e.target.value)}
                placeholder="org_..."
                maxLength={128}
              />
            </label>
            <button
              type="submit"
              className="primary"
              data-testid="merkle-verify-btn"
              disabled={busyKey !== null || !merkleOrgId.trim()}
            >
              <TreePine size={15} />
              Verify Merkle Root
            </button>
          </form>

          {merkleState.kind === "loading" && <p className="emptyText">Verifying RFC 9162 tree…</p>}
          {merkleState.kind === "disabled" && (
            <p className="emptyText">Not enabled on this workspace.</p>
          )}
          {merkleState.kind === "error" && <p role="alert">{merkleState.message}</p>}
          {merkleState.kind === "ready" && (
            <div className="v2MerkleCard" data-testid="merkle-verify-result">
              <div className="panelHead" style={{ marginBottom: "10px" }}>
                <div>
                  <b>
                    <code translate="no" className="notranslate">
                      {merkleState.data.org_id}
                    </code>
                  </b>
                  <small style={{ display: "block" }}>
                    Verified at {merkleState.data.verified_at}
                  </small>
                </div>
                <StatusPill
                  tone={merkleState.data.verified ? "ok" : "danger"}
                  label={merkleState.data.verified ? "VERIFIED" : "TAMPER_DETECTED"}
                  noTranslate
                />
              </div>
              <div className="v2ChipGrid">
                <div className="v2MiniCard">
                  <small>RFC 9162 Root Hash</small>
                  <code translate="no" className="notranslate">
                    {merkleState.data.merkle_root}
                  </code>
                </div>
                <div className="v2MiniCard">
                  <small>Tree Size (Leaves)</small>
                  <b>{merkleState.data.tree_size.toLocaleString("en-US")}</b>
                </div>
                <div className="v2MiniCard">
                  <small>Hash-Chain Continuity</small>
                  <StatusPill
                    tone={merkleState.data.hash_chain_valid ? "ok" : "danger"}
                    label={merkleState.data.hash_chain_valid ? "Contiguous" : "Broken"}
                  />
                </div>
                <div className="v2MiniCard">
                  <small>Proof Nodes</small>
                  <b>{merkleState.data.consistency_proof_nodes}</b>
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {/* 5. Dual-Control Break-Glass */}
      {show("breakglass") && (
        <section className="panel listPanel" aria-labelledby="v2-breakglass-heading">
          <div className="panelHead">
            <div>
              <p className="eyebrow">PANEL 5 · ZERO-TRUST EMERGENCY ACCESS</p>
              <h2 id="v2-breakglass-heading">Dual-Control Break-Glass Governance</h2>
            </div>
            <StatusPill tone="warn" label="2 Independent Admins · 15m TTL" />
          </div>

          <div className="v2GovernanceBanner" role="note">
            <ShieldCheck size={18} />
            <div>
              <b>Strict Dual-Control &amp; Customer Transparency Commitment:</b> Every Break-Glass
              session requires <strong>two independent Platform Admins</strong> (the requester can
              never countersign their own request), automatically expires after a hard{" "}
              <strong>15-minute TTL</strong>, and writes a permanent, tamper-evident{" "}
              <strong>transparent audit receipt directly into the customer&apos;s audit log</strong>
              .
            </div>
          </div>

          <form onSubmit={(e) => void handleRequestBreakGlass(e)} className="filters">
            <label>
              Target Organization ID
              <input
                aria-label="Break-Glass Organization ID"
                value={bgOrgId}
                onChange={(e) => setBgOrgId(e.target.value)}
                placeholder="org_..."
                maxLength={128}
              />
            </label>
            <label>
              Scope
              <select
                translate="no"
                className="notranslate"
                aria-label="Break-Glass scope"
                value={bgScope}
                onChange={(e) => setBgScope(e.target.value)}
              >
                <option value="audit.merkle_inspect">audit.merkle_inspect</option>
                <option value="dlq.tenant_recovery">dlq.tenant_recovery</option>
                <option value="room.emergency_unlock">room.emergency_unlock</option>
              </select>
            </label>
            <label>
              Incident Justification (min {BREAK_GLASS_MIN_JUSTIFICATION} chars)
              <input
                aria-label="Break-Glass justification"
                value={bgJustification}
                onChange={(e) => setBgJustification(e.target.value)}
                placeholder="SEV-1 ticket & customer consent ref (min 12 chars)"
                minLength={BREAK_GLASS_MIN_JUSTIFICATION}
                maxLength={240}
              />
            </label>
            <button
              type="submit"
              className="primary"
              data-testid="breakglass-request-btn"
              disabled={
                busyKey !== null ||
                !bgOrgId.trim() ||
                bgJustification.trim().length < BREAK_GLASS_MIN_JUSTIFICATION
              }
            >
              <KeyRound size={15} />
              Request Break-Glass (15m TTL)
            </button>
          </form>

          {bgState.kind === "loading" && <p className="emptyText">Loading Break-Glass sessions…</p>}
          {bgState.kind === "disabled" && (
            <p className="emptyText">
              Not enabled on this workspace (
              <code translate="no" className="notranslate">
                /admin/v2/break-glass
              </code>
              ).
            </p>
          )}
          {bgState.kind === "denied" && (
            <p role="alert" className="emptyText">
              Access denied (403) while loading Break-Glass sessions.
            </p>
          )}
          {bgState.kind === "unavailable" && (
            <p role="alert" className="emptyText">
              Break-Glass governance service is temporarily unavailable.
            </p>
          )}
          {bgState.kind === "ready" &&
            (bgState.data.length === 0 ? (
              <p className="emptyText">No active or pending Dual-Control Break-Glass sessions.</p>
            ) : (
              <div
                className="tableWrap v2WideTable"
                tabIndex={0}
                role="region"
                aria-label="Dual-Control Break-Glass sessions"
              >
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Target Org</th>
                      <th scope="col">Scope &amp; Reason</th>
                      <th scope="col">Approvers</th>
                      <th scope="col">15m TTL Countdown</th>
                      <th scope="col">Customer Audit Receipt</th>
                      <th scope="col">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {bgState.data.map((req) => {
                      const ttlLabel = formatRemainingTtl(req.expires_at, nowMs);
                      const canCountersign = req.status === "pending_countersign";
                      return (
                        <tr key={req.id}>
                          <td>
                            <code translate="no" className="notranslate">
                              {req.target_org_id}
                            </code>
                          </td>
                          <td>
                            <code translate="no" className="notranslate">
                              {req.scope}
                            </code>
                            <small style={{ display: "block" }}>{req.justification}</small>
                          </td>
                          <td>
                            <code translate="no" className="notranslate">
                              1: {req.requester_hash}
                            </code>
                            <small style={{ display: "block" }}>
                              {req.countersigner_hash ? (
                                <code translate="no" className="notranslate">
                                  2: {req.countersigner_hash}
                                </code>
                              ) : (
                                "2: Awaiting 2nd independent admin"
                              )}
                            </small>
                          </td>
                          <td>
                            <span className="v2TtlChip">
                              <Clock size={13} />
                              <code translate="no" className="notranslate">
                                {req.status === "expired" ? "00:00" : ttlLabel}
                              </code>
                            </span>
                          </td>
                          <td>
                            {req.customer_audit_receipt_id ? (
                              <StatusPill
                                tone="ok"
                                label={`Logged (${req.customer_audit_receipt_id})`}
                                noTranslate
                              />
                            ) : (
                              <StatusPill tone="neutral" label="Logged on countersign" />
                            )}
                          </td>
                          <td>
                            <button
                              type="button"
                              disabled={!canCountersign || busyKey !== null}
                              onClick={() => void handleCountersign(req.id)}
                            >
                              <RefreshCw size={13} />
                              {canCountersign ? "Countersign (2nd Admin)" : humanize(req.status)}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ))}
        </section>
      )}
    </div>
  );
}
