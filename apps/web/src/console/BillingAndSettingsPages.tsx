import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  ApiError,
  cancelOrgDeletion,
  disableTotp,
  errorText,
  executeOrgDeletion,
  getOrgBilling,
  getPrivacyRetention,
  getTotpStatus,
  linkRepo,
  listBillingPlans,
  listInvoices,
  listLinkedRepos,
  listPrivacyExports,
  listWorkspaceMembers,
  mergePrivacyPolicy,
  openBillingPortal,
  requestOrgDeletion,
  requestPrivacyExport,
  setupTotp,
  updateBillingSeats,
  updatePrivacyRetention,
  updateWorkspaceProfile,
  verifyTotp,
  type BillingPlan,
  type Invoice,
  type OrgBilling,
  type OrgDataExportRecord,
  type OrgPrivacyPolicy,
  type TotpSetupResponse,
  type TotpStatus,
  type WorkspaceMember,
} from "../api/kumiro";
import { AgentLogo } from "../shared/agent-logos";
import { CONSOLE_URL, SUPPORT_EMAIL } from "../shared/constants";
import {
  CloudWorktreeIcon,
  FinOpsBreakerIcon,
  MerkleAuditIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { useI18n, type Dictionary } from "../shared/i18n";
import { ConfirmDialog } from "../../../../packages/ui/src/ConfirmDialog";
import { Badge, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";
import { triggerFileDownload } from "./PullRequestsAndGovernancePages";

function formatLocalizedPlan(planCode: string, t: Dictionary): string {
  const normalized = planCode.toLowerCase();
  const tierName = normalized.startsWith("team")
    ? t.pricing.plans.team.name
    : normalized.startsWith("pro")
      ? t.pricing.plans.pro.name
      : t.pricing.plans.free.name;
  if (normalized === "free") return tierName;
  const cycleLabel = normalized.includes("year") ? t.pricing.yearly : t.pricing.monthly;
  return `${tierName} · ${cycleLabel}`;
}

export function billingStatusTone(
  status: string,
): "neutral" | "accent" | "warning" | "success" | "danger" {
  switch (status.trim().toLowerCase()) {
    case "active":
    case "paid":
      return "success";
    case "trialing":
    case "on_trial":
      return "accent";
    case "grace":
    case "grace_period":
    case "canceling":
    case "cancelling":
    case "pending_cancel":
    case "dunning":
      return "warning";
    case "past_due":
    case "unpaid":
    case "canceled":
    case "cancelled":
    case "expired":
    case "failed":
    case "payment_failed":
    case "locked":
    case "suspended":
    case "refunded":
    case "revoked":
    case "removed":
    case "deleted":
      return "danger";
    default:
      return "neutral";
  }
}

/* ---------- /app/billing ---------- */

export function BillingPage() {
  const { orgId } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();

  const statusParam =
    params.get("status") === "success" || params.get("checkout") === "complete"
      ? "success"
      : params.get("checkout") === "cancelled"
        ? "cancelled"
        : null;
  const targetPlanParam = params.get("plan");

  const [billing, setBilling] = useState<OrgBilling | null>(null);
  const [plans, setPlans] = useState<BillingPlan[]>([]);
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [yearly, setYearly] = useState(false);
  const [intervalInitialized, setIntervalInitialized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [activating, setActivating] = useState(statusParam === "success");
  const [celebrating, setCelebrating] = useState(false);
  const [pendingSeats, setPendingSeats] = useState<number | null>(null);
  const [seatBusy, setSeatBusy] = useState(false);

  const [loadError, setLoadError] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (!orgId) return;
    let b: OrgBilling, p: BillingPlan[], inv: Invoice[];
    try {
      [b, p, inv] = await Promise.all([
        getOrgBilling(orgId),
        listBillingPlans(),
        listInvoices(orgId),
      ]);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load billing.");
      setLoading(false);
      return undefined;
    }
    setBilling(b);
    if (!intervalInitialized) {
      setYearly(b.plan_code.toLowerCase().includes("year"));
      setIntervalInitialized(true);
    }
    setPlans(p);
    setInvoices(inv);
    setLoading(false);
    return b;
  }, [intervalInitialized, orgId]);

  useEffect(() => {
    document.title = "Billing · Kumiro Console";
    void load();
  }, [load]);

  // Returning from Dodo: the page itself never grants access; poll the API until the
  // signed webhook has activated the plan.
  useEffect(() => {
    if (statusParam === "cancelled") {
      pushToast({
        tone: "info",
        title: "Checkout cancelled",
        description: "No payment was taken.",
      });
      setParams({}, { replace: true });
      return;
    }
    if (statusParam !== "success" || !orgId) return;
    setActivating(true);
    let attempts = 0;
    const interval = window.setInterval(() => {
      attempts += 1;
      void load().then((b) => {
        const paid =
          !!b &&
          b.plan_code !== "free" &&
          (!targetPlanParam || b.plan_code === targetPlanParam) &&
          ["active", "trialing", "on_trial"].includes(b.status);
        if (paid && b) {
          window.clearInterval(interval);
          setActivating(false);
          setCelebrating(true);
          pushToast({
            tone: "success",
            title: t.checkout.activatedTitle,
            description: formatLocalizedPlan(b.plan_code, t),
          });
          setParams({}, { replace: true });
        } else if (attempts >= 20) {
          window.clearInterval(interval);
          setActivating(false);
          pushToast({
            tone: "info",
            title: "Payment confirmation pending",
            description: "Your plan updates here as soon as Dodo Payments confirms it.",
          });
          setParams({}, { replace: true });
        }
      });
    }, 2000);
    return () => window.clearInterval(interval);
  }, [load, orgId, pushToast, setParams, statusParam, t, targetPlanParam]);

  const trialDaysLeft = billing?.current_period_end
    ? Math.max(0, Math.ceil((Date.parse(billing.current_period_end) - Date.now()) / 86_400_000))
    : 0;

  const requestSeatChange = (delta: number) => {
    if (!billing || seatBusy) return;
    const currentSeats = billing.seats ?? 2;
    const nextSeats = Math.max(2, currentSeats + delta);
    if (nextSeats === currentSeats) return;
    setPendingSeats(nextSeats);
  };

  const handleConfirmSeatChange = async (nextSeats: number) => {
    if (!billing || seatBusy) return;
    setSeatBusy(true);
    try {
      await updateBillingSeats(orgId, nextSeats);
      await load();
      pushToast({ tone: "success", title: `Updated seats to ${nextSeats}` });
    } catch (err) {
      pushToast({
        tone: "error",
        title: err instanceof Error ? err.message : "Could not update seats",
      });
    } finally {
      setSeatBusy(false);
      setPendingSeats(null);
    }
  };

  const handleOpenPortal = async () => {
    try {
      const url = await openBillingPortal(orgId);
      window.location.assign(url);
    } catch (err) {
      pushToast({
        tone: "error",
        title: "Billing portal unavailable",
        description: err instanceof Error ? err.message : undefined,
      });
    }
  };

  const visiblePlans = plans.filter(
    (p) => p.code === "free" || p.interval === (yearly ? "year" : "month"),
  );

  return (
    <div className="mx-auto max-w-[1040px] space-y-6 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex min-w-0 items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <FinOpsBreakerIcon size={20} />
          </div>
          <div className="min-w-0">
            <h1 className="text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
              {t.console.nav.billing}
            </h1>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
              Manage your Kumiro subscription, team seats, invoices, and Dodo Payments billing
              portal.
            </p>
          </div>
        </div>
      </div>

      {loadError && (
        <div
          role="alert"
          className="rounded-2xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-4 text-[13px] text-[var(--k-danger)]"
        >
          {loadError}
        </div>
      )}

      {activating && (
        <div className="flex items-center gap-3 rounded-[18px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-4 shadow-[var(--k-shadow-xs)]">
          <Loader2 className="h-5 w-5 shrink-0 animate-spin text-[var(--k-accent)]" />
          <div className="min-w-0">
            <div className="text-[14px] font-semibold text-[var(--k-text)]">
              {t.checkout.activating}
            </div>
            <div className="font-mono text-[12px] text-[var(--k-text-secondary)]">
              Waiting for Dodo Payments to confirm your subscription…
            </div>
          </div>
        </div>
      )}

      {celebrating && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--k-success-border)] bg-[var(--k-success-soft)] p-4 shadow-[var(--k-shadow-xs)]">
          <div className="flex items-center gap-3">
            <Sparkles className="h-5 w-5 shrink-0 text-[var(--k-success)]" />
            <div>
              <div className="text-[14px] font-semibold text-[var(--k-success)]">
                {t.checkout.activatedTitle}
              </div>
              <div className="text-[13px] text-[var(--k-text-secondary)]">
                {t.checkout.activatedBody}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setCelebrating(false)}
            className="text-[12px] font-medium text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
          >
            Dismiss
          </button>
        </div>
      )}

      {loading || !billing ? (
        <SkeletonRows rows={5} />
      ) : (
        <>
          {/* Current Plan Card */}
          <div className="k-mesh-bg rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6 shadow-[var(--k-shadow-card)]">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[11px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                    Current subscription
                  </span>
                  <Badge tone={billingStatusTone(billing.status)}>
                    {billing.status.toUpperCase()}
                  </Badge>
                </div>
                <div className="mt-2 font-(family-name:--k-font-display) text-[26px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
                  {formatLocalizedPlan(billing.plan_code, t)}
                </div>
                {billing.status === "trialing" && trialDaysLeft > 0 && (
                  <p className="mt-1 text-[13px] font-medium text-[var(--k-accent)]">
                    {trialDaysLeft} {t.console.trialDaysLeft} · 100% 14-day refund guarantee
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={() => void handleOpenPortal()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
              >
                {t.console.openDodoPortal}
                <ExternalLink className="h-3.5 w-3.5" />
              </button>
            </div>

            {billing.tier === "team" && (
              <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--k-border)] pt-4">
                <div>
                  <div className="text-[13.5px] font-semibold text-[var(--k-text)]">Team seats</div>
                  <div className="text-[12px] text-[var(--k-text-muted)]">
                    Adjust seat count immediately with prorated Dodo billing.
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={seatBusy || (billing.seats ?? 2) <= 2}
                    onClick={() => requestSeatChange(-1)}
                    className="h-8 w-8 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] font-mono font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] disabled:opacity-50"
                  >
                    -
                  </button>
                  <span className="w-8 text-center font-mono text-[14px] font-semibold">
                    {billing.seats ?? 2}
                  </span>
                  <button
                    type="button"
                    disabled={seatBusy}
                    onClick={() => requestSeatChange(1)}
                    className="h-8 w-8 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] font-mono font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] disabled:opacity-50"
                  >
                    +
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Switch Plan */}
          <div>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-[16px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                Available plans
              </h2>
              <div className="inline-flex rounded-[12px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1">
                <button
                  type="button"
                  onClick={() => setYearly(false)}
                  className={`rounded-[9px] px-3 py-1 text-[12px] font-semibold transition-all ${
                    !yearly
                      ? "bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                      : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                  }`}
                >
                  {t.pricing.monthly}
                </button>
                <button
                  type="button"
                  onClick={() => setYearly(true)}
                  className={`rounded-[9px] px-3 py-1 text-[12px] font-semibold transition-all ${
                    yearly
                      ? "bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                      : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
                  }`}
                >
                  {t.pricing.yearly} ({t.pricing.saveBadge})
                </button>
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-3">
              {visiblePlans.map((plan) => {
                const isCurrent = billing.plan_code === plan.code;
                const displayName = formatLocalizedPlan(plan.code, t);
                return (
                  <div
                    key={plan.code}
                    className={`flex flex-col justify-between rounded-[18px] border bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] transition-all duration-[var(--k-motion)] ${
                      isCurrent
                        ? "border-[var(--k-accent)] ring-1 ring-[var(--k-accent-border)]"
                        : "border-[var(--k-border)] hover:border-[var(--k-accent-border)] hover:shadow-[var(--k-shadow)]"
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[15px] font-semibold text-[var(--k-text)]">
                          {displayName}
                        </span>
                        {isCurrent && <Badge tone="accent">Current</Badge>}
                      </div>
                      <div className="mt-3 font-mono text-[24px] font-bold tracking-tight text-[var(--k-text)]">
                        {plan.price_label}
                      </div>
                      <div className="mt-1 text-[12px] text-[var(--k-text-muted)]">
                        {plan.trial_days > 0
                          ? `${plan.trial_days}-day trial · 100% 14-day refund`
                          : "Always free"}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={isCurrent}
                      onClick={() =>
                        void navigate(
                          `${CONSOLE_URL}/checkout?plan=${encodeURIComponent(plan.code)}`,
                        )
                      }
                      className={`mt-5 w-full rounded-xl py-2.5 text-[12.5px] font-semibold transition-colors ${
                        isCurrent
                          ? "cursor-not-allowed border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)] opacity-70"
                          : "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)]"
                      }`}
                    >
                      {isCurrent ? "Current" : `Switch to ${displayName}`}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Invoices live in the Dodo customer portal */}
          <div className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] px-5 py-4 shadow-[var(--k-shadow-card)]">
            <div className="text-[14px] font-semibold text-[var(--k-text)]">Invoice history</div>
            <p className="mt-1 text-[13px] text-[var(--k-text-muted)]">
              {invoices.length === 0
                ? "Invoices and receipts are available in the Dodo Payments billing portal."
                : `${invoices.length} invoices`}
            </p>
          </div>
        </>
      )}

      <ConfirmDialog
        open={pendingSeats !== null && billing !== null}
        tone={pendingSeats !== null && pendingSeats < (billing?.seats ?? 2) ? "warning" : "default"}
        title={
          pendingSeats !== null && pendingSeats < (billing?.seats ?? 2)
            ? "Reduce team seats?"
            : "Add team seats?"
        }
        description={
          pendingSeats !== null && billing !== null
            ? `Change team seats from ${billing.seats ?? 2} to ${pendingSeats}? Prorated Dodo billing applies immediately.`
            : ""
        }
        confirmLabel="Update seats"
        busy={seatBusy}
        onCancel={() => setPendingSeats(null)}
        onConfirm={async () => {
          if (pendingSeats !== null) {
            await handleConfirmSeatChange(pendingSeats);
          }
        }}
      />
    </div>
  );
}

/* ---------- /app/settings ---------- */

const REPO_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9_.-]{1,100}$/;
const INSTALLATION_ID = /^[1-9]\d{0,18}$/;

export function SettingsPage() {
  const { orgId, activeWorkspace } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();

  const [wsName, setWsName] = useState(activeWorkspace.name);
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [repos, setRepos] = useState<
    Array<{
      repo_full_name: string;
      installation_id: string;
      default_branch: string;
      installation_revoked: number;
    }>
  >([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [newRepoName, setNewRepoName] = useState("");
  const [installationId, setInstallationId] = useState("");
  const [busy, setBusy] = useState(false);

  // W1-4 Privacy lifecycle state
  const [privacyFeature, setPrivacyFeature] = useState<"ready" | "disabled">("disabled");
  const [privacyPolicy, setPrivacyPolicy] = useState<OrgPrivacyPolicy | null>(null);
  const [privacyError, setPrivacyError] = useState<string | null>(null);
  const [messageRetentionDays, setMessageRetentionDays] = useState("365");
  const [auditRetentionDays, setAuditRetentionDays] = useState("365");
  const [exportsList, setExportsList] = useState<OrgDataExportRecord[]>([]);
  const [exportFormat, setExportFormat] = useState<"json" | "bundle">("json");
  const [privacyBusy, setPrivacyBusy] = useState(false);
  const [pendingSettingsConfirm, setPendingSettingsConfirm] = useState<
    | { kind: "request_deletion" }
    | { kind: "execute_deletion" }
    | { kind: "disable_totp"; rawCode: string }
    | null
  >(null);

  // W1-5 2FA TOTP state
  const [totpFeature, setTotpFeature] = useState<"ready" | "disabled">("disabled");
  const [totpStatus, setTotpStatus] = useState<TotpStatus | null>(null);
  const [totpError, setTotpError] = useState<string | null>(null);
  const [totpSetup, setTotpSetup] = useState<TotpSetupResponse | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [totpDisableCode, setTotpDisableCode] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [totpBusy, setTotpBusy] = useState(false);

  const load = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      const [m, r] = await Promise.all([listWorkspaceMembers(orgId), listLinkedRepos(orgId)]);
      setMembers(m);
      setRepos(r.repositories);
      setLoadError(null);
      document.title = "Settings · Kumiro Console";
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load settings.");
    }

    const [retentionRes, exportsRes, totpRes] = await Promise.allSettled([
      getPrivacyRetention(orgId),
      listPrivacyExports(orgId),
      getTotpStatus(),
    ]);

    if (retentionRes.status === "fulfilled") {
      setPrivacyFeature("ready");
      setPrivacyPolicy(retentionRes.value);
      setMessageRetentionDays(String(retentionRes.value.message_retention_days));
      setAuditRetentionDays(String(retentionRes.value.audit_retention_days));
      if (exportsRes.status === "fulfilled") {
        setExportsList(exportsRes.value);
        setPrivacyError(null);
      } else if (exportsRes.reason instanceof ApiError && exportsRes.reason.status === 404) {
        setExportsList([]);
        setPrivacyError(null);
      } else {
        setExportsList([]);
        setPrivacyError(errorText(exportsRes.reason, "Could not load workspace exports."));
      }
    } else if (retentionRes.reason instanceof ApiError && retentionRes.reason.status === 404) {
      setPrivacyFeature("disabled");
      setPrivacyPolicy(null);
      setExportsList([]);
      setPrivacyError(null);
    } else {
      setPrivacyFeature("ready");
      setPrivacyError(errorText(retentionRes.reason, "Could not load privacy settings."));
    }

    if (totpRes.status === "fulfilled") {
      setTotpFeature("ready");
      setTotpStatus(totpRes.value);
      setTotpError(null);
    } else if (totpRes.reason instanceof ApiError && totpRes.reason.status === 404) {
      setTotpFeature("disabled");
      setTotpStatus(null);
      setTotpError(null);
    } else {
      setTotpFeature("ready");
      setTotpError(errorText(totpRes.reason, "Could not load 2FA status."));
    }

    setLoading(false);
  }, [orgId]);

  useEffect(() => {
    setWsName(activeWorkspace.name);
    void load();
  }, [activeWorkspace.name, load]);

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || wsName.trim().length < 2) return;
    setBusy(true);
    try {
      await updateWorkspaceProfile(orgId, wsName, "");
      pushToast({ tone: "success", title: "Workspace profile updated" });
    } catch (err) {
      pushToast({ tone: "error", title: err instanceof Error ? err.message : "Could not save" });
    } finally {
      setBusy(false);
    }
  };

  const handleLinkRepo = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !REPO_NAME.test(newRepoName.trim()) || !INSTALLATION_ID.test(installationId.trim()))
      return;
    setBusy(true);
    try {
      await linkRepo(orgId, installationId.trim(), newRepoName.trim());
      setNewRepoName("");
      setInstallationId("");
      await load();
      pushToast({ tone: "success", title: "GitHub repository linked" });
    } catch {
      pushToast({
        tone: "error",
        title: "Repository not confirmed",
        description: "Check the installation ID and that the Kumiro GitHub App can access it.",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveRetention = async (e: FormEvent) => {
    e.preventDefault();
    if (privacyBusy) return;
    const msgDays = Number.parseInt(messageRetentionDays, 10);
    const audDays = Number.parseInt(auditRetentionDays, 10);
    if (
      !Number.isInteger(msgDays) ||
      msgDays < 7 ||
      msgDays > 3650 ||
      !Number.isInteger(audDays) ||
      audDays < 30 ||
      audDays > 3650
    ) {
      pushToast({
        tone: "error",
        title: "Invalid retention window",
        description: "Messages must be 7–3650 days and audit logs must be 30–3650 days.",
      });
      return;
    }
    setPrivacyBusy(true);
    try {
      const updated = await updatePrivacyRetention(orgId, {
        message_retention_days: msgDays,
        audit_retention_days: audDays,
      });
      const merged = mergePrivacyPolicy(privacyPolicy, updated);
      setPrivacyPolicy(merged);
      setMessageRetentionDays(String(merged.message_retention_days));
      setAuditRetentionDays(String(merged.audit_retention_days));
      setPrivacyError(null);
      pushToast({ tone: "success", title: "Retention policy saved" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setPrivacyFeature("disabled");
        setPrivacyError(null);
      } else {
        const msg = errorText(err, "Try again.");
        setPrivacyError(msg);
        pushToast({
          tone: "error",
          title: "Could not save retention policy",
          description: msg,
        });
      }
    } finally {
      setPrivacyBusy(false);
    }
  };

  const handleRequestExport = async () => {
    if (privacyBusy) return;
    setPrivacyBusy(true);
    try {
      const created = await requestPrivacyExport(orgId, exportFormat);
      setExportsList((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
      setPrivacyError(null);
      const payload = JSON.stringify(
        created.data !== undefined ? created.data : created.manifest,
        null,
        2,
      );
      triggerFileDownload(`kumiro-export-${orgId}-${created.id}.json`, payload, "application/json");
      pushToast({ tone: "success", title: "Workspace data export ready" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setPrivacyFeature("disabled");
        setPrivacyError(null);
      } else {
        const msg = errorText(err, "Try again.");
        setPrivacyError(msg);
        pushToast({
          tone: "error",
          title: "Could not export workspace data",
          description: msg,
        });
      }
    } finally {
      setPrivacyBusy(false);
    }
  };

  const handleRequestDeletion = async () => {
    if (privacyBusy) return;
    setPrivacyBusy(true);
    try {
      const updated = await requestOrgDeletion(orgId);
      const merged = mergePrivacyPolicy(privacyPolicy, updated);
      setPrivacyPolicy(merged);
      setMessageRetentionDays(String(merged.message_retention_days));
      setAuditRetentionDays(String(merged.audit_retention_days));
      setPrivacyError(null);
      pushToast({
        tone: "warning",
        title: "Workspace deletion scheduled",
        description: merged.deletion_scheduled_for
          ? `Scheduled for ${merged.deletion_scheduled_for} (7-day grace window).`
          : "Scheduled after the 7-day grace window.",
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setPrivacyFeature("disabled");
        setPrivacyError(null);
      } else {
        const msg = errorText(err, "Try again.");
        setPrivacyError(msg);
        pushToast({
          tone: "error",
          title: "Could not schedule deletion",
          description: msg,
        });
      }
    } finally {
      setPrivacyBusy(false);
    }
  };

  const handleCancelDeletion = async () => {
    if (privacyBusy) return;
    setPrivacyBusy(true);
    try {
      const updated = await cancelOrgDeletion(orgId);
      const merged = mergePrivacyPolicy(privacyPolicy, updated);
      setPrivacyPolicy(merged);
      setMessageRetentionDays(String(merged.message_retention_days));
      setAuditRetentionDays(String(merged.audit_retention_days));
      setPrivacyError(null);
      pushToast({ tone: "success", title: "Workspace deletion cancelled" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setPrivacyFeature("disabled");
        setPrivacyError(null);
      } else {
        const msg = errorText(err, "Try again.");
        setPrivacyError(msg);
        pushToast({
          tone: "error",
          title: "Could not cancel deletion",
          description: msg,
        });
      }
    } finally {
      setPrivacyBusy(false);
    }
  };

  const handleExecuteDeletion = async () => {
    if (privacyBusy) return;
    setPrivacyBusy(true);
    try {
      const executed = await executeOrgDeletion(orgId);
      setPrivacyError(null);
      setPrivacyPolicy((prev) =>
        prev
          ? {
              ...prev,
              deletion_status: executed.deletion_status || "deleted",
              can_execute: false,
              deletion_scheduled_for: null,
            }
          : prev,
      );
      pushToast({ tone: "warning", title: "Workspace permanently deleted" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setPrivacyFeature("disabled");
        setPrivacyError(null);
      } else {
        const msg = errorText(err, "Could not execute workspace deletion.");
        setPrivacyError(msg);
        pushToast({
          tone: "error",
          title: "Could not execute permanent deletion",
          description: msg,
        });
      }
    } finally {
      setPrivacyBusy(false);
    }
  };

  const handleStartTotpSetup = async () => {
    if (totpBusy) return;
    setTotpBusy(true);
    try {
      const setup = await setupTotp();
      setTotpSetup(setup);
      setTotpError(null);
      setCopiedSecret(false);
      if (setup.recovery_codes?.length) {
        setRecoveryCodes(setup.recovery_codes);
      }
      setTotpCode("");
      pushToast({ tone: "info", title: "Scan the QR code and verify with a 6-digit code" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setTotpFeature("disabled");
        setTotpError(null);
      } else {
        const msg = errorText(err, "Try again.");
        setTotpError(msg);
        pushToast({
          tone: "error",
          title: "Could not start 2FA setup",
          description: msg,
        });
      }
    } finally {
      setTotpBusy(false);
    }
  };

  const handleVerifyTotp = async (e: FormEvent) => {
    e.preventDefault();
    if (totpBusy || !/^\d{6}$/.test(totpCode.trim())) return;
    setTotpBusy(true);
    try {
      const verified = await verifyTotp(totpCode.trim());
      setTotpStatus({
        enabled: true,
        status: "active",
        verified_at: verified.verified_at,
      });
      setTotpError(null);
      if (verified.recovery_codes?.length) {
        setRecoveryCodes(verified.recovery_codes);
      }
      setTotpSetup(null);
      setTotpCode("");
      pushToast({ tone: "success", title: "Two-factor authentication enabled" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setTotpFeature("disabled");
        setTotpError(null);
      } else {
        const msg = errorText(err, "Check your 6-digit code and try again.");
        setTotpError(msg);
        pushToast({
          tone: "error",
          title: "Verification failed",
          description: msg,
        });
      }
    } finally {
      setTotpBusy(false);
    }
  };

  const handleDisableTotpSubmit = (e: FormEvent) => {
    e.preventDefault();
    const raw = totpDisableCode.trim();
    if (totpBusy || raw.length < 6) return;
    setPendingSettingsConfirm({ kind: "disable_totp", rawCode: raw });
  };

  const handleDisableTotp = async (raw: string) => {
    if (totpBusy || raw.length < 6) return;
    setTotpBusy(true);
    try {
      await disableTotp(/^\d{6}$/.test(raw) ? { code: raw } : { recovery_code: raw });
      setTotpStatus({ enabled: false, status: "disabled", verified_at: null });
      setTotpSetup(null);
      setRecoveryCodes([]);
      setTotpDisableCode("");
      setTotpError(null);
      pushToast({ tone: "info", title: "Two-factor authentication disabled" });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setTotpFeature("disabled");
        setTotpError(null);
      } else {
        const msg = errorText(err, "Verify your code and try again.");
        setTotpError(msg);
        pushToast({
          tone: "error",
          title: "Could not disable 2FA",
          description: msg,
        });
      }
    } finally {
      setTotpBusy(false);
    }
  };

  const handleCopySecret = async (secret: string) => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(secret);
    } catch {
      setCopiedSecret(false);
      pushToast({
        tone: "error",
        title: "Could not copy secret",
        description: "Copy the manual setup key directly.",
      });
      return;
    }
    setCopiedSecret(true);
    setTimeout(() => setCopiedSecret(false), 1500);
  };

  const handleCopyRecoveryCodes = async () => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard unavailable");
      }
      await navigator.clipboard.writeText(recoveryCodes.join("\n"));
      pushToast({ tone: "success", title: "Recovery codes copied" });
    } catch {
      pushToast({
        tone: "error",
        title: "Could not copy recovery codes",
        description: "Select and copy the codes manually.",
      });
    }
  };

  const deletionScheduled =
    privacyPolicy?.deletion_status === "pending_deletion" ||
    (Boolean(privacyPolicy?.deletion_scheduled_for) &&
      !privacyPolicy?.deletion_cancelled_at &&
      privacyPolicy?.deletion_status !== "deleted" &&
      privacyPolicy?.deletion_status !== "cancelled" &&
      privacyPolicy?.deletion_status !== "active");

  const scheduledForMs = privacyPolicy?.deletion_scheduled_for
    ? Date.parse(privacyPolicy.deletion_scheduled_for)
    : Number.NaN;
  const canExecuteDeletion =
    privacyPolicy?.deletion_status === "pending_deletion" &&
    (privacyPolicy.can_execute === true ||
      (Number.isFinite(scheduledForMs) && scheduledForMs <= Date.now()));

  if (loading) {
    return (
      <div className="p-6">
        <SkeletonRows rows={6} />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[960px] space-y-6 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex min-w-0 items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <ZeroTrustHitlIcon size={20} />
          </div>
          <div className="min-w-0">
            <h1 className="text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
              {t.console.nav.settings}
            </h1>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
              Workspace profile, members, GitHub repositories, privacy lifecycle, and 2FA security.
            </p>
          </div>
        </div>
      </div>

      {loadError && (
        <div
          role="alert"
          className="rounded-2xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-4 text-[13px] text-[var(--k-danger)]"
        >
          {loadError}
        </div>
      )}

      <div className="grid gap-5 md:grid-cols-2">
        <form
          onSubmit={(e) => void handleSaveProfile(e)}
          className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]"
        >
          <h2 className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
            Workspace profile
          </h2>
          <label className="mt-4 block text-[12px] font-medium text-[var(--k-text-secondary)]">
            Workspace name
            <input
              type="text"
              value={wsName}
              maxLength={80}
              onChange={(e) => setWsName(e.target.value)}
              className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
            />
          </label>
          <div className="mt-4 flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
            >
              Save changes
            </button>
          </div>
        </form>

        <section className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
              Members
            </h2>
            <Badge tone="neutral">{members.length}</Badge>
          </div>
          <div className="mt-3 space-y-2">
            {members.map((m) => (
              <div
                key={m.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5"
              >
                <span className="truncate text-[13.5px] font-medium text-[var(--k-text)]">
                  {m.name}
                </span>
                <Badge tone="accent">{m.role}</Badge>
              </div>
            ))}
          </div>
          <p className="mt-3 text-[12.5px] text-[var(--k-text-muted)]">
            Inviting teammates is coming soon.
          </p>
        </section>
      </div>

      <section className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text)]">
            <AgentLogo id="github" size={16} />
          </div>
          <div className="flex items-center gap-2">
            <h2 className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
              Connect GitHub
            </h2>
            <CloudWorktreeIcon size={16} className="text-[var(--k-accent)]" />
          </div>
        </div>
        <p className="mt-1.5 text-[13px] text-[var(--k-text-muted)]">
          Install the Kumiro GitHub App on a repository, then link it with its numeric installation
          ID (never a token or password). Kumiro then verifies CI checks, lease paths and SHA-pinned
          merges.
        </p>
        <form onSubmit={(e) => void handleLinkRepo(e)} className="mt-4 flex flex-wrap gap-2">
          <input
            type="text"
            value={newRepoName}
            onChange={(e) => setNewRepoName(e.target.value)}
            placeholder="your-org/your-repo"
            aria-label="Repository"
            className="min-w-0 flex-1 basis-[200px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
          />
          <input
            type="text"
            inputMode="numeric"
            value={installationId}
            onChange={(e) => setInstallationId(e.target.value.replace(/\D/g, ""))}
            placeholder="Installation ID"
            aria-label="Installation ID"
            className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)] sm:w-[160px]"
          />
          <button
            type="submit"
            disabled={
              busy ||
              !REPO_NAME.test(newRepoName.trim()) ||
              !INSTALLATION_ID.test(installationId.trim())
            }
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent)] disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            Link repository
          </button>
        </form>
        <div className="mt-4 space-y-2">
          {repos.length === 0 ? (
            <p className="text-[12.5px] text-[var(--k-text-muted)]">No repositories linked yet.</p>
          ) : (
            repos.map((r) => (
              <div
                key={r.repo_full_name}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5"
              >
                <span className="break-all font-mono text-[13px] text-[var(--k-text)]">
                  {r.repo_full_name}
                </span>
                <Badge tone={r.installation_revoked ? "danger" : "success"}>
                  {r.installation_revoked ? "revoked" : r.default_branch}
                </Badge>
              </div>
            ))
          )}
        </div>
      </section>

      <section
        aria-labelledby="w1-privacy-heading"
        className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-start gap-2.5">
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
              <MerkleAuditIcon size={16} />
            </div>
            <div>
              <h2
                id="w1-privacy-heading"
                className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]"
              >
                Privacy, Retention &amp; Data Lifecycle
              </h2>
              <p className="mt-0.5 text-[12.5px] text-[var(--k-text-muted)]">
                APPI/GDPR data retention, workspace export, and 7-day grace deletion controls.
              </p>
            </div>
          </div>
          {privacyFeature === "disabled" ? (
            <Badge tone="neutral">Not enabled on this workspace</Badge>
          ) : privacyError && !privacyPolicy ? (
            <Badge tone="danger">Error</Badge>
          ) : privacyPolicy?.deletion_status === "deleted" ? (
            <Badge tone="danger">Deleted</Badge>
          ) : deletionScheduled ? (
            <Badge tone="danger">Deletion scheduled</Badge>
          ) : (
            <Badge tone="success">Lifecycle active</Badge>
          )}
        </div>

        {privacyFeature === "ready" && (
          <div className="mt-4 space-y-5">
            {privacyError && (
              <div
                role="alert"
                className="rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
              >
                {privacyError}
              </div>
            )}
            <form
              onSubmit={(e) => void handleSaveRetention(e)}
              className="grid gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 sm:grid-cols-2"
            >
              <div>
                <label
                  htmlFor="w1-msg-retention"
                  className="block text-[12px] font-medium text-[var(--k-text-secondary)]"
                >
                  Message retention (days, 7–3650)
                </label>
                <input
                  id="w1-msg-retention"
                  type="number"
                  min={7}
                  max={3650}
                  value={messageRetentionDays}
                  onChange={(e) => setMessageRetentionDays(e.target.value)}
                  className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                />
              </div>
              <div>
                <label
                  htmlFor="w1-audit-retention"
                  className="block text-[12px] font-medium text-[var(--k-text-secondary)]"
                >
                  Audit retention (days, 30–3650)
                </label>
                <input
                  id="w1-audit-retention"
                  type="number"
                  min={30}
                  max={3650}
                  value={auditRetentionDays}
                  onChange={(e) => setAuditRetentionDays(e.target.value)}
                  className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                />
              </div>
              <div className="flex justify-end sm:col-span-2">
                <button
                  type="submit"
                  disabled={privacyBusy}
                  className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-60"
                >
                  Save retention policy
                </button>
              </div>
            </form>

            <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-[13.5px] font-medium text-[var(--k-text)]">
                    Export workspace data
                  </div>
                  <p className="mt-0.5 text-[12px] text-[var(--k-text-muted)]">
                    Generate a SHA-256 verified archive of rooms, tasks, and governance logs.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="Export format"
                    value={exportFormat}
                    onChange={(e) =>
                      setExportFormat(e.target.value === "bundle" ? "bundle" : "json")
                    }
                    className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 font-mono text-[12px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                  >
                    <option value="json">json</option>
                    <option value="bundle">bundle</option>
                  </select>
                  <button
                    type="button"
                    disabled={privacyBusy}
                    onClick={() => void handleRequestExport()}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent)] disabled:opacity-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Export workspace data
                  </button>
                </div>
              </div>

              {exportsList.length > 0 && (
                <div className="mt-3 space-y-2">
                  {exportsList.map((exp) => {
                    const isExpired = exp.status === "expired";
                    const hasFullPayload = exp.data !== undefined;
                    const downloadLabel = isExpired
                      ? "Expired"
                      : hasFullPayload
                        ? "Download JSON"
                        : "Download Manifest";
                    return (
                      <div
                        key={exp.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 text-[12px]"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-mono text-[var(--k-text)]">
                            {exp.id} · {exp.format}
                          </div>
                          <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                            {exp.sha256 ? `sha256:${exp.sha256.slice(0, 12)}` : exp.status}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={isExpired}
                          onClick={() => {
                            if (isExpired) return;
                            triggerFileDownload(
                              hasFullPayload
                                ? `kumiro-export-${orgId}-${exp.id}.json`
                                : `kumiro-export-manifest-${orgId}-${exp.id}.json`,
                              JSON.stringify(hasFullPayload ? exp.data : exp.manifest, null, 2),
                              "application/json",
                            );
                          }}
                          className="rounded-lg border border-[var(--k-border-strong)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--k-text)] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {downloadLabel}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-4">
              {deletionScheduled ? (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="text-[13.5px] font-semibold text-[var(--k-danger)]">
                      Workspace deletion scheduled
                    </div>
                    <p className="mt-0.5 font-mono text-[12px] text-[var(--k-text-secondary)]">
                      Scheduled for {privacyPolicy?.deletion_scheduled_for} (7-day grace window).
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {canExecuteDeletion && (
                      <button
                        type="button"
                        disabled={privacyBusy}
                        onClick={() => setPendingSettingsConfirm({ kind: "execute_deletion" })}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-danger)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Execute permanent deletion
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={privacyBusy}
                      onClick={() => void handleCancelDeletion()}
                      className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-text)] disabled:opacity-50"
                    >
                      Cancel deletion request
                    </button>
                  </div>
                </div>
              ) : privacyPolicy?.deletion_status === "deleted" ? (
                <div>
                  <div className="text-[13.5px] font-semibold text-[var(--k-danger)]">
                    Workspace permanently deleted
                  </div>
                  <p className="mt-0.5 text-[12px] text-[var(--k-text-secondary)]">
                    Permanent workspace data purge has been executed.
                  </p>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="text-[13.5px] font-semibold text-[var(--k-danger)]">
                      Schedule workspace deletion
                    </div>
                    <p className="mt-0.5 text-[12px] text-[var(--k-text-secondary)]">
                      Starts a mandatory 7-day cooling-off window before data can be purged.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={privacyBusy}
                    onClick={() => setPendingSettingsConfirm({ kind: "request_deletion" })}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[var(--k-danger)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Request workspace deletion
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      <section
        aria-labelledby="w1-totp-heading"
        className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <h2
              id="w1-totp-heading"
              className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]"
            >
              Two-Factor Authentication (2FA)
            </h2>
          </div>
          {totpFeature === "disabled" ? (
            <Badge tone="neutral">Not enabled on this workspace</Badge>
          ) : totpError && !totpStatus ? (
            <Badge tone="danger">Error</Badge>
          ) : (
            <Badge
              tone={
                totpStatus?.enabled
                  ? "success"
                  : totpStatus?.status === "pending"
                    ? "warning"
                    : "neutral"
              }
            >
              {totpStatus?.enabled
                ? "2FA Enabled"
                : totpStatus?.status === "pending"
                  ? "Pending verification"
                  : "2FA Disabled"}
            </Badge>
          )}
        </div>
        <p className="mt-1 text-[12.5px] text-[var(--k-text-muted)]">
          Protect your operator account with an RFC 6238 authenticator app (TOTP).
        </p>

        {totpFeature === "ready" && (
          <div className="mt-4 space-y-4">
            {totpError && (
              <div
                role="alert"
                className="rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
              >
                {totpError}
              </div>
            )}
            {!totpStatus?.enabled && !totpSetup && (
              <button
                type="button"
                disabled={totpBusy}
                onClick={() => void handleStartTotpSetup()}
                className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-60"
              >
                Set up 2FA (TOTP)
              </button>
            )}

            {totpSetup && (
              <div className="space-y-4 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4">
                <div className="flex flex-wrap items-start gap-4">
                  <div
                    role="img"
                    aria-label="Authenticator QR code"
                    className="inline-block shrink-0 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-2.5"
                  >
                    <QRCodeSVG value={totpSetup.otpauth_uri} size={136} />
                  </div>
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="text-[12.5px] font-medium text-[var(--k-text)]">
                      Manual setup key
                    </div>
                    <code className="block break-all rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 font-mono text-[12px] text-[var(--k-accent)]">
                      {totpSetup.secret}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopySecret(totpSetup.secret)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--k-text)]"
                    >
                      {copiedSecret ? (
                        <Check className="h-3.5 w-3.5 text-[var(--k-success)]" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      <span key={copiedSecret ? "copied" : "copy"}>
                        {copiedSecret ? "Copied" : "Copy secret"}
                      </span>
                    </button>
                  </div>
                </div>

                <form
                  onSubmit={(e) => void handleVerifyTotp(e)}
                  className="flex flex-wrap items-end gap-2"
                >
                  <div className="min-w-[180px] flex-1">
                    <label
                      htmlFor="w1-totp-code"
                      className="block text-[12px] font-medium text-[var(--k-text-secondary)]"
                    >
                      6-digit authenticator code
                    </label>
                    <input
                      id="w1-totp-code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      value={totpCode}
                      onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ""))}
                      placeholder="123456"
                      className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 font-mono text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={totpBusy || !/^\d{6}$/.test(totpCode.trim())}
                    className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
                  >
                    Verify &amp; enable 2FA
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setTotpSetup(null);
                      setTotpCode("");
                      setRecoveryCodes([]);
                      setTotpError(null);
                      setCopiedSecret(false);
                    }}
                    className="rounded-xl border border-[var(--k-border-strong)] px-3.5 py-2 text-[13px] text-[var(--k-text-secondary)]"
                  >
                    Cancel setup
                  </button>
                </form>
              </div>
            )}

            {recoveryCodes.length > 0 && (
              <div className="rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[13px] font-semibold text-[var(--k-text)]">
                    Recovery codes (save securely)
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyRecoveryCodes()}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--k-text)]"
                  >
                    <Copy className="h-3 w-3" />
                    Copy recovery codes
                  </button>
                </div>
                <ul className="mt-2 grid grid-cols-1 gap-1.5 font-mono text-[12px] text-[var(--k-text)] sm:grid-cols-2">
                  {recoveryCodes.map((code) => (
                    <li
                      key={code}
                      className="rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-1 break-all"
                    >
                      {code}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {totpStatus?.enabled && (
              <form
                onSubmit={handleDisableTotpSubmit}
                className="flex flex-wrap items-end gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4"
              >
                <div className="min-w-[180px] flex-1">
                  <label
                    htmlFor="w1-totp-disable-code"
                    className="block text-[12px] font-medium text-[var(--k-text-secondary)]"
                  >
                    Enter 6-digit TOTP or recovery code to disable 2FA
                  </label>
                  <input
                    id="w1-totp-disable-code"
                    type="text"
                    value={totpDisableCode}
                    onChange={(e) => setTotpDisableCode(e.target.value)}
                    placeholder="Code or recovery code"
                    className="mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={totpBusy || totpDisableCode.trim().length < 6}
                  className="rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-2 text-[12.5px] font-semibold text-[var(--k-danger)] disabled:opacity-50"
                >
                  Disable 2FA
                </button>
              </form>
            )}
          </div>
        )}
      </section>

      <section className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]">
        <h2 className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
          {t.console.dangerZone}
        </h2>
        <p className="mt-1 text-[13px] text-[var(--k-text-secondary)]">
          To delete this workspace and its data, email {SUPPORT_EMAIL} from the account that owns
          it.
        </p>
      </section>

      <ConfirmDialog
        open={pendingSettingsConfirm !== null}
        tone={pendingSettingsConfirm?.kind === "disable_totp" ? "warning" : "danger"}
        requireText={
          pendingSettingsConfirm?.kind === "request_deletion" ||
          pendingSettingsConfirm?.kind === "execute_deletion"
            ? "DELETE"
            : undefined
        }
        title={
          pendingSettingsConfirm?.kind === "execute_deletion"
            ? "Permanently delete workspace?"
            : pendingSettingsConfirm?.kind === "request_deletion"
              ? "Schedule workspace deletion?"
              : "Disable two-factor authentication?"
        }
        description={
          pendingSettingsConfirm?.kind === "execute_deletion"
            ? `Permanently purge "${activeWorkspace.name}" and all rooms, messages, tasks, and artifacts. This action cannot be undone.`
            : pendingSettingsConfirm?.kind === "request_deletion"
              ? `Schedule "${activeWorkspace.name}" for deletion after a mandatory 7-day cooling-off window.`
              : "Your operator account will no longer require a 6-digit TOTP authenticator code when signing in."
        }
        confirmLabel={
          pendingSettingsConfirm?.kind === "execute_deletion"
            ? "Delete permanently"
            : pendingSettingsConfirm?.kind === "request_deletion"
              ? "Schedule deletion"
              : "Confirm disable 2FA"
        }
        busy={privacyBusy || totpBusy}
        onCancel={() => setPendingSettingsConfirm(null)}
        onConfirm={async () => {
          const action = pendingSettingsConfirm;
          if (!action) return;
          try {
            if (action.kind === "request_deletion") {
              await handleRequestDeletion();
            } else if (action.kind === "execute_deletion") {
              await handleExecuteDeletion();
            } else {
              await handleDisableTotp(action.rawCode);
            }
          } finally {
            setPendingSettingsConfirm(null);
          }
        }}
      />
    </div>
  );
}
