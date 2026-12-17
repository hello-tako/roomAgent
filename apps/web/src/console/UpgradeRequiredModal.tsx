import { ArrowRight, Check, Mail, ShieldAlert, Sparkles } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import {
  PLANS,
  formatStorageBytes,
  formatUsd,
  normalizePlanTier,
  type PlanDefinition,
  type PlanTier,
} from "../../../../packages/domain/src/plans";
import {
  subscribeOrgLocked,
  subscribeUpgradeRequired,
  type OrgLockedDetail,
  type UpgradePromptDetail,
} from "../api/errors";
import { SUPPORT_EMAIL } from "../shared/constants";
import { Modal } from "../shared/ui";

const RESOURCE_LABELS: Record<string, string> = {
  rooms: "Active rooms",
  agents: "Active agents",
  seats: "Workspace seats",
  repos: "Connected repositories",
  workspaces: "Workspaces",
  tool_calls: "Monthly tool calls",
  storage_bytes: "Artifact storage",
  byok_runs_per_month: "BYOK runs / month",
  starter_agent_turns_per_month: "Starter agent turns / month",
  email_to_room_addresses: "Email-to-room addresses",
  approve_merge: "Approve & merge",
  audit_log: "Audit log",
  roles: "Team roles",
  room_memory: "Room memory",
  tasks: "Tasks",
};

function resourceLabel(resource: string): string {
  return RESOURCE_LABELS[resource] ?? resource.replaceAll("_", " ");
}

function formatMetric(resource: string, value: number | null): string {
  if (value === null) return "Unlimited";
  if (resource === "storage_bytes") return formatStorageBytes(value);
  return value.toLocaleString("en-US");
}

function formatPriceLine(plan: PlanDefinition, preferMonthly: boolean): string {
  if (plan.monthlyPriceUsd === 0 && plan.yearlyPriceUsd === 0) return `${formatUsd(0)} / mo`;
  const seatSuffix = plan.seatBased ? " / seat" : "";
  if (preferMonthly) {
    return `${formatUsd(plan.monthlyPriceUsd)}${seatSuffix} / mo`;
  }
  return `${formatUsd(plan.yearlyPriceUsd)}${seatSuffix} / yr`;
}

function perSeatSuffix(flag: boolean): string {
  return flag ? " / seat" : "";
}

function comparisonRows(
  plan: PlanDefinition,
  resource: string,
): Array<{ key: string; label: string; value: string; highlighted: boolean }> {
  const rows = [
    {
      key: "rooms",
      label: "Active rooms",
      value: `${plan.maxActiveRooms.toLocaleString("en-US")}${perSeatSuffix(plan.perSeat.maxActiveRooms)}`,
      highlighted: resource === "rooms",
    },
    {
      key: "agents",
      label: "Active agents",
      value: `${plan.maxActiveAgents.toLocaleString("en-US")}${perSeatSuffix(plan.perSeat.maxActiveAgents)}`,
      highlighted: resource === "agents",
    },
    {
      key: "tool_calls",
      label: "Tool calls / mo",
      value: `${plan.maxToolCallsPerMonth.toLocaleString("en-US")}${perSeatSuffix(plan.perSeat.maxToolCallsPerMonth)}`,
      highlighted: resource === "tool_calls",
    },
    {
      key: "storage_bytes",
      label: "Storage",
      value: `${formatStorageBytes(plan.maxStorageBytes)}${perSeatSuffix(plan.perSeat.maxStorageBytes)}`,
      highlighted: resource === "storage_bytes",
    },
    {
      key: "seats",
      label: "Seats",
      value:
        plan.minSeats === plan.maxSeats ? `${plan.maxSeats}` : `${plan.minSeats}–${plan.maxSeats}`,
      highlighted: resource === "seats",
    },
    {
      key: "history_days",
      label: "History retention",
      value: `${plan.historyDays} days`,
      highlighted: resource === "history_days",
    },
  ];
  if (resource === "approve_merge") {
    rows.push({
      key: "approve_merge",
      label: "Approve & merge",
      value: plan.features.approveMerge ? "Included" : "Not included",
      highlighted: true,
    });
  } else if (resource === "audit_log") {
    rows.push({
      key: "audit_log",
      label: "Audit log",
      value: plan.features.auditLog ? "Included" : "Not included",
      highlighted: true,
    });
  }
  return rows;
}

function safeBillingUrl(raw: string): string {
  return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/app/billing";
}

function resolveRecommendedTier(currentTier: PlanTier, rawRecommended: string): PlanTier {
  const parsed = normalizePlanTier(rawRecommended);
  if (parsed !== "free") return parsed;
  return currentTier === "free" ? "pro" : "team";
}

/**
 * Global console modal mounted once inside `ConsoleLayout`.
 * Reacts to HTTP `402` upgrade prompts and HTTP `403 ORG_ABUSE_LOCKED` events from `api/errors.ts`.
 */
export function UpgradeRequiredModal() {
  const [upgradeDetail, setUpgradeDetail] = useState<UpgradePromptDetail | null>(null);
  const [lockedDetail, setLockedDetail] = useState<OrgLockedDetail | null>(null);

  useEffect(() => {
    const unsubUpgrade = subscribeUpgradeRequired((detail) => {
      setUpgradeDetail(detail);
    });
    const unsubLocked = subscribeOrgLocked((detail) => {
      setLockedDetail(detail);
    });
    return () => {
      unsubUpgrade();
      unsubLocked();
    };
  }, []);

  const closeUpgrade = useCallback(() => setUpgradeDetail(null), []);
  const closeLocked = useCallback(() => setLockedDetail(null), []);

  if (lockedDetail) {
    return (
      <Modal
        open
        onClose={closeLocked}
        title="Workspace temporarily locked"
        subtitle="New actions in this workspace are paused while our team reviews a billing or abuse flag."
        maxWidth="max-w-md"
      >
        <div data-testid="org-abuse-locked-dialog" className="space-y-4">
          <div className="flex items-start gap-3 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-3.5 text-[13px] text-[var(--k-danger)]">
            <ShieldAlert aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 space-y-1">
              <p className="m-0 font-medium">{lockedDetail.message}</p>
              {lockedDetail.reason && (
                <p className="m-0 text-[12px] opacity-90">{lockedDetail.reason}</p>
              )}
              {lockedDetail.request_id && (
                <p className="m-0 font-mono text-[11px] opacity-80">
                  Ref: {lockedDetail.request_id}
                </p>
              )}
            </div>
          </div>
          <p className="m-0 text-[13px] leading-relaxed text-[var(--k-text-secondary)]">
            In-flight work is not deleted. Contact support to restore access or review your account
            status.
          </p>
          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={closeLocked}
              className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
            >
              Close
            </button>
            <a
              href={`mailto:${SUPPORT_EMAIL}`}
              data-testid="org-locked-support-link"
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] no-underline shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]"
            >
              <Mail aria-hidden="true" className="h-4 w-4" />
              <span>Contact support ({SUPPORT_EMAIL})</span>
            </a>
          </div>
        </div>
      </Modal>
    );
  }

  if (!upgradeDetail) return null;

  const currentTier = normalizePlanTier(upgradeDetail.current_plan);
  const recommendedTier = resolveRecommendedTier(currentTier, upgradeDetail.recommended_plan);
  const currentPlan = PLANS[currentTier];
  const recommendedPlan = PLANS[recommendedTier];
  const preferMonthly = upgradeDetail.recommended_plan.toLowerCase().endsWith("_monthly");
  const isFeatureGate = upgradeDetail.code === "FEATURE_NOT_IN_PLAN";
  const label = resourceLabel(upgradeDetail.resource);
  const hasUsage = !isFeatureGate && upgradeDetail.current !== null && upgradeDetail.limit !== null;
  const usagePct =
    hasUsage && (upgradeDetail.limit ?? 0) > 0
      ? Math.min(100, Math.round(((upgradeDetail.current ?? 0) / (upgradeDetail.limit ?? 1)) * 100))
      : 100;
  const targetUrl = safeBillingUrl(upgradeDetail.upgrade_url);
  const isSameTierSeatAdd = currentTier === "team" && recommendedTier === "team";

  const title = isFeatureGate
    ? `${label} requires ${recommendedPlan.name}`
    : isSameTierSeatAdd
      ? `You've reached your ${currentPlan.name} ${label.toLowerCase()} limit`
      : `Upgrade to ${recommendedPlan.name} for more ${label.toLowerCase()}`;

  return (
    <Modal
      open
      onClose={closeUpgrade}
      title={title}
      subtitle={upgradeDetail.message}
      maxWidth="max-w-xl"
    >
      <div data-testid="upgrade-required-dialog" className="space-y-4">
        {hasUsage && (
          <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5">
            <div className="mb-2 flex items-center justify-between gap-2 text-[13px]">
              <span className="font-medium text-[var(--k-text)]">{label}</span>
              <span
                data-testid="upgrade-modal-usage"
                className="font-mono text-[12px] font-semibold text-[var(--k-danger)]"
              >
                {formatMetric(upgradeDetail.resource, upgradeDetail.current)} /{" "}
                {formatMetric(upgradeDetail.resource, upgradeDetail.limit)}
              </span>
            </div>
            <div
              role="progressbar"
              aria-valuenow={usagePct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={`${label} usage`}
              className="h-2 w-full overflow-hidden rounded-full bg-[var(--k-border)]"
            >
              <div
                className="h-full rounded-full bg-[var(--k-danger)] transition-all"
                style={{ width: `${usagePct}%` }}
              />
            </div>
            {upgradeDetail.reset_at && (
              <p className="mt-2 mb-0 text-[11px] text-[var(--k-text-muted)]">
                Quota resets on {new Date(upgradeDetail.reset_at).toLocaleDateString("en-US")}.
              </p>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface-warm)] p-4">
            <div className="mb-3 flex items-baseline justify-between gap-2">
              <div>
                <p className="m-0 text-[11px] font-semibold tracking-wide text-[var(--k-text-muted)] uppercase">
                  Current plan
                </p>
                <p className="mt-0.5 mb-0 text-[16px] font-semibold text-[var(--k-text)]">
                  {currentPlan.name}
                </p>
              </div>
              <span className="font-mono text-[12px] text-[var(--k-text-secondary)]">
                {formatPriceLine(currentPlan, preferMonthly)}
              </span>
            </div>
            <ul className="m-0 list-none space-y-1.5 p-0 text-[12px]">
              {comparisonRows(currentPlan, upgradeDetail.resource).map((row) => (
                <li
                  key={row.key}
                  className={`flex items-center justify-between gap-2 rounded-md px-1.5 py-0.5 ${
                    row.highlighted
                      ? "bg-[var(--k-warning-soft)] font-semibold text-[var(--k-warning)]"
                      : "text-[var(--k-text-secondary)]"
                  }`}
                >
                  <span>{row.label}</span>
                  <span className="font-mono">{row.value}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-4">
            <div className="mb-3 flex items-baseline justify-between gap-2">
              <div>
                <p className="m-0 inline-flex items-center gap-1 text-[11px] font-semibold tracking-wide text-[var(--k-accent)] uppercase">
                  <Sparkles aria-hidden="true" className="h-3 w-3" />
                  {isSameTierSeatAdd ? "Add seats" : "Recommended"}
                </p>
                <p className="mt-0.5 mb-0 text-[16px] font-semibold text-[var(--k-text)]">
                  {recommendedPlan.name}
                </p>
              </div>
              <span className="font-mono text-[12px] font-semibold text-[var(--k-accent)]">
                {formatPriceLine(recommendedPlan, preferMonthly)}
              </span>
            </div>
            <ul className="m-0 list-none space-y-1.5 p-0 text-[12px]">
              {comparisonRows(recommendedPlan, upgradeDetail.resource).map((row) => (
                <li
                  key={row.key}
                  className={`flex items-center justify-between gap-2 rounded-md px-1.5 py-0.5 ${
                    row.highlighted
                      ? "bg-[var(--k-surface)] font-semibold text-[var(--k-accent)]"
                      : "text-[var(--k-text)]"
                  }`}
                >
                  <span className="inline-flex items-center gap-1">
                    <Check aria-hidden="true" className="h-3 w-3 shrink-0 text-[var(--k-accent)]" />
                    {row.label}
                  </span>
                  <span className="font-mono">{row.value}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        <p className="m-0 text-[12px] text-[var(--k-text-muted)]">
          Running tasks continue uninterrupted.{" "}
          {isSameTierSeatAdd
            ? "Add seats in Billing to expand per-seat workspace capacity immediately."
            : recommendedPlan.trialDays > 0
              ? `Eligible workspaces include a ${recommendedPlan.trialDays}-day free trial.`
              : ""}
        </p>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--k-border-subtle)] pt-3">
          <button
            type="button"
            onClick={closeUpgrade}
            className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
          >
            Not now
          </button>
          <Link
            to={targetUrl}
            onClick={closeUpgrade}
            data-testid="upgrade-modal-cta"
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] no-underline shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]"
          >
            <span>Upgrade now</span>
            <ArrowRight aria-hidden="true" className="h-4 w-4" />
          </Link>
        </div>
      </div>
    </Modal>
  );
}
