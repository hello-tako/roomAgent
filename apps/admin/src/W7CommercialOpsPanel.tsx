import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { ConfirmDialog, type ConfirmDialogTone } from "@ai-company/ui/ConfirmDialog";
import { clampSeats, PLANS, type PlanTier } from "../../../packages/domain/src/plans";
import { api, ApiError, bool, humanize, isRow, str, type Row } from "./api";
import type { AdminPanelClient } from "./views";

type PanelState<T> =
  | { kind: "loading" }
  | { kind: "disabled" }
  | { kind: "denied"; status?: number }
  | { kind: "unavailable" }
  | { kind: "ready"; data: T };

type CommercialTab = "orgs" | "leads";
type OrgStatusFilter = "all" | "active" | "trialing" | "past_due" | "free";
type LeadStatus = "new" | "contacted" | "qualified" | "closed";
type LeadStatusFilter = "all" | LeadStatus;
type PendingConfirm =
  | {
      kind: "abuse-lock";
      orgId: string;
      orgName: string;
      lockNext: boolean;
      reason: string;
    }
  | {
      kind: "retry-dodo-cancel";
      orgId: string;
      orgName: string;
    };

const MODAL_FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex="0"]';

function AccessibleModal({
  labelledBy,
  testId,
  busy,
  initialFocusRef,
  onClose,
  children,
}: {
  labelledBy: string;
  testId: string;
  busy: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const requestClose = useEffectEvent(() => {
    if (!busy) onClose();
  });

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const previousFocus = document.activeElement as HTMLElement | null;
    const getFocusable = () =>
      dialogRef.current?.querySelectorAll?.<HTMLElement>(MODAL_FOCUSABLE_SELECTOR);

    const initial = initialFocusRef?.current;
    if (
      initial &&
      !("disabled" in initial && Boolean((initial as { disabled?: boolean }).disabled))
    ) {
      initial.focus?.();
    } else {
      const first = getFocusable()?.[0];
      if (first) first.focus?.();
      else dialogRef.current?.focus?.();
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault?.();
        requestClose();
        return;
      }
      if (event.key === "Tab") {
        const nodes = getFocusable();
        if (!nodes || nodes.length === 0) {
          event.preventDefault?.();
          dialogRef.current?.focus?.();
          return;
        }
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (!first || !last) return;
        const active = document.activeElement;
        if (dialogRef.current?.contains && !dialogRef.current.contains(active)) {
          event.preventDefault?.();
          (event.shiftKey ? last : first).focus?.();
        } else if (event.shiftKey && active === first) {
          event.preventDefault?.();
          last.focus?.();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault?.();
          first.focus?.();
        }
      }
    };

    window.addEventListener?.("keydown", handleKeyDown);
    return () => {
      window.removeEventListener?.("keydown", handleKeyDown);
      previousFocus?.focus?.();
    };
  }, [initialFocusRef]);

  const overlayStyle: CSSProperties = {
    position: "fixed",
    inset: 0,
    zIndex: 50,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "16px",
  };

  const backdropStyle: CSSProperties = {
    position: "fixed",
    inset: 0,
    backgroundColor: "var(--k-backdrop)",
    backdropFilter: "blur(4px)",
    WebkitBackdropFilter: "blur(4px)",
  };

  const panelStyle: CSSProperties = {
    position: "relative",
    zIndex: 10,
    width: "100%",
    maxWidth: "560px",
    maxHeight: "90vh",
    overflowY: "auto",
    padding: "24px",
    borderRadius: "var(--k-radius-xl)",
    border: "1px solid var(--k-border)",
    backgroundColor: "var(--k-surface)",
    color: "var(--k-text)",
    boxShadow: "var(--k-shadow-modal)",
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-busy={busy || undefined}
      data-testid={testId}
      className="fixed inset-0 z-50"
      style={overlayStyle}
    >
      <div
        aria-hidden="true"
        data-testid={`${testId}-backdrop`}
        className="fixed inset-0"
        style={backdropStyle}
        onClick={() => {
          if (!busy) onClose();
        }}
      />
      <section className="panel" style={panelStyle}>
        {children}
      </section>
    </div>
  );
}

const LEAD_STATUS_OPTIONS: ReadonlyArray<LeadStatus> = ["new", "contacted", "qualified", "closed"];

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
  conversion_from_prev_pct?: number | null;
};

export type CommercialOrgRow = {
  id: string;
  org_id: string;
  name: string;
  slug: string;
  owner_email: string;
  plan_tier: string;
  status: string;
  seats: number;
  locked: boolean;
  dodo_cancel_pending: number;
  trial_ends_at: string;
  current_period_end: string;
};

export type CommercialLeadRow = {
  id: string;
  org_id: string | null;
  contact_name: string;
  company: string;
  team_size: number;
  status: LeadStatus;
  message: string;
  created_at: string;
  has_encrypted_email: boolean;
};

export type W7OrgSnapshot = {
  org_id: string;
  name?: string;
  owner_email?: string;
  plan_code: string;
  plan_tier?: string;
  status: string;
  seat_quantity: number;
  dodo_cancel_pending?: number;
  trial_ends_at?: string;
  current_period_end?: string;
  meters: Array<{ metric: string; value: number }>;
  invoices: Array<{
    id: string;
    amount_cents: number;
    total_cents?: number | null;
    status: string;
    created_at: string;
  }>;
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
      ...(typeof r.conversion_from_prev_pct === "number" &&
      Number.isFinite(r.conversion_from_prev_pct)
        ? { conversion_from_prev_pct: r.conversion_from_prev_pct }
        : {}),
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

function normalizeCommercialOrgs(raw: unknown): CommercialOrgRow[] {
  const root = isRow(raw) ? raw : {};
  if (!Array.isArray(root.items)) return [];
  return root.items.filter(isRow).map((r) => {
    const id = str(r, "id") || str(r, "org_id");
    const seats = Math.max(1, numOr(r.seats ?? r.seat_quantity, 1));
    return {
      id,
      org_id: str(r, "org_id") || id,
      name: str(r, "name") || id,
      slug: str(r, "slug"),
      owner_email: str(r, "owner_email"),
      plan_tier: str(r, "plan_tier") || str(r, "plan_code") || "free",
      status: str(r, "status") || "free",
      seats,
      locked: bool(r.locked) ?? false,
      dodo_cancel_pending: bool(r.dodo_cancel_pending) ? 1 : 0,
      trial_ends_at: str(r, "trial_ends_at"),
      current_period_end: str(r, "current_period_end"),
    };
  });
}

function normalizeLeadStatus(raw: string): LeadStatus {
  const v = raw.trim().toLowerCase();
  if (v === "contacted" || v === "qualified" || v === "closed") return v;
  return "new";
}

function normalizeCommercialLeads(raw: unknown): CommercialLeadRow[] {
  const root = isRow(raw) ? raw : {};
  if (!Array.isArray(root.items)) return [];
  return root.items.filter(isRow).map((r) => ({
    id: str(r, "id"),
    org_id: typeof r.org_id === "string" && r.org_id ? r.org_id : null,
    contact_name: str(r, "contact_name"),
    company: str(r, "company") || str(r, "company_name"),
    team_size: Math.max(1, numOr(r.team_size ?? r.requested_seats, 1)),
    status: normalizeLeadStatus(str(r, "status")),
    message: str(r, "message") || str(r, "notes"),
    created_at: str(r, "created_at"),
    has_encrypted_email: bool(r.has_encrypted_email) ?? false,
  }));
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
  const invoices = rowListProp(root, ["invoices"]).map((inv) => {
    const totalCents =
      typeof inv.total_cents === "number" && Number.isFinite(inv.total_cents)
        ? inv.total_cents
        : null;
    return {
      id: str(inv, "dodo_invoice_id") || str(inv, "id"),
      amount_cents: numOr(inv.amount_cents, 0),
      ...(totalCents !== null ? { total_cents: totalCents } : {}),
      status: str(inv, "status") || "unknown",
      created_at: str(inv, "created_at"),
    };
  });
  const lockObj = isRow(root.abuse_lock) ? root.abuse_lock : {};
  const platformControls = isRow(root.platform_controls) ? root.platform_controls : {};
  const abuseLocked = bool(lockObj.locked ?? root.abuse_locked) === true;
  const platformLocked = bool(platformControls.locked) === true;
  const refundNotes = rowListProp(root, ["refund_notes"]).map((n) => ({
    id: str(n, "id"),
    invoice_id: str(n, "invoice_id"),
    dodo_reference: str(n, "dodo_reference"),
    amount_cents: numOr(n.amount_cents, 0),
    reason: str(n, "reason"),
    created_at: str(n, "created_at"),
  }));
  const cancelPending = bool(sub.dodo_cancel_pending ?? root.dodo_cancel_pending) ? 1 : 0;
  return {
    org_id: str(org, "id") || str(root, "org_id") || fallbackOrgId,
    name: str(org, "name") || undefined,
    owner_email: str(org, "owner_email") || undefined,
    plan_code: str(sub, "plan_code") || "free",
    plan_tier: str(sub, "plan_tier") || str(sub, "plan_code") || "free",
    status: str(sub, "status") || "free",
    seat_quantity: Math.max(1, numOr(sub.seat_quantity ?? sub.seats, 1)),
    dodo_cancel_pending: cancelPending,
    trial_ends_at: str(sub, "trial_ends_at") || undefined,
    current_period_end: str(sub, "current_period_end") || undefined,
    meters,
    invoices,
    abuse_locked: abuseLocked || platformLocked,
    abuse_reason: abuseLocked
      ? str(lockObj, "reason") || str(root, "abuse_reason")
      : platformLocked
        ? "Platform control lock"
        : str(lockObj, "reason") || str(root, "abuse_reason"),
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
  const [activeTab, setActiveTab] = useState<CommercialTab>("orgs");
  const [orgIdInput, setOrgIdInput] = useState("");
  const [refundOrgId, setRefundOrgId] = useState("");
  const [orgState, setOrgState] = useState<
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "disabled" }
    | { kind: "error"; message: string }
    | { kind: "ready"; data: W7OrgSnapshot }
  >({ kind: "idle" });

  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<OrgStatusFilter>("all");
  const [orgsState, setOrgsState] = useState<PanelState<CommercialOrgRow[]>>({ kind: "loading" });

  const [leadStatusFilter, setLeadStatusFilter] = useState<LeadStatusFilter>("all");
  const [leadsState, setLeadsState] = useState<PanelState<CommercialLeadRow[]>>({
    kind: "loading",
  });
  const [revealedEmails, setRevealedEmails] = useState<Record<string, string>>({});

  const [commercialFunnel, setCommercialFunnel] = useState<W7FunnelDetailedStageRow[]>([]);
  const [funnelState, setFunnelState] = useState<PanelState<W7FunnelDetailedStageRow[]>>({
    kind: "loading",
  });

  const [invoiceId, setInvoiceId] = useState("");
  const [dodoRef, setDodoRef] = useState("");
  const [amountCents, setAmountCents] = useState("800");
  const [refundReason, setRefundReason] = useState("");
  const [lockReason, setLockReason] = useState("");

  const [trialTarget, setTrialTarget] = useState<{ org_id: string; name: string } | null>(null);
  const [trialDays, setTrialDays] = useState("14");
  const [trialPlan, setTrialPlan] = useState<"pro" | "team">("pro");
  const [trialReason, setTrialReason] = useState("");

  const [overrideTarget, setOverrideTarget] = useState<{
    org_id: string;
    name: string;
    seats: number;
    plan_tier: string;
  } | null>(null);
  const [overridePlan, setOverridePlan] = useState<"free" | "pro" | "team">("pro");
  const [overrideSeats, setOverrideSeats] = useState("1");
  const [overrideExpiresAt, setOverrideExpiresAt] = useState("");
  const [overrideReason, setOverrideReason] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const trialDaysRef = useRef<HTMLInputElement>(null);
  const overridePlanRef = useRef<HTMLSelectElement>(null);

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  const loadCommercialFunnel = useCallback(
    (signal?: AbortSignal) => {
      void client
        .get("commercial/funnel", signal)
        .then((res) => {
          if (signal?.aborted) return;
          if (!isRow(res) || !Array.isArray(res.stages)) {
            setCommercialFunnel([]);
            return;
          }
          setCommercialFunnel(normalizeW7FunnelDetailed(res));
        })
        .catch((err: unknown) => {
          if (signal?.aborted) return;
          if (err instanceof ApiError && err.denied) {
            revoke?.();
          } else {
            setCommercialFunnel([]);
          }
        });
    },
    [client, revoke],
  );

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

  const loadOrgs = useCallback(
    (q: string, status: OrgStatusFilter, signal?: AbortSignal) => {
      setOrgsState({ kind: "loading" });
      const params = new URLSearchParams();
      if (q.trim()) params.set("q", q.trim());
      if (status !== "all") params.set("status", status);
      const qs = params.toString();
      const route = qs ? `commercial/orgs?${qs}` : "commercial/orgs";
      void client
        .get(route, signal)
        .then((res) => {
          if (signal?.aborted) return;
          if (!isRow(res) || !Array.isArray(res.items)) {
            setOrgsState({ kind: "ready", data: [] });
            return;
          }
          setOrgsState({ kind: "ready", data: normalizeCommercialOrgs(res) });
        })
        .catch((err: unknown) => {
          if (signal?.aborted) return;
          if (err instanceof ApiError && err.denied) {
            if (revoke) revoke();
            else setOrgsState({ kind: "denied", status: err.status });
          } else if (err instanceof ApiError && err.status === 404) {
            setOrgsState({ kind: "unavailable" });
          } else {
            setOrgsState({ kind: "unavailable" });
          }
        });
    },
    [client, revoke],
  );

  const loadLeads = useCallback(
    (status: LeadStatusFilter, signal?: AbortSignal) => {
      setLeadsState({ kind: "loading" });
      const route =
        status === "all"
          ? "commercial/leads"
          : `commercial/leads?status=${encodeURIComponent(status)}`;
      void client
        .get(route, signal)
        .then((res) => {
          if (signal?.aborted) return;
          if (!isRow(res) || !Array.isArray(res.items)) {
            setLeadsState({ kind: "ready", data: [] });
            return;
          }
          setLeadsState({ kind: "ready", data: normalizeCommercialLeads(res) });
        })
        .catch((err: unknown) => {
          if (signal?.aborted) return;
          if (err instanceof ApiError && err.denied) {
            if (revoke) revoke();
            else setLeadsState({ kind: "denied", status: err.status });
          } else {
            setLeadsState({ kind: "unavailable" });
          }
        });
    },
    [client, revoke],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadCommercialFunnel(controller.signal);
    loadFunnel(controller.signal);
    loadOrgs("", "all", controller.signal);
    return () => controller.abort();
  }, [loadCommercialFunnel, loadFunnel, loadOrgs, refreshKey]);

  const handleTabSwitch = (next: CommercialTab) => {
    setActiveTab(next);
    if (next === "leads") {
      loadLeads(leadStatusFilter);
    }
  };

  const lookupOrg = async (targetOrgId: string, options?: { preserveNotice?: boolean }) => {
    const trimmed = targetOrgId.trim();
    if (!trimmed) return;
    setOrgState({ kind: "loading" });
    if (!options?.preserveNotice) setNotice("");
    try {
      const res = await client.get("commercial/orgs/" + encodeURIComponent(trimmed));
      setOrgState({ kind: "ready", data: normalizeW7OrgSnapshot(res, trimmed) });
      setRefundOrgId(trimmed);
    } catch (err) {
      if (err instanceof ApiError && err.denied) {
        if (revoke) revoke();
        else setOrgState({ kind: "disabled" });
      } else if (err instanceof ApiError && err.status === 404 && err.code === "FEATURE_DISABLED") {
        setOrgState({ kind: "disabled" });
      } else if (err instanceof ApiError && err.status === 404) {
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

  const inspectCommercialOrg = async (
    targetOrgId: string,
    options?: { preserveNotice?: boolean },
  ) => {
    const trimmed = targetOrgId.trim();
    if (!trimmed) return;
    setOrgIdInput(trimmed);
    await lookupOrg(trimmed, options);
  };

  const handleLookupSubmit = (e: FormEvent) => {
    e.preventDefault();
    void lookupOrg(orgIdInput);
  };

  const handleDirectorySearch = (e: FormEvent) => {
    e.preventDefault();
    loadOrgs(searchQuery, statusFilter);
  };

  const handleStatusFilterChange = (next: OrgStatusFilter) => {
    setStatusFilter(next);
    loadOrgs(searchQuery, next);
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
      await lookupOrg(targetOrg, { preserveNotice: true });
    } catch (err) {
      if (err instanceof ApiError && err.denied && revoke) revoke();
      else setNotice("Could not record manual refund note.");
    } finally {
      setBusy(false);
    }
  };

  const handleAbuseLockToggle = async (
    lockNext: boolean,
    explicitOrgId?: string,
    explicitReason?: string,
  ) => {
    const targetOrg =
      explicitOrgId?.trim() ||
      (orgState.kind === "ready" ? orgState.data.org_id : orgIdInput.trim());
    if (!targetOrg) return;
    const reason =
      explicitReason?.trim() ||
      lockReason.trim() ||
      (lockNext ? "Abuse policy hold" : "Hold cleared");
    setBusy(true);
    setNotice("");
    try {
      await client.change(
        `w7/orgs/${encodeURIComponent(targetOrg)}/abuse-lock`,
        {
          locked: lockNext,
          reason,
        },
        crypto.randomUUID(),
      );
      setLockReason("");
      setNotice(lockNext ? "Organization abuse lock applied." : "Organization abuse lock cleared.");
      await lookupOrg(targetOrg, { preserveNotice: true });
    } catch (err) {
      if (err instanceof ApiError && err.denied && revoke) revoke();
      else setNotice("Could not update organization abuse lock.");
    } finally {
      setBusy(false);
    }
  };

  const openTrialModal = (orgId: string, name: string) => {
    setTrialTarget({ org_id: orgId, name });
    setTrialDays("14");
    setTrialPlan("pro");
    setTrialReason("");
    setOverrideTarget(null);
  };

  const handleGrantTrialSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!trialTarget) return;
    const days = Number.parseInt(trialDays, 10);
    const reason = trialReason.trim();
    if (!Number.isInteger(days) || days < 1 || days > 90 || reason.length < 5) return;
    setBusy(true);
    setNotice("");
    try {
      await client.change(
        `orgs/${encodeURIComponent(trialTarget.org_id)}/grant-trial`,
        { days, plan_tier: trialPlan, reason },
        crypto.randomUUID(),
      );
      const updatedId = trialTarget.org_id;
      setTrialTarget(null);
      setTrialReason("");
      setNotice(`Granted ${days}-day ${trialPlan} trial to ${updatedId}.`);
      loadOrgs(searchQuery, statusFilter);
      if (orgState.kind === "ready" && orgState.data.org_id === updatedId) {
        await inspectCommercialOrg(updatedId, { preserveNotice: true });
      }
    } catch (err) {
      if (err instanceof ApiError && err.denied) revoke?.();
      else setNotice("Could not grant trial.");
    } finally {
      setBusy(false);
    }
  };

  const openOverrideModal = (orgId: string, name: string, planTier: string, seats: number) => {
    const normalized: PlanTier =
      planTier === "team" ? "team" : planTier === "free" ? "free" : "pro";
    const clamped = clampSeats(normalized, Math.max(1, seats));
    setOverrideTarget({ org_id: orgId, name, seats: clamped, plan_tier: normalized });
    setOverridePlan(normalized);
    setOverrideSeats(String(clamped));
    setOverrideExpiresAt("");
    setOverrideReason("");
    setTrialTarget(null);
  };

  const handleOverridePlanSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!overrideTarget) return;
    const bounds = PLANS[overridePlan];
    const seats = Number.parseInt(overrideSeats, 10);
    const reason = overrideReason.trim();
    if (
      !Number.isInteger(seats) ||
      seats < bounds.minSeats ||
      seats > bounds.maxSeats ||
      reason.length < 5
    ) {
      return;
    }
    setBusy(true);
    setNotice("");
    try {
      const payload: Record<string, unknown> = {
        plan_tier: overridePlan,
        seats,
        reason,
      };
      if (overrideExpiresAt.trim()) payload.expires_at = overrideExpiresAt.trim();
      await client.change(
        `orgs/${encodeURIComponent(overrideTarget.org_id)}/override-plan`,
        payload,
        crypto.randomUUID(),
      );
      const updatedId = overrideTarget.org_id;
      setOverrideTarget(null);
      setOverrideReason("");
      setNotice(`Updated plan override to ${overridePlan} (${seats} seats) for ${updatedId}.`);
      loadOrgs(searchQuery, statusFilter);
      if (orgState.kind === "ready" && orgState.data.org_id === updatedId) {
        await inspectCommercialOrg(updatedId, { preserveNotice: true });
      }
    } catch (err) {
      if (err instanceof ApiError && err.denied) revoke?.();
      else setNotice((err instanceof ApiError && err.serverMessage) || "Could not override plan.");
    } finally {
      setBusy(false);
    }
  };

  const handleRetryDodoCancel = async (orgId: string) => {
    setBusy(true);
    setNotice("");
    try {
      await client.change(
        `orgs/${encodeURIComponent(orgId)}/retry-dodo-cancel`,
        { reason: "Manual retry from Commercial Ops" },
        crypto.randomUUID(),
      );
      setNotice(`Queued Dodo cancellation retry for ${orgId}.`);
      loadOrgs(searchQuery, statusFilter);
    } catch (err) {
      if (err instanceof ApiError && err.denied) revoke?.();
      else setNotice("Could not retry Dodo cancellation.");
    } finally {
      setBusy(false);
    }
  };

  const handleRevealLeadEmail = async (leadId: string) => {
    setBusy(true);
    setNotice("");
    try {
      const res = await client.change(
        `commercial/leads/${encodeURIComponent(leadId)}/reveal`,
        { reason: "Admin commercial ops review" },
        crypto.randomUUID(),
      );
      if (isRow(res) && typeof res.contact_email === "string") {
        const revealed = res.contact_email;
        setRevealedEmails((prev) => ({ ...prev, [leadId]: revealed }));
        setNotice(`Revealed email for lead ${leadId} (audit logged).`);
      }
    } catch (err) {
      if (err instanceof ApiError && err.denied) revoke?.();
      else setNotice("Could not reveal lead email.");
    } finally {
      setBusy(false);
    }
  };

  const handleLeadStatusChange = async (leadId: string, nextStatus: LeadStatus) => {
    const patchFn = client.patch;
    if (!patchFn) return;
    setBusy(true);
    setNotice("");
    try {
      await patchFn(
        `commercial/leads/${encodeURIComponent(leadId)}`,
        { status: nextStatus },
        crypto.randomUUID(),
      );
      setLeadsState((prev) =>
        prev.kind === "ready"
          ? {
              kind: "ready",
              data: prev.data.map((lead) =>
                lead.id === leadId ? { ...lead, status: nextStatus } : lead,
              ),
            }
          : prev,
      );
      setNotice(`Updated lead ${leadId} status to ${nextStatus}.`);
    } catch (err) {
      if (err instanceof ApiError && err.denied) revoke?.();
      else setNotice("Could not update lead status.");
    } finally {
      setBusy(false);
    }
  };

  const parsedTrialDays = Number.parseInt(trialDays, 10);
  const trialValid =
    Number.isInteger(parsedTrialDays) &&
    parsedTrialDays >= 1 &&
    parsedTrialDays <= 90 &&
    trialReason.trim().length >= 5;
  const overrideBounds = PLANS[overridePlan];
  const parsedOverrideSeats = Number.parseInt(overrideSeats, 10);
  const overrideValid =
    Number.isInteger(parsedOverrideSeats) &&
    parsedOverrideSeats >= overrideBounds.minSeats &&
    parsedOverrideSeats <= overrideBounds.maxSeats &&
    overrideReason.trim().length >= 5;

  const confirmTone: ConfirmDialogTone =
    pendingConfirm?.kind === "abuse-lock" && pendingConfirm.lockNext ? "danger" : "warning";
  const confirmTitle =
    pendingConfirm?.kind === "abuse-lock"
      ? pendingConfirm.lockNext
        ? "Abuse lock organization?"
        : "Unlock organization?"
      : pendingConfirm?.kind === "retry-dodo-cancel"
        ? "Retry Dodo cancellation?"
        : "";
  const confirmLabel =
    pendingConfirm?.kind === "abuse-lock"
      ? pendingConfirm.lockNext
        ? "Confirm Abuse Lock"
        : "Confirm Unlock Org"
      : pendingConfirm?.kind === "retry-dodo-cancel"
        ? "Confirm Retry Cancel"
        : "Confirm";
  const confirmDescription =
    pendingConfirm?.kind === "abuse-lock" ? (
      pendingConfirm.lockNext ? (
        <>
          Locking <strong>{pendingConfirm.orgName}</strong> ({pendingConfirm.orgId}) immediately
          blocks organization access and revokes active sockets. Reason:{" "}
          <strong>{pendingConfirm.reason}</strong>.
        </>
      ) : (
        <>
          Unlocking <strong>{pendingConfirm.orgName}</strong> ({pendingConfirm.orgId}) clears the
          abuse lock and restores organization access. Reason:{" "}
          <strong>{pendingConfirm.reason}</strong>.
        </>
      )
    ) : pendingConfirm?.kind === "retry-dodo-cancel" ? (
      <>
        Queue a manual retry of the pending Dodo Payments subscription cancellation for{" "}
        <strong>{pendingConfirm.orgName}</strong> ({pendingConfirm.orgId}).
      </>
    ) : null;

  return (
    <div style={{ display: "grid", gap: "18px" }}>
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}

      {/* 5-step Live Product Funnel Summary Card */}
      <section className="panel" aria-labelledby="commercial-funnel-summary-heading">
        <div className="panelHead">
          <div>
            <p className="eyebrow">PRODUCT FUNNEL</p>
            <h2 id="commercial-funnel-summary-heading">5-step conversion summary</h2>
          </div>
          <button type="button" onClick={() => loadCommercialFunnel()}>
            Refresh funnel
          </button>
        </div>
        {commercialFunnel.length === 0 ? (
          <p className="emptyText">No funnel metrics available yet.</p>
        ) : (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
              gap: "12px",
            }}
          >
            {commercialFunnel.map((step) => (
              <div
                key={step.stage}
                style={{
                  padding: "12px",
                  borderRadius: "10px",
                  border: "1px solid var(--k-border)",
                }}
              >
                <p className="eyebrow">{humanize(step.stage)}</p>
                <strong style={{ fontSize: "1.4rem", display: "block" }}>
                  {number(step.count)}
                </strong>
                {typeof step.conversion_from_prev_pct === "number" && (
                  <small>{step.conversion_from_prev_pct}% from prior step</small>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Section tabs */}
      <div role="tablist" aria-label="Commercial Ops sections" className="buttonRow">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "orgs"}
          className={activeTab === "orgs" ? "primary" : undefined}
          onClick={() => handleTabSwitch("orgs")}
        >
          Organizations &amp; Billing
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "leads"}
          className={activeTab === "leads" ? "primary" : undefined}
          onClick={() => handleTabSwitch("leads")}
        >
          Contact Sales Leads
        </button>
      </div>

      {activeTab === "orgs" && (
        <>
          {/* Org Lookup (form[0], input[0]) */}
          <section className="panel listPanel" aria-labelledby="w7-admin-lookup-heading">
            <div className="panelHead">
              <div>
                <p className="eyebrow">Commercial Operations</p>
                <h2 id="w7-admin-lookup-heading">Organization billing &amp; abuse lookup</h2>
              </div>
              {orgState.kind === "ready" && (
                <div className="buttonRow">
                  <span className="softpill">{orgState.data.plan_code}</span>
                  <span className="softpill">{orgState.data.status}</span>
                  <span className="softpill">{orgState.data.abuse_locked ? "Locked" : "Open"}</span>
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
            {orgState.kind === "disabled" && (
              <p className="emptyText">Not enabled on this workspace</p>
            )}
            {orgState.kind === "error" && <p role="alert">{orgState.message}</p>}
            {orgState.kind === "ready" && (
              <div style={{ display: "grid", gap: "14px" }}>
                <div className="detailRow">
                  <div>
                    <b>
                      {orgState.data.org_id} · {orgState.data.plan_code} (
                      {orgState.data.seat_quantity} seats)
                    </b>
                    <small>
                      {orgState.data.abuse_locked
                        ? `Locked: ${orgState.data.abuse_reason || "Abuse hold"}`
                        : "No active abuse lock"}
                      {orgState.data.owner_email ? ` · ${orgState.data.owner_email}` : ""}
                    </small>
                  </div>
                  <div className="buttonRow">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        openTrialModal(
                          orgState.data.org_id,
                          orgState.data.name || orgState.data.org_id,
                        )
                      }
                    >
                      Grant Trial
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        openOverrideModal(
                          orgState.data.org_id,
                          orgState.data.name || orgState.data.org_id,
                          orgState.data.plan_tier || orgState.data.plan_code,
                          orgState.data.seat_quantity,
                        )
                      }
                    >
                      Override Plan
                    </button>
                    {orgState.data.dodo_cancel_pending === 1 && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          setPendingConfirm({
                            kind: "retry-dodo-cancel",
                            orgId: orgState.data.org_id,
                            orgName: orgState.data.name || orgState.data.org_id,
                          })
                        }
                      >
                        Retry Dodo Cancel
                      </button>
                    )}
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
                      onClick={() => {
                        const lockNext = !orgState.data.abuse_locked;
                        setPendingConfirm({
                          kind: "abuse-lock",
                          orgId: orgState.data.org_id,
                          orgName: orgState.data.name || orgState.data.org_id,
                          lockNext,
                          reason:
                            lockReason.trim() || (lockNext ? "Abuse policy hold" : "Hold cleared"),
                        });
                      }}
                    >
                      {orgState.data.abuse_locked ? "Unlock Org" : "Abuse Lock Org"}
                    </button>
                  </div>
                </div>

                {orgState.data.meters.length > 0 && (
                  <div
                    role="region"
                    aria-label="Org usage meters"
                    className="tableWrap"
                    tabIndex={0}
                  >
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
                            <td>{number(inv.total_cents ?? inv.amount_cents)}</td>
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

          {/* Record-only Manual Refund Note (form[1]) */}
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

          {/* Organizations Directory Search & Filter (form[2]) */}
          <section className="panel listPanel" aria-labelledby="commercial-orgs-heading">
            <div className="panelHead">
              <div>
                <p className="eyebrow">UNIFIED BILLING DIRECTORY</p>
                <h2 id="commercial-orgs-heading">Search &amp; manage organizations</h2>
              </div>
              {orgsState.kind === "ready" && (
                <span className="softpill">{number(orgsState.data.length)} shown</span>
              )}
            </div>

            <form onSubmit={handleDirectorySearch} className="filters">
              <label>
                Search organizations
                <input
                  aria-label="Search organizations"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Name, slug, org_..., or owner email"
                  maxLength={200}
                />
              </label>
              <label>
                Status
                <select
                  aria-label="Filter by status"
                  value={statusFilter}
                  onChange={(e) => handleStatusFilterChange(e.target.value as OrgStatusFilter)}
                >
                  <option value="all">All</option>
                  <option value="active">Active</option>
                  <option value="trialing">Trialing</option>
                  <option value="past_due">Past due</option>
                  <option value="free">Free</option>
                </select>
              </label>
              <button type="submit" className="primary" disabled={busy}>
                Search
              </button>
            </form>

            {orgsState.kind === "loading" && <p className="emptyText">Loading organizations…</p>}
            {orgsState.kind === "unavailable" && (
              <p className="emptyText">Commercial directory unavailable.</p>
            )}
            {orgsState.kind === "ready" &&
              (orgsState.data.length === 0 ? (
                <p className="emptyText">No matching organizations found.</p>
              ) : (
                <div
                  role="region"
                  aria-label="Commercial organizations table"
                  className="tableWrap"
                  tabIndex={0}
                >
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Organization</th>
                        <th scope="col">Owner</th>
                        <th scope="col">Plan</th>
                        <th scope="col">Status</th>
                        <th scope="col">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {orgsState.data.map((org) => (
                        <tr key={org.id}>
                          <td>
                            <b>{org.name}</b>
                            <div>
                              <small>{org.org_id}</small>
                            </div>
                          </td>
                          <td>{org.owner_email || "—"}</td>
                          <td>
                            {humanize(org.plan_tier)} ({org.seats})
                          </td>
                          <td>
                            <span className="softpill">{humanize(org.status)}</span>
                            {org.locked && <span className="softpill">Locked</span>}
                            {org.dodo_cancel_pending === 1 && (
                              <span className="softpill">Cancel pending</span>
                            )}
                          </td>
                          <td>
                            <div className="buttonRow">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void inspectCommercialOrg(org.org_id)}
                              >
                                Inspect
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => openTrialModal(org.org_id, org.name)}
                              >
                                Grant Trial
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  openOverrideModal(org.org_id, org.name, org.plan_tier, org.seats)
                                }
                              >
                                Override Plan
                              </button>
                              {org.dodo_cancel_pending === 1 && (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    setPendingConfirm({
                                      kind: "retry-dodo-cancel",
                                      orgId: org.org_id,
                                      orgName: org.name || org.org_id,
                                    })
                                  }
                                >
                                  Retry Dodo Cancel
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
          </section>

          {/* Grant Trial Dialog */}
          {trialTarget && (
            <AccessibleModal
              labelledBy="grant-trial-title"
              testId="grant-trial-dialog"
              busy={busy}
              initialFocusRef={trialDaysRef}
              onClose={() => setTrialTarget(null)}
            >
              <div className="panelHead">
                <div>
                  <p className="eyebrow">GRANT TRIAL</p>
                  <h3 id="grant-trial-title">
                    Grant trial to {trialTarget.name} ({trialTarget.org_id})
                  </h3>
                </div>
              </div>
              <form
                onSubmit={(e) => void handleGrantTrialSubmit(e)}
                className="filters"
                style={{ display: "grid", gap: "12px", marginBottom: 0 }}
              >
                <label>
                  Days (1–90)
                  <input
                    ref={trialDaysRef}
                    aria-label="Trial days"
                    type="number"
                    min={1}
                    max={90}
                    value={trialDays}
                    onChange={(e) => setTrialDays(e.target.value)}
                  />
                </label>
                <label>
                  Plan tier
                  <select
                    aria-label="Trial plan tier"
                    value={trialPlan}
                    onChange={(e) => setTrialPlan(e.target.value as "pro" | "team")}
                  >
                    <option value="pro">Pro</option>
                    <option value="team">Team</option>
                  </select>
                </label>
                <label>
                  Reason (required, min 5 chars)
                  <input
                    aria-label="Trial reason"
                    value={trialReason}
                    onChange={(e) => setTrialReason(e.target.value)}
                    placeholder="Support goodwill extension"
                    minLength={5}
                    maxLength={500}
                    required
                  />
                </label>
                <div className="buttonRow" style={{ justifyContent: "flex-end", marginTop: "4px" }}>
                  <button type="button" disabled={busy} onClick={() => setTrialTarget(null)}>
                    Cancel
                  </button>
                  <button type="submit" className="primary" disabled={busy || !trialValid}>
                    Confirm Grant Trial
                  </button>
                </div>
              </form>
            </AccessibleModal>
          )}

          {/* Override Plan Dialog */}
          {overrideTarget && (
            <AccessibleModal
              labelledBy="override-plan-title"
              testId="override-plan-dialog"
              busy={busy}
              initialFocusRef={overridePlanRef}
              onClose={() => setOverrideTarget(null)}
            >
              <div className="panelHead">
                <div>
                  <p className="eyebrow">OVERRIDE PLAN</p>
                  <h3 id="override-plan-title">
                    Override plan for {overrideTarget.name} ({overrideTarget.org_id})
                  </h3>
                </div>
              </div>
              <form
                onSubmit={(e) => void handleOverridePlanSubmit(e)}
                className="filters"
                style={{ display: "grid", gap: "12px", marginBottom: 0 }}
              >
                <label>
                  Plan tier
                  <select
                    ref={overridePlanRef}
                    aria-label="Override plan tier"
                    value={overridePlan}
                    onChange={(e) => {
                      const nextPlan = e.target.value as PlanTier;
                      const currentSeats = Number.parseInt(overrideSeats, 10);
                      setOverridePlan(nextPlan);
                      setOverrideSeats(
                        String(
                          clampSeats(
                            nextPlan,
                            Number.isFinite(currentSeats) ? currentSeats : PLANS[nextPlan].minSeats,
                          ),
                        ),
                      );
                    }}
                  >
                    <option value="free">Free</option>
                    <option value="pro">Pro</option>
                    <option value="team">Team</option>
                  </select>
                </label>
                <label>
                  Seats ({overrideBounds.minSeats}–{overrideBounds.maxSeats})
                  <input
                    aria-label="Override seats"
                    type="number"
                    min={overrideBounds.minSeats}
                    max={overrideBounds.maxSeats}
                    value={overrideSeats}
                    onChange={(e) => setOverrideSeats(e.target.value)}
                  />
                </label>
                <label>
                  Expires at (optional ISO)
                  <input
                    aria-label="Override expires at"
                    value={overrideExpiresAt}
                    onChange={(e) => setOverrideExpiresAt(e.target.value)}
                    placeholder="2027-01-01T00:00:00Z"
                  />
                </label>
                <label>
                  Reason (required, min 5 chars)
                  <input
                    aria-label="Override reason"
                    value={overrideReason}
                    onChange={(e) => setOverrideReason(e.target.value)}
                    placeholder="Comped partner workspace"
                    minLength={5}
                    maxLength={500}
                    required
                  />
                </label>
                <div className="buttonRow" style={{ justifyContent: "flex-end", marginTop: "4px" }}>
                  <button type="button" disabled={busy} onClick={() => setOverrideTarget(null)}>
                    Cancel
                  </button>
                  <button type="submit" className="primary" disabled={busy || !overrideValid}>
                    Confirm Override Plan
                  </button>
                </div>
              </form>
            </AccessibleModal>
          )}

          {/* First-Party Privacy Funnel Analytics */}
          <section className="panel listPanel" aria-labelledby="w7-admin-funnel-heading">
            <div className="panelHead">
              <div>
                <p className="eyebrow">Product Analytics</p>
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
        </>
      )}

      {activeTab === "leads" && (
        <section className="panel listPanel" aria-labelledby="commercial-leads-heading">
          <div className="panelHead">
            <div>
              <p className="eyebrow">ENTERPRISE INTAKE</p>
              <h2 id="commercial-leads-heading">Contact Sales leads</h2>
            </div>
            <div className="buttonRow">
              <select
                aria-label="Filter leads by status"
                value={leadStatusFilter}
                onChange={(e) => {
                  const next = e.target.value as LeadStatusFilter;
                  setLeadStatusFilter(next);
                  loadLeads(next);
                }}
              >
                <option value="all">All statuses</option>
                {LEAD_STATUS_OPTIONS.map((st) => (
                  <option key={st} value={st}>
                    {humanize(st)}
                  </option>
                ))}
              </select>
              <button type="button" disabled={busy} onClick={() => loadLeads(leadStatusFilter)}>
                Refresh leads
              </button>
            </div>
          </div>

          {leadsState.kind === "loading" && <p className="emptyText">Loading leads…</p>}
          {leadsState.kind === "unavailable" && (
            <p className="emptyText">Leads could not be loaded.</p>
          )}
          {leadsState.kind === "ready" &&
            (leadsState.data.length === 0 ? (
              <p className="emptyText">No contact sales leads found.</p>
            ) : (
              <div
                role="region"
                aria-label="Contact sales leads table"
                className="tableWrap"
                tabIndex={0}
              >
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Contact</th>
                      <th scope="col">Company</th>
                      <th scope="col">Team size</th>
                      <th scope="col">Status</th>
                      <th scope="col">Email</th>
                      <th scope="col">Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {leadsState.data.map((lead) => (
                      <tr key={lead.id}>
                        <td>
                          <b>{lead.contact_name || "—"}</b>
                          {lead.message && (
                            <div>
                              <small>{lead.message.slice(0, 120)}</small>
                            </div>
                          )}
                        </td>
                        <td>{lead.company || "—"}</td>
                        <td>{number(lead.team_size)}</td>
                        <td>
                          <select
                            aria-label={`Status for ${lead.id}`}
                            value={lead.status}
                            disabled={busy || !client.patch}
                            onChange={(e) =>
                              void handleLeadStatusChange(lead.id, e.target.value as LeadStatus)
                            }
                          >
                            {LEAD_STATUS_OPTIONS.map((st) => (
                              <option key={st} value={st}>
                                {humanize(st)}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td>
                          {revealedEmails[lead.id] ? (
                            <code>{revealedEmails[lead.id]}</code>
                          ) : lead.has_encrypted_email ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleRevealLeadEmail(lead.id)}
                            >
                              Reveal email
                            </button>
                          ) : (
                            <span>Hash only</span>
                          )}
                        </td>
                        <td>{lead.created_at}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
        </section>
      )}
      <ConfirmDialog
        open={pendingConfirm !== null}
        title={confirmTitle}
        description={confirmDescription}
        confirmLabel={confirmLabel}
        tone={confirmTone}
        busy={busy}
        onCancel={() => {
          if (!busy) setPendingConfirm(null);
        }}
        onConfirm={async () => {
          if (!pendingConfirm) return;
          const current = pendingConfirm;
          try {
            if (current.kind === "abuse-lock") {
              await handleAbuseLockToggle(current.lockNext, current.orgId, current.reason);
            } else {
              await handleRetryDodoCancel(current.orgId);
            }
          } finally {
            setPendingConfirm(null);
          }
        }}
      />
    </div>
  );
}

export default W7CommercialOpsPanel;
