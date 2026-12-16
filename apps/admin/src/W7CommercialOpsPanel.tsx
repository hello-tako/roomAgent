import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, ApiError, bool, humanize, isRow, str, type Row } from "./api";
import type { AdminPanelClient } from "./views";

type PanelState<T> =
  | { kind: "loading" }
  | { kind: "disabled" }
  | { kind: "denied"; status?: number }
  | { kind: "unavailable" }
  | { kind: "ready"; data: T };

const number = (n: number) => n.toLocaleString("en-US");

function numOr(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function rowListProp(data: Row, keys: string[]): Row[] {
  for (const key of keys) {
    const val = data[key];
    if (Array.isArray(val)) return val.filter(isRow);
  }
  return [];
}

export type W7FunnelStageRow = {
  stage: string;
  count: number;
};

export type W7FunnelDetailedStageRow = {
  stage: string;
  count: number;
  unique_orgs: number | null;
};

export type W7OrgSnapshot = {
  org_id: string;
  plan_code: string;
  status: string;
  seat_quantity: number;
  meters: Array<{ metric: string; value: number }>;
  invoices: Array<{ id: string; amount_cents: number; status: string; created_at: string }>;
  abuse_locked: boolean;
  abuse_reason: string;
  refund_notes: Array<{
    id: string;
    invoice_id: string;
    dodo_reference: string;
    amount_cents: number;
    reason: string;
    created_at: string;
  }>;
};

export function normalizeW7Funnel(raw: unknown): W7FunnelStageRow[] {
  const root = isRow(raw) ? raw : {};
  const list = rowListProp(root, ["stages", "items", "funnel"]);
  if (list.length > 0) {
    return list.map((r) => ({
      stage: str(r, "stage") || "unknown",
      count: numOr(r.count ?? r.events ?? r.total, 0),
    }));
  }
  const counts = isRow(root.counts_by_stage)
    ? root.counts_by_stage
    : isRow(root.counts)
      ? root.counts
      : null;
  if (counts) {
    return Object.entries(counts).map(([stage, n]) => ({
      stage,
      count: isRow(n) ? numOr(n.events ?? n.unique_orgs, 0) : numOr(n, 0),
    }));
  }
  return [];
}

export function normalizeW7FunnelDetailed(raw: unknown): W7FunnelDetailedStageRow[] {
  const root = isRow(raw) ? raw : {};
  const list = rowListProp(root, ["stages", "items", "funnel"]);
  if (list.length > 0) {
    return list.map((r) => ({
      stage: str(r, "stage") || "unknown",
      count: numOr(r.count ?? r.events ?? r.total, 0),
      unique_orgs:
        typeof r.unique_orgs === "number" && Number.isFinite(r.unique_orgs)
          ? Math.max(0, Math.trunc(r.unique_orgs))
          : null,
    }));
  }
  const counts = isRow(root.counts_by_stage)
    ? root.counts_by_stage
    : isRow(root.counts)
      ? root.counts
      : null;
  if (counts) {
    return Object.entries(counts).map(([stage, n]) => ({
      stage,
      count: isRow(n) ? numOr(n.events ?? n.count ?? n.unique_orgs, 0) : numOr(n, 0),
      unique_orgs:
        isRow(n) && typeof n.unique_orgs === "number" && Number.isFinite(n.unique_orgs)
          ? Math.max(0, Math.trunc(n.unique_orgs))
          : null,
    }));
  }
  return [];
}

function isW7AdminFeatureDisabled(err: ApiError): boolean {
  return err.status === 404 && (!err.code || err.code === "FEATURE_DISABLED");
}

export function normalizeW7OrgSnapshot(raw: unknown, fallbackOrgId = ""): W7OrgSnapshot {
  const root = isRow(raw) ? raw : {};
  const org = isRow(root.org) ? root.org : {};
  const sub = isRow(root.subscription) ? root.subscription : root;
  const usageArr = rowListProp(root, ["usage_meters"]);
  const liveRow = isRow(root.live_usage)
    ? root.live_usage
    : isRow(root.live_aggregates)
      ? root.live_aggregates
      : (rowListProp(root, ["live_usage", "live_aggregates"])[0] ?? {});
  const primaryMeters = isRow(root.meters)
    ? root.meters
    : isRow(root.usage)
      ? root.usage
      : (usageArr[0] ?? null);
  const meterKeys = [
    "agent_messages",
    "tasks_completed",
    "runner_minutes",
    "storage_bytes",
    "packs_installed",
    "integrations_active",
  ];
  const meters = meterKeys
    .filter((k) =>
      primaryMeters
        ? typeof primaryMeters[k] === "number" || typeof liveRow[k] === "number"
        : typeof liveRow[k] === "number",
    )
    .map((k) => ({
      metric: k,
      value: primaryMeters
        ? Math.max(
            typeof primaryMeters[k] === "number" ? numOr(primaryMeters[k], 0) : 0,
            typeof liveRow[k] === "number" ? numOr(liveRow[k], 0) : 0,
          )
        : numOr(liveRow[k], 0),
    }));
  const invoices = rowListProp(root, ["invoices"]).map((inv) => ({
    id: str(inv, "dodo_invoice_id") || str(inv, "id"),
    amount_cents: numOr(inv.amount_cents, 0),
    status: str(inv, "status") || "unknown",
    created_at: str(inv, "created_at"),
  }));
  const lockObj = isRow(root.abuse_lock) ? root.abuse_lock : {};
  const refundNotes = rowListProp(root, ["refund_notes"]).map((n) => ({
    id: str(n, "id"),
    invoice_id: str(n, "invoice_id"),
    dodo_reference: str(n, "dodo_reference"),
    amount_cents: numOr(n.amount_cents, 0),
    reason: str(n, "reason"),
    created_at: str(n, "created_at"),
  }));
  return {
    org_id: str(org, "id") || str(root, "org_id") || fallbackOrgId,
    plan_code: str(sub, "plan_code") || "free",
    status: str(sub, "status") || "free",
    seat_quantity: Math.max(1, numOr(sub.seat_quantity, 1)),
    meters,
    invoices,
    abuse_locked: bool(lockObj.locked ?? root.abuse_locked) ?? false,
    abuse_reason: str(lockObj, "reason") || str(root, "abuse_reason"),
    refund_notes: refundNotes,
  };
}

export function W7CommercialOpsPanel({
  client = api,
  revoke,
  refreshKey = 0,
}: {
  client?: AdminPanelClient;
  revoke?: () => void;
  refreshKey?: number;
}) {
  const [orgIdInput, setOrgIdInput] = useState("");
  const [refundOrgId, setRefundOrgId] = useState("");
  const [orgState, setOrgState] = useState<
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "disabled" }
    | { kind: "error"; message: string }
    | { kind: "ready"; data: W7OrgSnapshot }
  >({ kind: "idle" });

  const [funnelState, setFunnelState] = useState<PanelState<W7FunnelDetailedStageRow[]>>({
    kind: "loading",
  });
  const [invoiceId, setInvoiceId] = useState("");
  const [dodoRef, setDodoRef] = useState("");
  const [amountCents, setAmountCents] = useState("800");
  const [refundReason, setRefundReason] = useState("");
  const [lockReason, setLockReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  const loadFunnel = useCallback(
    (signal?: AbortSignal) => {
      setFunnelState({ kind: "loading" });
      void client
        .get("w7/analytics/funnel", signal)
        .then((res) => {
          if (signal?.aborted) return;
          setFunnelState({ kind: "ready", data: normalizeW7FunnelDetailed(res) });
        })
        .catch((err: unknown) => {
          if (signal?.aborted) return;
          if (err instanceof ApiError && err.denied) {
            if (revoke) revoke();
            else setFunnelState({ kind: "disabled" });
          } else if (err instanceof ApiError && isW7AdminFeatureDisabled(err)) {
            setFunnelState({ kind: "disabled" });
          } else {
            setFunnelState({ kind: "unavailable" });
          }
        });
    },
    [client, revoke],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadFunnel(controller.signal);
    return () => controller.abort();
  }, [loadFunnel, refreshKey]);

  const lookupOrg = async (targetOrgId: string) => {
    const trimmed = targetOrgId.trim();
    if (!trimmed) return;
    setOrgState({ kind: "loading" });
    setNotice("");
    try {
      const res = await client.get("w7/orgs/" + encodeURIComponent(trimmed));
      setOrgState({ kind: "ready", data: normalizeW7OrgSnapshot(res, trimmed) });
      setRefundOrgId(trimmed);
    } catch (err) {
      if (err instanceof ApiError && err.denied) {
        if (revoke) revoke();
        else setOrgState({ kind: "disabled" });
      } else if (err instanceof ApiError && isW7AdminFeatureDisabled(err)) {
        setOrgState({ kind: "disabled" });
      } else if (err instanceof ApiError && err.status === 404 && err.code === "NOT_FOUND") {
        setOrgState({
          kind: "error",
          message: err.serverMessage || "Organization was not found.",
        });
      } else {
        setOrgState({
          kind: "error",
          message:
            (err instanceof ApiError && err.serverMessage) ||
            "Could not load organization commercial record.",
        });
      }
    }
  };

  const handleLookupSubmit = (e: FormEvent) => {
    e.preventDefault();
    void lookupOrg(orgIdInput);
  };

  const handleRefundNoteSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const targetOrg = refundOrgId.trim() || (orgState.kind === "ready" ? orgState.data.org_id : "");
    if (!targetOrg || !invoiceId.trim() || !dodoRef.trim() || !refundReason.trim()) return;
    setBusy(true);
    setNotice("");
    try {
      await client.change(
        `w7/orgs/${encodeURIComponent(targetOrg)}/refund-notes`,
        {
          invoice_id: invoiceId.trim(),
          dodo_reference: dodoRef.trim(),
          amount_cents: Math.max(0, Number.parseInt(amountCents, 10) || 0),
          reason: refundReason.trim(),
        },
        crypto.randomUUID(),
      );
      setInvoiceId("");
      setDodoRef("");
      setRefundReason("");
      setNotice("Manual refund note recorded (funds settle in Dodo Payments).");
      await lookupOrg(targetOrg);
    } catch (err) {
      if (err instanceof ApiError && err.denied && revoke) revoke();
      else setNotice("Could not record manual refund note.");
    } finally {
      setBusy(false);
    }
  };

  const handleAbuseLockToggle = async (lockNext: boolean) => {
    const targetOrg = orgState.kind === "ready" ? orgState.data.org_id : orgIdInput.trim();
    if (!targetOrg) return;
    setBusy(true);
    setNotice("");
    try {
      await client.change(
        `w7/orgs/${encodeURIComponent(targetOrg)}/abuse-lock`,
        {
          locked: lockNext,
          reason: lockReason.trim() || (lockNext ? "Abuse policy hold" : "Hold cleared"),
        },
        crypto.randomUUID(),
      );
      setLockReason("");
      setNotice(lockNext ? "Organization abuse lock applied." : "Organization abuse lock cleared.");
      await lookupOrg(targetOrg);
    } catch (err) {
      if (err instanceof ApiError && err.denied && revoke) revoke();
      else setNotice("Could not update organization abuse lock.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "grid", gap: "18px" }}>
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}

      {/* Org Lookup */}
      <section className="panel listPanel" aria-labelledby="w7-admin-lookup-heading">
        <div className="panelHead">
          <div>
            <p className="eyebrow">W7-6 COMMERCIAL OPS</p>
            <h2 id="w7-admin-lookup-heading">Organization billing &amp; abuse lookup</h2>
          </div>
          {orgState.kind === "ready" && (
            <div className="buttonRow">
              <span className="softpill">{orgState.data.plan_code}</span>
              <span className="softpill">{orgState.data.status}</span>
              <span className="softpill">
                {orgState.data.abuse_locked ? "Abuse locked" : "Open"}
              </span>
            </div>
          )}
        </div>

        <form onSubmit={handleLookupSubmit} className="filters">
          <label>
            Organization ID
            <input
              value={orgIdInput}
              onChange={(e) => setOrgIdInput(e.target.value)}
              placeholder="org_..."
              maxLength={128}
            />
          </label>
          <button type="submit" className="primary" disabled={busy || !orgIdInput.trim()}>
            Lookup Org
          </button>
        </form>

        {orgState.kind === "loading" && <p className="emptyText">Loading organization…</p>}
        {orgState.kind === "disabled" && <p className="emptyText">Not enabled on this workspace</p>}
        {orgState.kind === "error" && <p role="alert">{orgState.message}</p>}
        {orgState.kind === "ready" && (
          <div style={{ display: "grid", gap: "14px" }}>
            <div className="detailRow">
              <div>
                <b>
                  {orgState.data.org_id} · {orgState.data.plan_code} ({orgState.data.seat_quantity}{" "}
                  seats)
                </b>
                <small>
                  {orgState.data.abuse_locked
                    ? `Locked: ${orgState.data.abuse_reason || "Abuse hold"}`
                    : "No active abuse lock"}
                </small>
              </div>
              <div className="buttonRow">
                <input
                  aria-label="Abuse lock reason"
                  value={lockReason}
                  onChange={(e) => setLockReason(e.target.value)}
                  placeholder="Lock/unlock reason"
                  maxLength={200}
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAbuseLockToggle(!orgState.data.abuse_locked)}
                >
                  {orgState.data.abuse_locked ? "Unlock Org" : "Abuse Lock Org"}
                </button>
              </div>
            </div>

            {orgState.data.meters.length > 0 && (
              <div role="region" aria-label="Org usage meters" className="tableWrap" tabIndex={0}>
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Meter</th>
                      <th scope="col">Used</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orgState.data.meters.map((m) => (
                      <tr key={m.metric}>
                        <td>{humanize(m.metric)}</td>
                        <td>{number(m.value)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {orgState.data.invoices.length > 0 && (
              <div role="region" aria-label="Org invoices" className="tableWrap" tabIndex={0}>
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Invoice</th>
                      <th scope="col">Amount (cents)</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orgState.data.invoices.map((inv) => (
                      <tr key={inv.id}>
                        <td>{inv.id}</td>
                        <td>{number(inv.amount_cents)}</td>
                        <td>{inv.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {orgState.data.refund_notes.length > 0 && (
              <div
                role="region"
                aria-label="Manual refund notes"
                className="tableWrap"
                tabIndex={0}
              >
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Invoice</th>
                      <th scope="col">Dodo Ref</th>
                      <th scope="col">Amount (cents)</th>
                      <th scope="col">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orgState.data.refund_notes.map((rn) => (
                      <tr key={rn.id}>
                        <td>{rn.invoice_id}</td>
                        <td>{rn.dodo_reference}</td>
                        <td>{number(rn.amount_cents)}</td>
                        <td>{rn.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Record-only Manual Refund Note */}
      <section className="panel listPanel" aria-labelledby="w7-admin-refund-heading">
        <div className="panelHead">
          <div>
            <p className="eyebrow">RECORD-ONLY REFUND LEDGER</p>
            <h2 id="w7-admin-refund-heading">Manual refund note</h2>
          </div>
          <span className="softpill">Real funds execute in Dodo</span>
        </div>
        <form onSubmit={(e) => void handleRefundNoteSubmit(e)} className="filters">
          <label>
            Organization ID
            <input
              aria-label="Refund Organization ID"
              value={refundOrgId}
              onChange={(e) => setRefundOrgId(e.target.value)}
              placeholder="org_..."
              maxLength={128}
            />
          </label>
          <label>
            Invoice ID
            <input
              value={invoiceId}
              onChange={(e) => setInvoiceId(e.target.value)}
              placeholder="inv_..."
              maxLength={128}
            />
          </label>
          <label>
            Dodo Reference
            <input
              value={dodoRef}
              onChange={(e) => setDodoRef(e.target.value)}
              placeholder="dodo_ref_..."
              maxLength={128}
            />
          </label>
          <label>
            Amount (cents)
            <input
              type="number"
              min={0}
              value={amountCents}
              onChange={(e) => setAmountCents(e.target.value)}
            />
          </label>
          <label>
            Reason
            <input
              value={refundReason}
              onChange={(e) => setRefundReason(e.target.value)}
              placeholder="14-day support refund"
              maxLength={200}
            />
          </label>
          <button
            type="submit"
            className="primary"
            disabled={
              busy ||
              !(refundOrgId.trim() || (orgState.kind === "ready" && orgState.data.org_id)) ||
              !invoiceId.trim() ||
              !dodoRef.trim() ||
              !refundReason.trim()
            }
          >
            Record Refund Note
          </button>
        </form>
      </section>

      {/* First-Party Privacy Funnel Analytics */}
      <section className="panel listPanel" aria-labelledby="w7-admin-funnel-heading">
        <div className="panelHead">
          <div>
            <p className="eyebrow">W7-7 PRIVACY ANALYTICS</p>
            <h2 id="w7-admin-funnel-heading">Product funnel (hashed org buckets)</h2>
          </div>
          {funnelState.kind === "disabled" && (
            <span className="softpill">Not enabled on this workspace</span>
          )}
          {funnelState.kind === "unavailable" && <span className="softpill">Unavailable</span>}
        </div>
        {funnelState.kind === "ready" &&
          (funnelState.data.length === 0 ? (
            <p className="emptyText">No funnel events recorded yet.</p>
          ) : (
            (() => {
              const showUniqueOrgs = funnelState.data.some((row) => row.unique_orgs !== null);
              return (
                <div
                  role="region"
                  aria-label="Product funnel table"
                  className="tableWrap"
                  tabIndex={0}
                >
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Stage</th>
                        {showUniqueOrgs && <th scope="col">Unique orgs</th>}
                        <th scope="col">{showUniqueOrgs ? "Events" : "Count"}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {funnelState.data.map((row) => (
                        <tr key={row.stage}>
                          <td>{humanize(row.stage)}</td>
                          {showUniqueOrgs && (
                            <td>{row.unique_orgs !== null ? number(row.unique_orgs) : "—"}</td>
                          )}
                          <td>{number(row.count)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            })()
          ))}
      </section>
    </div>
  );
}

export default W7CommercialOpsPanel;
