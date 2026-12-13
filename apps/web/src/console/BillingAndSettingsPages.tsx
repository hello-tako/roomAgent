import { ExternalLink, Loader2, Plus, Sparkles } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  getOrgBilling,
  linkRepo,
  listBillingPlans,
  listInvoices,
  listLinkedRepos,
  listWorkspaceMembers,
  openBillingPortal,
  updateBillingSeats,
  updateWorkspaceProfile,
  type BillingPlan,
  type Invoice,
  type WorkspaceMember,
  type OrgBilling,
} from "../api/kumiro";
import { AgentLogo } from "../shared/agent-logos";
import { CONSOLE_URL, SUPPORT_EMAIL } from "../shared/constants";
import { useI18n, type Dictionary } from "../shared/i18n";
import { Badge, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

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

  const handleSeatChange = async (delta: number) => {
    if (!billing) return;
    const nextSeats = Math.max(2, (billing.seats ?? 2) + delta);
    try {
      await updateBillingSeats(orgId, nextSeats);
      await load();
      pushToast({ tone: "success", title: `Updated seats to ${nextSeats}` });
    } catch (err) {
      pushToast({
        tone: "error",
        title: err instanceof Error ? err.message : "Could not update seats",
      });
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
      <div>
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
          {t.console.nav.billing}
        </h1>
        <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
          Manage your Kumiro subscription, team seats, invoices, and Dodo Payments billing portal.
        </p>
      </div>

      {loadError && (
        <div
          role="alert"
          className="rounded-2xl border border-[#f8717144] bg-[var(--k-danger-soft)] p-4 text-[13px] text-[var(--k-danger)]"
        >
          {loadError}
        </div>
      )}

      {activating && (
        <div className="flex items-center gap-3 rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-4">
          <Loader2 className="h-5 w-5 animate-spin text-[var(--k-accent)]" />
          <div>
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
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-[#34d39955] bg-[var(--k-success-soft)] p-4">
          <div className="flex items-center gap-3">
            <Sparkles className="h-5 w-5 text-[var(--k-success)]" />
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
            className="text-[12px] text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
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
          <div className="rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                    Current subscription
                  </span>
                  <Badge tone={billing.status === "trialing" ? "accent" : "success"}>
                    {billing.status.toUpperCase()}
                  </Badge>
                </div>
                <div className="mt-2 text-[24px] font-semibold text-[var(--k-text)]">
                  {formatLocalizedPlan(billing.plan_code, t)}
                </div>
                {billing.status === "trialing" && trialDaysLeft > 0 && (
                  <p className="mt-1 text-[13px] text-[var(--k-accent)]">
                    {trialDaysLeft} {t.console.trialDaysLeft} · 100% 14-day refund guarantee
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={() => void handleOpenPortal()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
              >
                {t.console.openDodoPortal}
                <ExternalLink className="h-3.5 w-3.5" />
              </button>
            </div>

            {billing.tier === "team" && (
              <div className="mt-5 flex items-center justify-between border-t border-[var(--k-border)] pt-4">
                <div>
                  <div className="text-[13.5px] font-medium text-[var(--k-text)]">Team seats</div>
                  <div className="text-[12px] text-[var(--k-text-muted)]">
                    Adjust seat count immediately with prorated Dodo billing.
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleSeatChange(-1)}
                    className="h-8 w-8 rounded-lg border border-[var(--k-border-strong)] font-mono"
                  >
                    -
                  </button>
                  <span className="w-8 text-center font-mono text-[14px] font-semibold">
                    {billing.seats ?? 2}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleSeatChange(1)}
                    className="h-8 w-8 rounded-lg border border-[var(--k-border-strong)] font-mono"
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
              <h2 className="text-[16px] font-semibold text-[var(--k-text)]">Available plans</h2>
              <div className="inline-flex rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-0.5">
                <button
                  type="button"
                  onClick={() => setYearly(false)}
                  className={`rounded-lg px-3 py-1 text-[12px] font-medium ${
                    !yearly
                      ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                      : "text-[var(--k-text-muted)]"
                  }`}
                >
                  {t.pricing.monthly}
                </button>
                <button
                  type="button"
                  onClick={() => setYearly(true)}
                  className={`rounded-lg px-3 py-1 text-[12px] font-medium ${
                    yearly
                      ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                      : "text-[var(--k-text-muted)]"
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
                    className={`flex flex-col rounded-2xl border p-5 ${
                      isCurrent
                        ? "border-[var(--k-accent)] bg-[var(--k-surface)]"
                        : "border-[var(--k-border)] bg-[var(--k-bg-elevated)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[15px] font-semibold text-[var(--k-text)]">
                        {displayName}
                      </span>
                      {isCurrent && <Badge tone="accent">Current</Badge>}
                    </div>
                    <div className="mt-3 font-mono text-[22px] font-semibold text-[var(--k-text)]">
                      {plan.price_label}
                    </div>
                    <div className="mt-1 text-[12px] text-[var(--k-text-muted)]">
                      {plan.trial_days > 0
                        ? `${plan.trial_days}-day trial · 100% 14-day refund`
                        : "Always free"}
                    </div>
                    <button
                      type="button"
                      disabled={isCurrent}
                      onClick={() =>
                        void navigate(
                          `${CONSOLE_URL}/checkout?plan=${encodeURIComponent(plan.code)}`,
                        )
                      }
                      className={`mt-5 w-full rounded-xl py-2 text-[12.5px] font-semibold ${
                        isCurrent
                          ? "cursor-not-allowed border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)] opacity-70"
                          : "bg-[var(--k-accent)] text-[var(--k-accent-fg)] hover:opacity-90"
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
          <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-5 py-4">
            <div className="text-[14px] font-semibold text-[var(--k-text)]">Invoice history</div>
            <p className="mt-1 text-[13px] text-[var(--k-text-muted)]">
              {invoices.length === 0
                ? "Invoices and receipts are available in the Dodo Payments billing portal."
                : `${invoices.length} invoices`}
            </p>
          </div>
        </>
      )}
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
    } finally {
      setLoading(false);
    }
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

  if (loading) {
    return (
      <div className="p-6">
        <SkeletonRows rows={6} />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[920px] space-y-6 p-4 sm:p-6">
      <div>
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
          {t.console.nav.settings}
        </h1>
        <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
          Workspace profile, members and connected GitHub repositories.
        </p>
      </div>

      {loadError && (
        <div
          role="alert"
          className="rounded-2xl border border-[#f8717144] bg-[var(--k-danger-soft)] p-4 text-[13px] text-[var(--k-danger)]"
        >
          {loadError}
        </div>
      )}

      <form
        onSubmit={(e) => void handleSaveProfile(e)}
        className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-5"
      >
        <h2 className="text-[15.5px] font-semibold text-[var(--k-text)]">Workspace profile</h2>
        <label className="mt-4 block text-[12px] font-medium text-[var(--k-text-secondary)]">
          Workspace name
          <input
            type="text"
            value={wsName}
            maxLength={80}
            onChange={(e) => setWsName(e.target.value)}
            className="mt-1.5 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[13.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
          />
        </label>
        <div className="mt-4 flex justify-end">
          <button
            type="submit"
            disabled={busy}
            className="rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-60"
          >
            Save changes
          </button>
        </div>
      </form>

      <section className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-5">
        <h2 className="text-[15.5px] font-semibold text-[var(--k-text)]">Members</h2>
        <div className="mt-3 space-y-2">
          {members.map((m) => (
            <div
              key={m.id}
              className="flex items-center justify-between rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5"
            >
              <span className="text-[13.5px] font-medium text-[var(--k-text)]">{m.name}</span>
              <Badge tone="accent">{m.role}</Badge>
            </div>
          ))}
        </div>
        <p className="mt-3 text-[12.5px] text-[var(--k-text-muted)]">
          Inviting teammates is coming soon.
        </p>
      </section>

      <section className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-5">
        <div className="flex items-center gap-2">
          <AgentLogo id="github" size={18} />
          <h2 className="text-[15.5px] font-semibold text-[var(--k-text)]">Connect GitHub</h2>
        </div>
        <p className="mt-1 text-[13px] text-[var(--k-text-muted)]">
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
            className="min-w-[200px] flex-1 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
          />
          <input
            type="text"
            inputMode="numeric"
            value={installationId}
            onChange={(e) => setInstallationId(e.target.value.replace(/\D/g, ""))}
            placeholder="Installation ID"
            aria-label="Installation ID"
            className="w-[160px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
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
                className="flex items-center justify-between rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5"
              >
                <span className="font-mono text-[13px] text-[var(--k-text)]">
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

      <section className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-5">
        <h2 className="text-[15.5px] font-semibold text-[var(--k-text)]">{t.console.dangerZone}</h2>
        <p className="mt-1 text-[13px] text-[var(--k-text-secondary)]">
          To delete this workspace and its data, email {SUPPORT_EMAIL} from the account that owns
          it.
        </p>
      </section>
    </div>
  );
}
