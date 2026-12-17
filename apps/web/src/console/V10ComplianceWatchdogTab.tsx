import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  FileCheck2,
  Plus,
  Radio,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { RoomSummary } from "../api/kumiro";
import {
  V10_PREVIEW_COMPLIANCE_BUNDLES,
  V10_PREVIEW_OCSF_EVENTS,
  V10_PREVIEW_SIEM_SINKS,
  V10_PREVIEW_WATCHDOG_INCIDENTS,
  createSiemSink,
  deleteSiemSink,
  flushSiemSink,
  generateComplianceBundle,
  isV10FeatureDisabledError,
  listComplianceBundles,
  listSiemSinks,
  listWatchdogIncidents,
  previewOcsfEvents,
  runWatchdogScan,
  verifyComplianceBundle,
  type V10ComplianceBundle,
  type V10ComplianceFramework,
  type V10ComplianceVerifyResult,
  type V10SiemProvider,
  type V10SiemSink,
  type V10WatchdogFaultKind,
  type V10WatchdogIncident,
  type V10WatchdogScanResult,
} from "../api/v10";
import { Badge, SkeletonRows, useToast } from "../shared/ui";

const FRAMEWORK_LABELS: Record<V10ComplianceFramework, string> = {
  all: "All Frameworks (EU AI Act + SOC 2 + ISO-42001)",
  eu_ai_act: "EU AI Act",
  soc2_type2: "SOC 2 Type II",
  iso_42001: "ISO-42001",
};

const SIEM_PROVIDER_LABELS: Record<V10SiemProvider, string> = {
  datadog: "Datadog",
  splunk_hec: "Splunk HEC",
  panther: "Panther",
  generic_ocsf: "Generic OCSF",
  r2_worm: "R2 WORM",
};

export function V10ComplianceWatchdogTab({
  orgId,
  rooms,
  selectedRoomId,
  onSelectRoomId,
}: {
  orgId: string;
  rooms: RoomSummary[];
  selectedRoomId: string;
  onSelectRoomId: (id: string) => void;
}) {
  const { pushToast } = useToast();
  const effectiveRoomId =
    selectedRoomId && rooms.some((r) => r.id === selectedRoomId)
      ? selectedRoomId
      : (rooms[0]?.id ?? "");

  const [loading, setLoading] = useState(true);
  const [previewMode, setPreviewMode] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Compliance state
  const [bundles, setBundles] = useState<V10ComplianceBundle[]>([]);
  const [framework, setFramework] = useState<V10ComplianceFramework>("eu_ai_act");
  const [windowDays, setWindowDays] = useState(30);
  const [lastReportMd, setLastReportMd] = useState<string>("");
  const [lastVerify, setLastVerify] = useState<V10ComplianceVerifyResult | null>(null);

  // SIEM state
  const [sinks, setSinks] = useState<V10SiemSink[]>([]);
  const [ocsfEvents, setOcsfEvents] = useState<Array<Record<string, unknown>>>([]);
  const [sinkName, setSinkName] = useState("");
  const [sinkProvider, setSinkProvider] = useState<V10SiemProvider>("datadog");
  const [sinkEndpoint, setSinkEndpoint] = useState("");
  const [sinkR2Prefix, setSinkR2Prefix] = useState("");
  const [sinkAuthSecret, setSinkAuthSecret] = useState("");

  // Watchdog state
  const [incidents, setIncidents] = useState<V10WatchdogIncident[]>([]);
  const [faultKind, setFaultKind] = useState<V10WatchdogFaultKind>("dag_cycle");
  const [lastScan, setLastScan] = useState<V10WatchdogScanResult | null>(null);

  const [busyKey, setBusyKey] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    setErrorMsg(null);
    const [bundlesRes, sinksRes, ocsfRes, wdRes] = await Promise.allSettled([
      listComplianceBundles(orgId),
      listSiemSinks(orgId),
      previewOcsfEvents(orgId),
      effectiveRoomId
        ? listWatchdogIncidents(orgId, effectiveRoomId)
        : Promise.resolve({ incidents: [] as V10WatchdogIncident[] }),
    ]);

    let anyDisabled = false;
    let firstError: string | null = null;
    const recordError = (err: unknown) => {
      if (!firstError) {
        firstError =
          err instanceof Error
            ? err.message
            : "Could not load V10 Compliance, SIEM, and Watchdog telemetry.";
      }
    };

    if (bundlesRes.status === "fulfilled") {
      setBundles(bundlesRes.value.bundles);
    } else if (isV10FeatureDisabledError(bundlesRes.reason)) {
      anyDisabled = true;
      setBundles([...V10_PREVIEW_COMPLIANCE_BUNDLES]);
    } else {
      setBundles([]);
      recordError(bundlesRes.reason);
    }

    if (sinksRes.status === "fulfilled") {
      setSinks(sinksRes.value.sinks);
    } else if (isV10FeatureDisabledError(sinksRes.reason)) {
      anyDisabled = true;
      setSinks([...V10_PREVIEW_SIEM_SINKS]);
    } else {
      setSinks([]);
      recordError(sinksRes.reason);
    }

    if (ocsfRes.status === "fulfilled") {
      setOcsfEvents(ocsfRes.value.events);
    } else if (isV10FeatureDisabledError(ocsfRes.reason)) {
      anyDisabled = true;
      setOcsfEvents([...V10_PREVIEW_OCSF_EVENTS]);
    } else {
      setOcsfEvents([]);
      recordError(ocsfRes.reason);
    }

    if (wdRes.status === "fulfilled") {
      setIncidents(wdRes.value.incidents);
    } else if (isV10FeatureDisabledError(wdRes.reason)) {
      anyDisabled = true;
      setIncidents([...V10_PREVIEW_WATCHDOG_INCIDENTS]);
    } else {
      setIncidents([]);
      recordError(wdRes.reason);
    }

    setPreviewMode(anyDisabled);
    setErrorMsg(firstError);
    setLoading(false);
  }, [effectiveRoomId, orgId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleGenerateBundle = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || busyKey) return;
    setBusyKey("generate_bundle");
    try {
      const res = await generateComplianceBundle(orgId, {
        framework,
        window_days: windowDays,
        format: "both",
      });
      setBundles((prev) => [res.bundle, ...prev]);
      setLastReportMd(res.markdown_report);
      setPreviewMode(false);
      pushToast({
        tone: "success",
        title: `Signed ${FRAMEWORK_LABELS[res.bundle.framework]} bundle`,
      });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const previewBundle: V10ComplianceBundle = {
          id: `cmp_preview_${Date.now()}`,
          org_id: orgId,
          framework,
          window_days: windowDays,
          bundle_jcs_sha256: "sha256:8c4a91d2f0e3b71a",
          merkle_root_sha256: "sha256:5e71d0c8a4b29f11",
          ed25519_key_id: "ed25519_kmr_v10_01",
          ed25519_sig_b64: "mQENBFxK9w8BCAC7v2V10PreviewSig",
          controls_covered: framework === "all" ? 64 : 28,
          status: "signed",
          created_at: new Date().toISOString(),
        };
        setBundles((prev) => [previewBundle, ...prev]);
        setLastReportMd(
          `# Kumiro V10 Compliance Evidence (${FRAMEWORK_LABELS[framework]})\n- Window: ${windowDays}d\n- RFC 8785 JCS SHA-256: ${previewBundle.bundle_jcs_sha256}\n- RFC 9162 Merkle Root: ${previewBundle.merkle_root_sha256}\n- Signature: Ed25519 (${previewBundle.ed25519_key_id})`,
        );
        setPreviewMode(true);
        pushToast({ tone: "info", title: "Generated Architecture Preview compliance bundle" });
      } else {
        pushToast({ tone: "error", title: "Failed to generate compliance bundle" });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleVerifyBundle = async (bundle: V10ComplianceBundle) => {
    if (!orgId || busyKey) return;
    setBusyKey(`verify_${bundle.id}`);
    try {
      const res = await verifyComplianceBundle(orgId, {
        bundle_id: bundle.id,
        bundle_jcs_sha256: bundle.bundle_jcs_sha256,
        ed25519_sig_b64: bundle.ed25519_sig_b64,
        merkle_root_sha256: bundle.merkle_root_sha256,
      });
      setLastVerify(res);
      setBundles((prev) =>
        prev.map((b) =>
          b.id === bundle.id ? { ...b, status: res.verified ? "verified" : "failed" } : b,
        ),
      );
      pushToast({
        tone: res.verified ? "success" : "error",
        title: res.verified ? "Ed25519 + JCS + Merkle verified" : "Bundle verification failed",
      });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const previewRes: V10ComplianceVerifyResult = {
          verified: true,
          bundle_jcs_sha256: bundle.bundle_jcs_sha256,
          checks: {
            ed25519_signature: true,
            rfc8785_jcs_digest: true,
            rfc9162_merkle_inclusion: true,
            worm_immutability: true,
          },
        };
        setLastVerify(previewRes);
        setBundles((prev) =>
          prev.map((b) => (b.id === bundle.id ? { ...b, status: "verified" } : b)),
        );
        pushToast({ tone: "info", title: "Preview signature & Merkle verification passed" });
      } else {
        pushToast({ tone: "error", title: "Could not verify compliance bundle" });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const isR2Worm = sinkProvider === "r2_worm";

  const handleCreateSiemSink = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !sinkName.trim() || (!isR2Worm && !sinkEndpoint.trim()) || busyKey) return;
    setBusyKey("create_siem");
    const resolvedPrefix = sinkR2Prefix.trim() || `siem-ocsf/${orgId}`;
    try {
      const res = await createSiemSink(orgId, {
        name: sinkName.trim(),
        provider: sinkProvider,
        ...(isR2Worm
          ? { r2_prefix: resolvedPrefix }
          : {
              endpoint_url: sinkEndpoint.trim(),
              ...(sinkAuthSecret.trim() ? { auth_secret: sinkAuthSecret.trim() } : {}),
            }),
      });
      setSinks((prev) => [res.sink, ...prev]);
      setSinkName("");
      setSinkEndpoint("");
      setSinkR2Prefix("");
      setSinkAuthSecret("");
      pushToast({
        tone: "success",
        title: `Added ${SIEM_PROVIDER_LABELS[res.sink.provider] ?? res.sink.provider} sink`,
      });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const previewSink: V10SiemSink = {
          id: `siem_preview_${Date.now()}`,
          org_id: orgId,
          name: sinkName.trim(),
          provider: sinkProvider,
          endpoint_url: isR2Worm ? null : sinkEndpoint.trim(),
          r2_prefix: isR2Worm ? resolvedPrefix : null,
          ip_pinned: true,
          status: "active",
          cursor_seq: 0,
          delivered_count: 0,
          last_delivered_at: null,
          last_flushed_at: null,
          created_at: new Date().toISOString(),
        };
        setSinks((prev) => [previewSink, ...prev]);
        setSinkName("");
        setSinkEndpoint("");
        setSinkR2Prefix("");
        setSinkAuthSecret("");
        setPreviewMode(true);
        pushToast({ tone: "info", title: "Added SIEM sink in preview mode" });
      } else {
        pushToast({
          tone: "error",
          title: err instanceof Error ? err.message : "Could not create SIEM sink",
        });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleFlushSink = async (sink: V10SiemSink) => {
    if (!orgId || busyKey) return;
    setBusyKey(`flush_${sink.id}`);
    try {
      const res = await flushSiemSink(orgId, sink.id);
      const resExt = res as typeof res & {
        cursor_seq?: number;
        events_count?: number;
        last_delivered_at?: string;
      };
      const deliveredNow =
        typeof resExt.events_count === "number" ? resExt.events_count : res.flushed;
      const nowIso = new Date().toISOString();
      setSinks((prev) =>
        prev.map((s) => {
          if (s.id !== sink.id) return s;
          return {
            ...s,
            delivered_count: s.delivered_count + deliveredNow,
            ...(typeof resExt.cursor_seq === "number" ? { cursor_seq: resExt.cursor_seq } : {}),
            last_delivered_at:
              resExt.last_delivered_at ??
              (deliveredNow > 0 ? nowIso : (s.last_delivered_at ?? null)),
            last_flushed_at: nowIso,
          };
        }),
      );
      pushToast({
        tone: "success",
        title: `Flushed ${deliveredNow} OCSF v1.1 events to ${sink.name}`,
      });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        setSinks((prev) =>
          prev.map((s) =>
            s.id === sink.id
              ? {
                  ...s,
                  delivered_count: s.delivered_count + 12,
                  last_flushed_at: new Date().toISOString(),
                }
              : s,
          ),
        );
        pushToast({ tone: "info", title: `Preview flush dispatched to ${sink.name}` });
      } else {
        pushToast({ tone: "error", title: "SIEM flush failed" });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteSink = async (sink: V10SiemSink) => {
    if (!orgId || busyKey) return;
    setBusyKey(`del_${sink.id}`);
    try {
      await deleteSiemSink(orgId, sink.id);
      setSinks((prev) => prev.filter((s) => s.id !== sink.id));
      pushToast({ tone: "warning", title: `Removed SIEM sink "${sink.name}"` });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        setSinks((prev) => prev.filter((s) => s.id !== sink.id));
        pushToast({ tone: "info", title: "Removed SIEM sink (preview)" });
      } else {
        pushToast({ tone: "error", title: "Could not delete SIEM sink" });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunChaosDrill = async () => {
    if (!orgId || !effectiveRoomId || busyKey) return;
    setBusyKey("watchdog_drill");
    try {
      const res = await runWatchdogScan(orgId, effectiveRoomId, {
        dry_run: true,
        simulate_fault: faultKind,
      });
      setLastScan(res);
      if (res.incidents_created.length > 0) {
        setIncidents((prev) => [...res.incidents_created, ...prev]);
      }
      pushToast({
        tone: "success",
        title: `Chaos Fault Drill (${faultKind}) complete · Resilience ${res.resilience_score}/100`,
      });
    } catch (err) {
      if (isV10FeatureDisabledError(err)) {
        const simulated: V10WatchdogIncident = {
          id: `wdg_drill_${Date.now()}`,
          room_id: effectiveRoomId,
          fault_kind: faultKind,
          severity: "high",
          summary: `Dry-run simulated ${faultKind} detected by Self-Healing Watchdog`,
          remediation_action:
            faultKind === "dag_cycle"
              ? "Tarjan SCC identified cycle and planned safe back-edge break"
              : faultKind === "expired_lease"
                ? "Planned lease fencing + kmr_ett_* token revocation"
                : "Planned deterministic task recovery & turn reassignment",
          status: "dry_run",
          detected_at: new Date().toISOString(),
        };
        setLastScan({
          resilience_score: 97,
          dry_run: true,
          findings: [{ fault_kind: faultKind, status: "self_heal_ready" }],
          incidents_created: [simulated],
        });
        setIncidents((prev) => [simulated, ...prev]);
        setPreviewMode(true);
        pushToast({ tone: "info", title: `Preview Chaos Fault Drill (${faultKind}) · 97/100` });
      } else {
        pushToast({ tone: "error", title: "Watchdog chaos drill failed" });
      }
    } finally {
      setBusyKey(null);
    }
  };

  if (loading) {
    return <SkeletonRows rows={6} />;
  }

  return (
    <div className="space-y-5" data-testid="v10-compliance-watchdog-panel">
      {previewMode && (
        <div
          role="status"
          data-testid="v10-compliance-preview-banner"
          className="flex flex-col gap-2 rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-4 py-3 text-[12.5px] text-[var(--k-text)] shadow-[var(--k-shadow-xs)] sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="accent">V10 Feature Flag Preview</Badge>
              <code
                translate="no"
                className="notranslate font-mono text-[11px] text-[var(--k-accent)]"
              >
                V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED
              </code>
            </div>
            <p className="mt-1 mb-0 text-[var(--k-text-secondary)]">
              Showing Kumiro V10 reference compliance evidence, OCSF v1.1 SIEM streams, and
              Self-Healing Watchdog telemetry while the backend flag is disabled.
            </p>
          </div>
          <Badge tone="neutral">Preview (not enabled for this workspace)</Badge>
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-4 text-[13px] text-[var(--k-text)]"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-[var(--k-danger)]" />
            {errorMsg}
          </span>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </button>
        </div>
      )}

      {/* 1. Compliance Evidence Bundles (Ed25519 + RFC 8785 JCS + RFC 9162 Merkle) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <section className="space-y-3 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FileCheck2 className="h-4 w-4 text-[var(--k-accent)]" />
              <h2 className="m-0 text-[15.5px] font-bold text-[var(--k-text)]">
                Ed25519 Signed Compliance Evidence Bundles
              </h2>
            </div>
            <Badge tone="violet">RFC 8785 JCS · RFC 9162 Merkle</Badge>
          </div>

          <form
            onSubmit={(e) => void handleGenerateBundle(e)}
            className="grid grid-cols-1 gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 sm:grid-cols-12"
          >
            <select
              aria-label="Compliance framework"
              value={framework}
              onChange={(e) => setFramework(e.target.value as V10ComplianceFramework)}
              className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 text-[12.5px] text-[var(--k-text)] sm:col-span-6"
            >
              <option value="eu_ai_act">EU AI Act</option>
              <option value="soc2_type2">SOC 2 Type II</option>
              <option value="iso_42001">ISO-42001</option>
              <option value="all">All Frameworks (Unified Packet)</option>
            </select>
            <select
              aria-label="Evidence window days"
              value={windowDays}
              onChange={(e) => setWindowDays(Number(e.target.value))}
              className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 font-mono text-[12px] text-[var(--k-text)] sm:col-span-2"
            >
              <option value={7}>7d</option>
              <option value={30}>30d</option>
              <option value={90}>90d</option>
            </select>
            <button
              type="submit"
              disabled={busyKey !== null}
              data-testid="generate-compliance-bundle-btn"
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50 sm:col-span-4"
            >
              <ShieldCheck className="h-4 w-4" />
              {busyKey === "generate_bundle" ? "Signing…" : "Export Bundle"}
            </button>
          </form>

          <div className="space-y-2">
            {bundles.map((b) => {
              const keyFingerprint = b.ed25519_pub_b64
                ? b.ed25519_pub_b64.slice(0, 12)
                : b.ed25519_key_id || "—";
              return (
                <div
                  key={b.id}
                  className="flex flex-col gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg)] p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-semibold text-[var(--k-text)]">
                        {FRAMEWORK_LABELS[b.framework]}
                      </span>
                      <Badge
                        tone={
                          b.status === "verified"
                            ? "success"
                            : b.status === "failed"
                              ? "danger"
                              : "accent"
                        }
                      >
                        {b.status.toUpperCase()}
                      </Badge>
                      <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                        {b.window_days}d
                        {b.controls_covered != null ? ` · ${b.controls_covered} controls` : ""}
                      </span>
                    </div>
                    <div
                      translate="no"
                      className="notranslate mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10.5px] text-[var(--k-text-muted)]"
                    >
                      <span>JCS: {b.bundle_jcs_sha256.slice(0, 22)}</span>
                      <span>Merkle: {b.merkle_root_sha256.slice(0, 22)}</span>
                      <span>Key: {keyFingerprint}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    data-testid={`verify-bundle-${b.id}`}
                    onClick={() => void handleVerifyBundle(b)}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)] disabled:opacity-50"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 text-[var(--k-success)]" />
                    Verify
                  </button>
                </div>
              );
            })}
          </div>

          {lastVerify && (
            <div
              role={lastVerify.verified ? "status" : "alert"}
              data-testid="compliance-verify-result"
              className={`rounded-xl border p-3 text-[12px] ${
                lastVerify.verified
                  ? "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]"
                  : "border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] text-[var(--k-danger)]"
              }`}
            >
              <div className="font-semibold">
                {lastVerify.verified
                  ? "Cryptographic Verification PASSED"
                  : "Cryptographic Verification FAILED"}
              </div>
              <div className="mt-1 flex flex-wrap gap-1.5 font-mono text-[10.5px]">
                {Object.entries(lastVerify.checks).map(([k, ok]) => (
                  <Badge key={k} tone={ok ? "success" : "danger"}>
                    {k}: {ok ? "OK" : "FAIL"}
                  </Badge>
                ))}
              </div>
            </div>
          )}

          {lastReportMd && (
            <pre
              translate="no"
              className="notranslate max-h-40 overflow-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 font-mono text-[11px] leading-relaxed text-[var(--k-text-secondary)]"
            >
              {lastReportMd}
            </pre>
          )}
        </section>

        {/* 2. Real-Time OCSF v1.1 SIEM Sinks & Live JSON Preview */}
        <section className="space-y-3 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] lg:col-span-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Radio className="h-4 w-4 text-[var(--k-cyan-text)]" />
              <h2 className="m-0 text-[15.5px] font-bold text-[var(--k-text)]">
                OCSF v1.1 SIEM Stream Sinks
              </h2>
            </div>
            <Badge tone="cyan">SSRF IP-Pinned (Always On)</Badge>
          </div>

          <form
            onSubmit={(e) => void handleCreateSiemSink(e)}
            className="space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
          >
            <div className="grid grid-cols-2 gap-2">
              <select
                aria-label="SIEM provider"
                value={sinkProvider}
                onChange={(e) => setSinkProvider(e.target.value as V10SiemProvider)}
                className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[12px] text-[var(--k-text)]"
              >
                <option value="datadog">Datadog</option>
                <option value="splunk_hec">Splunk HEC</option>
                <option value="panther">Panther</option>
                <option value="generic_ocsf">Generic OCSF</option>
                <option value="r2_worm">R2 WORM</option>
              </select>
              <input
                type="text"
                aria-label="SIEM sink name"
                value={sinkName}
                onChange={(e) => setSinkName(e.target.value)}
                placeholder="Sink name"
                className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[12px] text-[var(--k-text)]"
              />
            </div>
            {isR2Worm ? (
              <input
                type="text"
                aria-label="R2 prefix"
                value={sinkR2Prefix}
                onChange={(e) => setSinkR2Prefix(e.target.value)}
                placeholder={`siem-ocsf/${orgId}`}
                className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--k-text)]"
              />
            ) : (
              <>
                <input
                  type="url"
                  aria-label="SIEM endpoint URL"
                  value={sinkEndpoint}
                  onChange={(e) => setSinkEndpoint(e.target.value)}
                  placeholder="https://hec.splunk.example/services/collector"
                  className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--k-text)]"
                />
                <input
                  type="password"
                  aria-label="SIEM auth secret"
                  autoComplete="new-password"
                  value={sinkAuthSecret}
                  onChange={(e) => setSinkAuthSecret(e.target.value)}
                  placeholder="Auth secret / API token (optional)"
                  className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--k-text)]"
                />
              </>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Badge tone="cyan">SSRF IP-Pinned (Always On)</Badge>
              <button
                type="submit"
                disabled={
                  busyKey !== null || !sinkName.trim() || (!isR2Worm && !sinkEndpoint.trim())
                }
                data-testid="add-siem-sink-btn"
                className="inline-flex items-center gap-1 rounded-xl bg-[var(--k-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                Add Sink
              </button>
            </div>
          </form>

          <div className="space-y-2">
            {sinks.map((sink) => {
              const targetLabel =
                sink.provider === "r2_worm"
                  ? sink.r2_prefix
                    ? `r2://${sink.r2_prefix}`
                    : `r2://siem-ocsf/${orgId}`
                  : sink.endpoint_url || "—";
              const cursorSeq = typeof sink.cursor_seq === "number" ? sink.cursor_seq : null;
              const lastDeliveredAt = sink.last_delivered_at ?? sink.last_flushed_at ?? null;
              return (
                <div
                  key={sink.id}
                  className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg)] p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[12.5px] font-semibold text-[var(--k-text)]">
                          {sink.name}
                        </span>
                        <Badge tone="accent">{SIEM_PROVIDER_LABELS[sink.provider]}</Badge>
                        <Badge
                          tone={
                            sink.status === "active"
                              ? "success"
                              : sink.status === "circuit_open" || sink.status === "error"
                                ? "danger"
                                : "warning"
                          }
                        >
                          <span translate="no" className="notranslate">
                            {sink.status}
                          </span>
                        </Badge>
                      </div>
                      <div
                        translate="no"
                        className="notranslate mt-0.5 truncate font-mono text-[10.5px] text-[var(--k-text-muted)]"
                      >
                        {targetLabel}
                      </div>
                      <div className="mt-0.5 font-mono text-[10px] text-[var(--k-text-muted)]">
                        Cursor seq: {cursorSeq !== null ? cursorSeq.toLocaleString("en-US") : "—"} ·
                        Last delivered: {lastDeliveredAt ?? "Never"}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() => void handleFlushSink(sink)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2 py-1 font-mono text-[10.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
                      >
                        <Send className="h-3 w-3" />
                        Flush
                      </button>
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        aria-label={`Delete SIEM sink ${sink.name}`}
                        onClick={() => void handleDeleteSink(sink)}
                        className="inline-flex items-center justify-center rounded-lg border border-[var(--k-border)] p-1.5 text-[var(--k-text-muted)] hover:border-[var(--k-danger-border)] hover:text-[var(--k-danger)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
              <span>OCSF v1.1 Event Stream Preview</span>
              <span>{ocsfEvents.length} sample(s)</span>
            </div>
            <pre
              translate="no"
              tabIndex={0}
              role="region"
              aria-label="OCSF v1.1 Event Stream Preview"
              data-testid="ocsf-preview-json"
              className="notranslate max-h-48 overflow-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 font-mono text-[10.5px] leading-relaxed text-[var(--k-text)]"
            >
              {JSON.stringify(ocsfEvents, null, 2)}
            </pre>
          </div>
        </section>
      </div>

      {/* 3. Self-Healing Watchdog & Chaos Fault Drill (Dry-Run) */}
      <section className="space-y-3 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Wrench className="h-4 w-4 text-[var(--k-warning)]" />
              <h2 className="m-0 text-[15.5px] font-bold text-[var(--k-text)]">
                Self-Healing Watchdog &amp; Chaos Fault Drill
              </h2>
              {lastScan && <Badge tone="success">Resilience {lastScan.resilience_score}/100</Badge>}
            </div>
            <p className="mt-1 mb-0 text-[12.5px] text-[var(--k-text-secondary)]">
              Continuously detects DAG cycles (Tarjan SCC), expired path leases, orphaned tasks, and
              stuck agent turns with automated fencing &amp; token revocation.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {rooms.length > 0 && (
              <select
                aria-label="Watchdog target room"
                value={effectiveRoomId}
                onChange={(e) => onSelectRoomId(e.target.value)}
                className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-2 font-mono text-[11.5px] text-[var(--k-text)]"
              >
                {rooms.map((r) => (
                  <option key={r.id} value={r.id}>
                    #{r.name}
                  </option>
                ))}
              </select>
            )}
            <select
              aria-label="Simulated chaos fault"
              value={faultKind}
              onChange={(e) => setFaultKind(e.target.value as V10WatchdogFaultKind)}
              className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-2 font-mono text-[11.5px] text-[var(--k-text)]"
            >
              <option value="dag_cycle">dag_cycle</option>
              <option value="expired_lease">expired_lease</option>
              <option value="orphaned_task">orphaned_task</option>
              <option value="stuck_turn">stuck_turn</option>
            </select>
            <button
              type="button"
              disabled={busyKey !== null || !effectiveRoomId}
              data-testid="run-chaos-drill-btn"
              onClick={() => void handleRunChaosDrill()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[12px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              <Activity className="h-3.5 w-3.5" />
              {busyKey === "watchdog_drill" ? "Scanning…" : "Run Chaos Fault Drill (Dry-Run)"}
            </button>
          </div>
        </div>

        {!effectiveRoomId && (
          <div
            data-testid="watchdog-no-rooms-empty"
            className="rounded-xl border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 p-4 text-center text-[12.5px] text-[var(--k-text-muted)]"
          >
            Create a room first to inspect Self-Healing Watchdog incidents or run a chaos drill.
          </div>
        )}

        {lastScan &&
          (lastScan.dry_run || lastScan.incidents_created.length === 0) &&
          lastScan.findings.length > 0 && (
            <div className="space-y-2" data-testid="watchdog-dry-run-findings">
              <div className="flex items-center justify-between font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                <span>Latest Scan Findings ({lastScan.findings.length})</span>
                <Badge tone="cyan">Dry-Run</Badge>
              </div>
              <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                {lastScan.findings.map((finding, idx) => {
                  const kind =
                    typeof finding.incident_kind === "string"
                      ? finding.incident_kind
                      : typeof finding.fault_kind === "string"
                        ? finding.fault_kind
                        : "watchdog_finding";
                  const targetId = typeof finding.target_id === "string" ? finding.target_id : "";
                  const action =
                    typeof finding.resolution_action === "string"
                      ? finding.resolution_action
                      : typeof finding.remediation_action === "string"
                        ? finding.remediation_action
                        : typeof finding.status === "string"
                          ? finding.status
                          : "Planned remediation";
                  const synthetic = finding.synthetic === true;
                  return (
                    <div
                      key={`${kind}-${targetId || idx}-${idx}`}
                      data-testid="watchdog-dry-run-finding-card"
                      className="rounded-xl border border-[var(--k-cyan-border)] bg-[var(--k-cyan-soft)] p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span
                          translate="no"
                          className="notranslate font-mono text-[11.5px] font-semibold text-[var(--k-text)]"
                        >
                          {kind}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {synthetic && <Badge tone="neutral">Simulated</Badge>}
                          <Badge tone="cyan">Dry-Run</Badge>
                        </div>
                      </div>
                      {targetId && (
                        <div
                          translate="no"
                          className="notranslate mt-1 font-mono text-[10.5px] text-[var(--k-text-muted)]"
                        >
                          Target: {targetId}
                        </div>
                      )}
                      <div className="mt-1 font-mono text-[11px] text-[var(--k-text-secondary)]">
                        Action: {action}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

        {effectiveRoomId && (
          <div
            tabIndex={0}
            role="region"
            aria-label="Self-Healing Watchdog incidents"
            className="overflow-x-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-bg)]"
          >
            <table className="w-full text-left text-[12px]">
              <thead>
                <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] font-mono text-[10.5px] text-[var(--k-text-muted)] uppercase">
                  <th className="px-3 py-2">Fault</th>
                  <th className="px-3 py-2">Severity</th>
                  <th className="px-3 py-2">Finding</th>
                  <th className="px-3 py-2">Auto-Remediation</th>
                  <th className="px-3 py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--k-border-subtle)]">
                {incidents.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center text-[var(--k-text-muted)]">
                      No active watchdog incidents. Run a dry-run chaos drill above to verify
                      healing.
                    </td>
                  </tr>
                ) : (
                  incidents.map((inc) => (
                    <tr key={inc.id}>
                      <td className="px-3 py-2.5 font-mono text-[11px] font-semibold whitespace-nowrap text-[var(--k-text)]">
                        {inc.fault_kind}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <Badge
                          tone={
                            inc.severity === "critical" || inc.severity === "high"
                              ? "danger"
                              : inc.severity === "medium"
                                ? "warning"
                                : "neutral"
                          }
                        >
                          {inc.severity}
                        </Badge>
                      </td>
                      <td className="min-w-[170px] px-3 py-2.5 text-[var(--k-text-secondary)]">
                        {inc.summary}
                      </td>
                      <td className="min-w-[180px] px-3 py-2.5 font-mono text-[11px] text-[var(--k-text-secondary)]">
                        {inc.remediation_action}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">
                        <Badge
                          tone={
                            inc.status === "remediated" ||
                            inc.status === "resolved" ||
                            inc.status === "healed"
                              ? "success"
                              : inc.status === "dry_run"
                                ? "cyan"
                                : "warning"
                          }
                        >
                          {inc.status}
                        </Badge>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

export default V10ComplianceWatchdogTab;
